// muse-sidecar — bridges one chat front-end to the Muse main session.
//
// Bun + muse-client. Listens only on 127.0.0.1:18790 for the front-end
// bridge (WeChat bridge.py or QQ qq-bridge).
// - POST /send {text, image_path?, image_mime?, image_filename?, from_user_id, context_token, message_id}
// -> sends to the Muse main session (default, no sessionId).
// - GET /health -> status JSON.
// Replies arrive via a single long-lived /chat/subscribe subscription.
// Each WeChat message gets its own MuseTurn; replies bound to that message
// are forwarded to WeChat (main session is shared; App-triggered replies
// and scheduled pushes must NOT leak into WeChat). Because main-session
// reply events do not reliably carry parent linkage to the sidecar-sent
// message, a fallback forwards the first completed text reply in the turn
// window when no bound reply was captured (see trackMessageEvent).
// Rapid consecutive messages are collected for a short window and sent as
// ONE batched message (one turn, one reply), not one round trip each.
// After a reply is forwarded, the turn retires after a short quiet period
// instead of waiting for the turn timeout, so the next batch is not stuck
// behind a finished turn (MuseTurn.complete() never fires for fallback
// turns, which have no bound reply). A batch that arrives while the
// previous reply is still generating is sent straight in as an
// interruption instead of queueing; a batch that arrives after a reply
// has been quiet for ~1 s retires that turn at once.
// Replies are written to bridge.py's outbox/ as JSON files; bridge.py sends them.
// Option widgets are rendered as circled-number lists; a numeric reply
// resolves to the chosen option text. File/link cards become text + URL.

import {
MuseClient,
MuseTurn,
transcriptText,
type ChatEvent,
type ImageAttachment,
} from "muse-client";
import { loadCredentials, saveCredentials} from "muse-client/credentials";
import { mkdir, readFile, writeFile} from "node:fs/promises";
import { join} from "node:path";
import { setTimeout as delay} from "node:timers/promises";

const BRIDGE_DIR = process.env.BRIDGE_DIR || "/home/<user>/muse-bridge/wechat-bridge";
// Single-channel deployment: the front-end channel (WeChat or QQ) is chosen
// by environment, not by routing code. CHANNEL_LABEL is the prefix shown to
// the main session (e.g. "微信" or "QQ"); OUTBOX_DIR is where Muse replies
// are written for the front-end bridge to deliver. Default is the WeChat
// bridge; the QQ deployment sets CHANNEL_LABEL=QQ and
// OUTBOX_DIR=/home/<user>/muse-bridge/qq-bridge/outbox in the systemd unit.
const CHANNEL_LABEL = process.env.CHANNEL_LABEL || "微信";
const OUTBOX_DIR = process.env.OUTBOX_DIR || join(BRIDGE_DIR, "outbox");
const PORT = Number(process.env.SIDECAR_PORT || "18790");
const HOST = "127.0.0.1";
const IMAGE_LIMIT = 2 * 1024 * 1024;
const TURN_TIMEOUT_MS = 120_000;
const QUIET_MS = 3000;
// Batching: rapid consecutive WeChat messages arriving within this window
// are sent to the main session as one message (one turn, one reply).
// Kept short (~0.9 s) so a single message is not held back long, while
// messages fired within a second still land in one batch.
const BATCH_WINDOW_MS = 900;
// Prompt turn retirement: after a reply is forwarded, retire the turn after
// this long with no further reply activity (multi-part replies re-arm it).
// Fallback turns never satisfy MuseTurn.complete() (it needs a bound reply),
// so without this the queue would stall until the 125 s turn timeout.
const QUIET_AFTER_REPLY_MS = 5000;
// Early retirement: when a new message is queued and the active turn has
// already forwarded a reply and been quiet for at least this long, retire
// at once instead of waiting out the full quiet timer. The timer is
// re-armed by streaming text, so a reply still being composed is not cut
// off; the 5 s quiet timer and 125 s hard timeout remain as backstops.
const QUIET_EARLY_MS = 1000;

const log = (msg: string) =>
console.log(`[${new Date().toISOString()}] ${msg}`);
const warn = (msg: string) =>
console.warn(`[${new Date().toISOString()}] WARN ${msg}`);

// ---------- small helpers (adapted from wong2/muse-in-wechat) ----------

function* chunks(text: string, size = 2000) {
const chars = [...new Intl.Segmenter().segment(text)].map((p) => p.segment);
for (let i = 0; i < chars.length; i += size) {
yield chars.slice(i, i + size).join("");
}
}

const CIRCLED =
"①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳㉑㉒㉓㉔㉕㉖㉗㉘㉙㉚㉛㉜㉝㉞㉟㊱㊲㊳㊴㊵㊶㊷㊸㊹㊺㊻㊼㊽㊾㊿";
const optionMark = (n: number) => CIRCLED[n - 1]?? `${n}.`;
function optionNumber(input: string): number | undefined {
const circled = CIRCLED.indexOf(input);
if (circled >= 0) return circled + 1;
return /^\d+$/.test(input)? Number(input): undefined;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
v!== null && typeof v === "object" &&!Array.isArray(v)
? (v as Record<string, unknown>)
: undefined;
const textValue = (v: unknown) =>
typeof v === "string"? v.trim(): "";

function imageFile(
data: Uint8Array,
): Pick<ImageAttachment, "mimeType" | "filename"> | undefined {
const ascii = (start: number, len: number) =>
data.length >= start + len
? String.fromCharCode(...data.subarray(start, start + len))
: "";
if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
return { mimeType: "image/jpeg", filename: "wechat.jpg"};
if (ascii(0, 8) === "\x89PNG\r\n\x1a\n")
return { mimeType: "image/png", filename: "wechat.png"};
if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")
return { mimeType: "image/gif", filename: "wechat.gif"};
if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP")
return { mimeType: "image/webp", filename: "wechat.webp"};
}

function museAppNotice(
content: Record<string, unknown> | undefined,
contentType = "内容",
) {
const kind = textValue(content?.kind) || textValue(content?.type);
return ``;
}

function webUrl(value: unknown): string | undefined {
const candidate = textValue(value);
if (!/^https?:\/\//i.test(candidate) || /\s/.test(candidate)) return;
try {
new URL(candidate);
return candidate;
} catch {
return;
}
}

// ---------- presentation cards (delta.presentation) ----------
// NOTE: muse-client does not define delta.presentation; the server may send
// it and subscribe() passes it through raw. We read event.payload directly,
// like wong2/muse-in-wechat does. Only forwarded while a WeChat turn is active.

class PresentationReplies {
private sent = new Set<string>();
take(event: ChatEvent): string | undefined {
if (event.event!== "delta.presentation" || event.payload.role === "user")
return;
const p = event.payload;
const id = textValue(p.id) || textValue(p.message_id);
if (!id || this.sent.has(id)) return;
const data = record(p.data);
const file = record(data?.file);
const url =
p.kind === "external_link"
? webUrl(data?.url) || webUrl(p.fallback_text) || webUrl(data?.fallback_text)
: p.kind === "file"
? webUrl(record(file?.variants)?.original) || webUrl(file?.path)
: undefined;
const label = textValue(p.display_text) || textValue(file?.label);
const contentType =
p.kind === "file"? "文件": p.kind === "external_link"? "链接": "内容";
const reply = url
? label && label!== url
? `${label}\n${url}`
: url
: `${label? `${label}\n`: ""}${museAppNotice(p, contentType)}`;
this.sent.add(id);
if (this.sent.size > 2000) this.sent.delete(this.sent.values().next().value!);
return reply;
}
}

// ---------- option widgets (payload.widgets, kind=option) ----------
// NOTE: muse-client does not define widgets; the server may send them and
// subscribe() passes them through raw. We read event.payload directly.

interface RenderedReply {
text: string;
options: string[];
}

class OptionWidgets {
private widgets = new Map<string, { kind: string; options?: string[]}>();
private selection: string[] = [];

observe(event: ChatEvent) {
if (!Array.isArray(event.payload.widgets)) return;
for (const value of event.payload.widgets) {
const widget = record(value);
if (!widget || typeof widget.widget_id!== "string") continue;
const options = record(widget.data)?.options;
const validOptions =
widget.kind === "option" &&
Array.isArray(options) &&
options.length > 0 &&
options.length <= 100 &&
options.every(
(o): o is string => typeof o === "string" &&!!o.trim(),
);
this.widgets.set(widget.widget_id, {
kind: textValue(widget.kind) || textValue(widget.type),
options: validOptions? [...options]: undefined,
});
if (this.widgets.size > 256)
this.widgets.delete(this.widgets.keys().next().value!);
}
}

render(text: string): RenderedReply {
const options: string[] = [];
const rendered = new Map<string, string>();
const result = text.replace(
/\[\[hatch_widget:([^\]\s]+)\]\]/g,
(_, id: string) => {
if (rendered.has(id)) return rendered.get(id)!;
const widget = this.widgets.get(id);
const choices = widget?.options;
if (!choices) return museAppNotice(widget, "交互内容");
const list = choices
.map((choice) => {
options.push(choice);
return `${optionMark(options.length)} ${choice.replace(/\s*\n\s*/g, " ")}`;
})
.join("\n");
rendered.set(id, list);
return list;
},
);
return { text: result, options};
}

// Only call after the rendered reply was fully delivered to WeChat.
activate(reply: RenderedReply) {
this.selection = [...reply.options];
}
clearSelection() {
this.selection = [];
}
resolve(text: string): { text: string} | { error: string} {
const input = text.trim();
const number = this.selection.length? optionNumber(input): undefined;
if (number!== undefined) {
const choice = this.selection[number - 1];
if (choice === undefined)
return { error: `请回复 1–${this.selection.length} 选择，或直接输入文字。`};
this.clearSelection();
return { text: choice};
}
// Free text (or after a selection was consumed) clears the selection so
// later plain numbers are not mistaken for stale options.
this.clearSelection();
return { text};
}
reset() {
this.widgets.clear();
this.clearSelection();
}
}

// ---------- sidecar state ----------

interface Peer {
to_user_id: string;
context_token: string;
updated_at: number;
}

interface SendRequest {
text: string;
image_path?: string;
image_mime?: string;
image_filename?: string;
from_user_id: string;
context_token: string;
message_id: string;
}

const presentations = new PresentationReplies();
const widgets = new OptionWidgets();

let client: MuseClient | undefined;
let subscription:
| (AsyncIterable<ChatEvent> & { close(): void})
| undefined;
let connected = false;
let subscribed = false;
let startedAt = Date.now();
let lastEventAt = 0;
let peer: Peer | undefined;
let outboxSeq = 0;
let retryAttempt = 0;
let shutdown = false;

const queue: SendRequest[] = [];
let processing = false;
let activeTurn: MuseTurn | undefined;
let activeTurnDeadline = 0;
let activeTurnTimer: ReturnType<typeof setTimeout> | undefined;
// Quiet timer: retires the active turn shortly after its reply was
// forwarded, so the next batch is not stuck behind a finished turn.
let quietTimer: ReturnType<typeof setTimeout> | undefined;
// Fallback reply tracking (see trackMessageEvent): the main session's reply
// events do not reliably carry parent linkage to the sidecar-sent message,
// so MuseTurn binding alone drops them. We track assistant messages
// directly and forward the first completed text reply in the turn window
// when no bound reply was captured.
let turnStartedAt = 0;
let turnReplied = false;
let fallbackUsed = false;
// Timestamp of the last reply activity (a forwarded reply, or assistant
// text still streaming after a reply was forwarded). Drives early
// retirement when a new message arrives: quiet >= QUIET_EARLY_MS means
// the reply is essentially complete.
let lastReplyAt = 0;
const forwardedIds = new Set<string>();
interface TrackedMsg {
firstSeenAt: number;
text: string;
streamed: string;
done: boolean;
parent?: string;
}
const tracked = new Map<string, TrackedMsg>();

async function writeOutbox(text: string): Promise<boolean> {
if (!peer) {
warn("no peer stored, cannot write outbox");
return false;
}
await mkdir(OUTBOX_DIR, { recursive: true});
outboxSeq += 1;
const name = `sidecar-${Date.now()}-${String(outboxSeq).padStart(4, "0")}-${Math.random().toString(36).slice(2, 8)}.json`;
const job = {
to_user_id: peer.to_user_id,
client_id: `sidecar-${Date.now()}-${outboxSeq}`,
text,
context_token: peer.context_token,
};
await writeFile(join(OUTBOX_DIR, name), JSON.stringify(job), "utf8");
log(`outbox +${name} chars=${text.length}`);
return true;
}

async function forwardReplyText(rawText: string) {
const reply = widgets.render(rawText);
for (const part of chunks(reply.text)) {
await writeOutbox(part);
}
if (reply.options.length) {
// Only activate after the full rendered reply was delivered to outbox.
widgets.activate(reply);
} else {
widgets.clearSelection();
}
}

const MESSAGE_TEXT_EVENTS = new Set([
"delta.message_start",
"delta.text_append",
"delta.message_done",
"message.assistant",
]);

function cleanText(s: string): string {
return s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// Track assistant message events independently of MuseTurn binding, and
// forward the first completed text reply in the active turn when MuseTurn
// did not bind it (parent linkage missing/mismatched in main-session
// events). Only fires when no bound reply was forwarded for this turn,
// only for messages first seen after the turn started, and at most once
// per turn, so App/scheduled replies cannot leak into WeChat.
async function trackMessageEvent(event: ChatEvent): Promise<void> {
const turn = activeTurn;
if (!turn) return;
if (!MESSAGE_TEXT_EVENTS.has(event.event)) return;
const p = event.payload ?? {};
if (p.role === "user") return;
const id = textValue(p.message_id) || textValue(event.raw?.message_id) || textValue(p.id);
if (!id) return;
let rec = tracked.get(id);
if (!rec) {
rec = {
firstSeenAt: Date.now(),
text: "",
streamed: "",
done: false,
parent: textValue(p.reply_to_message_id) || textValue(p.parent_message_id) || undefined,
};
tracked.set(id, rec);
if (tracked.size > 64) tracked.delete(tracked.keys().next().value!);
}
if (event.event === "delta.text_append" && typeof p.text === "string" && !rec.done) {
const delta = cleanText(p.text);
rec.streamed += delta;
rec.text += delta;
// Assistant still composing after a reply was already forwarded: keep the
// turn alive so a multi-part reply is not cut off mid-stream.
if ((turnReplied || fallbackUsed) && rec.firstSeenAt >= turnStartedAt) {
armQuietTimer();
}
}
if (event.event === "delta.message_done" || event.event === "message.assistant") {
let final = "";
if (typeof p.display_text === "string") final = p.display_text;
else if (typeof p.content === "string") final = p.content;
else if (p.transcript !== undefined) {
try {
final = transcriptText(p.transcript, id);
} catch {
final = "";
}
}
if (!final) final = rec.streamed;
rec.text = cleanText(final);
rec.done = true;
const text = rec.text.trim();
if (!text) return;
if (forwardedIds.has(id)) return;
if (turnReplied || fallbackUsed) return;
if (rec.firstSeenAt < turnStartedAt) return;
if (turn !== activeTurn) return;
fallbackUsed = true;
forwardedIds.add(id);
log(`fallback reply messageId=${id} parent=${rec.parent ?? "-"} chars=${text.length}`);
await forwardReplyText(text);
armQuietTimer();
}
}

// ---------- Muse connection (subscribe + sendMessage, raw events) ----------

const shutdownController = new AbortController();

function disconnect() {
widgets.reset();
clearQuietTimer();
activeTurn?.retire();
activeTurn = undefined;
if (activeTurnTimer) {
clearTimeout(activeTurnTimer);
activeTurnTimer = undefined;
}
subscription?.close();
subscription = undefined;
subscribed = false;
client?.close();
client = undefined;
connected = false;
}

async function connect(): Promise<void> {
// Re-fetch VM + bearer each round, like the official Linux service loop.
const c = await MuseClient.connect({
credentials: await loadCredentials(),
onCredentials: saveCredentials,
onWarning: (w) => warn(`muse-client warning: ${w}`),
});
client = c;
connected = true;
const sub = await c.subscribe({});
subscription = sub;
subscribed = true;
}

async function restore(): Promise<void> {
while (!shutdown) {
try {
if (retryAttempt > 0) {
const waitMs = Math.min(2000 * 2 ** Math.min(retryAttempt - 1, 5), 60_000);
log(`Muse reconnect in ${waitMs / 1000}s (attempt ${retryAttempt})`);
await delay(waitMs);
if (shutdown) return;
}
await connect();
log("Muse connected, subscription open (main session)");
retryAttempt = 0;
return;
} catch (e) {
if (shutdown) return;
retryAttempt++;
warn(`Muse connect failed: ${e instanceof Error? e.message: String(e)}`);
}
}
}

// Subscription reader: feeds events to the active turn (bound replies only)
// and handles presentation/option events that arrive during an active turn.
async function watchSubscription(): Promise<void> {
while (!shutdown) {
if (!subscription) {
await delay(1000);
continue;
}
try {
for await (const event of subscription) {
if (shutdown) return;
lastEventAt = Date.now();
const p = event.payload?? {};
// Heartbeat / background status: never forward to WeChat.
if (p.role === "user") continue;
// Presentation cards only while a WeChat turn is active.
if (activeTurn) {
const pres = presentations.take(event);
if (pres) {
await forwardReplyText(pres);
armQuietTimer();
continue;
}
}
widgets.observe(event);
const turn = activeTurn;
if (!turn) continue;
const turnEvents = turn.feed(event);
for (const te of turnEvents) {
if (te.type !== "reply") continue;
if (!te.bound || !te.done) continue;
const text = te.text.trim();
if (!text) continue;
if (forwardedIds.has(te.messageId)) continue;
forwardedIds.add(te.messageId);
turnReplied = true;
log(`bound reply done messageId=${te.messageId} chars=${text.length}`);
await forwardReplyText(text);
armQuietTimer();
}
await trackMessageEvent(event);
if (turn === activeTurn && turn.complete()) {
log("turn complete");
finishActiveTurn();
}
}
} catch (e) {
if (shutdown) return;
warn(`subscription interrupted: ${e instanceof Error? e.message: String(e)}`);
}
if (shutdown) return;
// Subscription ended; rebuild the connection (backoff handled by restore).
retryAttempt++;
disconnect();
log("subscription ended, rebuilding connection");
await restore();
if (shutdown) return;
}
}

function clearQuietTimer() {
if (quietTimer) {
clearTimeout(quietTimer);
quietTimer = undefined;
}
}

// Retire the active turn after a short quiet period following the last
// forwarded reply. Re-armed by every forwarded reply and by assistant text
// streaming, so multi-part replies are not cut off. If the SDK still
// reports the turn busy (bound follow-up work in progress), wait one more
// window; the turn timeout remains the hard backstop.
function armQuietTimer() {
lastReplyAt = Date.now();
clearQuietTimer();
quietTimer = setTimeout(() => {
quietTimer = undefined;
const turn = activeTurn;
if (!turn) return;
if (turn.busy) {
armQuietTimer();
return;
}
log("turn quiet, retiring");
finishActiveTurn();
}, QUIET_AFTER_REPLY_MS);
}

function finishActiveTurn() {
clearQuietTimer();
activeTurn?.retire();
activeTurn = undefined;
if (activeTurnTimer) {
clearTimeout(activeTurnTimer);
activeTurnTimer = undefined;
}
turnStartedAt = 0;
turnReplied = false;
fallbackUsed = false;
lastReplyAt = 0;
forwardedIds.clear();
tracked.clear();
// Process the next queued message, if any.
void processQueue();
}

// Serialize WeChat -> Muse turns: one active turn at a time for reply
// binding, but a new batch is never left waiting behind a turn that is
// still working. Rapid consecutive messages are collected into ONE batched
// message (one turn, one reply) instead of one full round trip per message;
// a batch that arrives while the previous reply is still generating is
// sent straight into the main session as an interruption, and the active
// turn's fallback forwards the combined reply once.
async function processQueue(): Promise<void> {
if (processing) return;
processing = true;
try {
while (!shutdown && queue.length > 0) {
if (!client ||!subscription ||!connected) {
log("Muse not connected, waiting before sending queued message");
await delay(2000);
continue;
}
let interrupt = false;
if (activeTurn) {
// A new batch arrived while a turn is active. Never leave it queued
// behind the turn: either retire the finished turn now, or interrupt
// the still-generating one by sending the batch straight in.
if (
(turnReplied || fallbackUsed) &&
lastReplyAt > 0 &&
!activeTurn.busy &&
Date.now() - lastReplyAt >= QUIET_EARLY_MS
) {
// Previous turn already replied and has been quiet for a while:
// retire at once instead of waiting out the 5 s quiet timer.
log("turn quiet >=1s with new message queued, retiring early");
finishActiveTurn();
} else if (!turnReplied && !fallbackUsed) {
// Reply still generating: send the new batch into the main session
// now (the main session accepts interruptions, like the user
// sending several messages in a row in the App). Keep the current
// turn so its fallback captures the combined reply once; do not
// start a second turn, so reply attribution stays unambiguous.
interrupt = true;
} else {
// Reply forwarded but still settling (< 1 s quiet, possibly still
// streaming): wait for the quiet timer to retire the turn.
return;
}
}
// Collect a batch. When only one message is waiting, give rapid
// follow-ups a short window to join it; when several are already queued
// (e.g. they arrived during the previous turn), send at once.
if (queue.length === 1) {
await delay(BATCH_WINDOW_MS);
if (shutdown) return;
if (!client ||!subscription ||!connected) continue;
}
const batch = queue.splice(0, queue.length);
// Freshest peer info wins (latest context_token).
const lastReq = batch[batch.length - 1];
peer = {
to_user_id: lastReq.from_user_id,
context_token: lastReq.context_token,
updated_at: Date.now(),
};
const lines: string[] = [];
const images: ImageAttachment[] = [];
let noticesSent = false;
for (const req of batch) {
let text = req.text;
if (!req.image_path) {
// Option-number resolution per message; the selection is consumed by
// the first numeric reply, the rest pass through as free text.
const input = widgets.resolve(text);
if ("error" in input) {
await writeOutbox(input.error);
noticesSent = true;
continue;
}
text = input.text;
}
if (req.image_path) {
try {
const data = await readFile(req.image_path);
if (data.byteLength === 0) {
await writeOutbox("这张图片是空的，请重新发送。");
noticesSent = true;
continue;
}
if (data.byteLength > IMAGE_LIMIT) {
await writeOutbox("这张图片超过 2 MiB，发送失败，请换一张小一点的。");
noticesSent = true;
continue;
}
const detected = imageFile(data);
const mimeType = req.image_mime || detected?.mimeType;
const filename = req.image_filename || detected?.filename || "wechat.jpg";
if (!mimeType) {
await writeOutbox("这张图片格式不受支持，请换一张 JPEG 或 PNG。");
noticesSent = true;
continue;
}
images.push({ data, mimeType, filename });
} catch (e) {
warn(`read image failed: ${e instanceof Error? e.message: String(e)}`);
await writeOutbox("未能读取这张图片，请重新发送。");
noticesSent = true;
continue;
}
// Prefix so the main session can tell a bridged message apart from
// App/web messages. Image form: "[QQ] [图片]" (+ caption).
const caption = text.replace("[图片]", "").replace(/\s+/g, " ").trim();
lines.push(caption ? `[${CHANNEL_LABEL}] [图片] ${caption}` : `[${CHANNEL_LABEL}] [图片]`);
} else {
if (!text.trim()) continue;
lines.push(`[${CHANNEL_LABEL}] ${text}`);
}
}
if (lines.length === 0 && images.length === 0) {
// Every message in the batch was dropped; tell the user unless an
// error notice was already sent for one of them.
if (!noticesSent) await writeOutbox("请发送文字或图片。");
continue;
}
const message = lines.join("\n");
if (!message.trim() && images.length === 0) {
await writeOutbox("请发送文字或图片。");
continue;
}
if (interrupt && activeTurn) {
log(`interrupting active turn with batch of ${batch.length} message(s), chars=${message.length} images=${images.length}`);
try {
await client.sendMessage(message, {
images: images.length ? images : undefined,
signal: shutdownController.signal,
});
// No new turn: the active turn's fallback forwards the combined
// reply once when it completes.
} catch (e) {
if (shutdown) return;
warn(`interrupt sendMessage failed: ${e instanceof Error? e.message: String(e)}`);
await writeOutbox("未能确认 Muse 是否收到消息，请在 Muse App 查看本次请求。为避免重复执行，没有自动重发。");
}
continue;
}
// Turn retired while collecting the batch (e.g. timeout): fall through
// and send as a fresh turn below.
log(`sending batch of ${batch.length} message(s), chars=${message.length} images=${images.length}`);
const turn = new MuseTurn({});
activeTurn = turn;
turnStartedAt = Date.now();
turnReplied = false;
fallbackUsed = false;
forwardedIds.clear();
tracked.clear();
activeTurnDeadline = Date.now() + TURN_TIMEOUT_MS;
if (activeTurnTimer) clearTimeout(activeTurnTimer);
activeTurnTimer = setTimeout(() => {
if (activeTurn === turn) {
warn("turn timed out, retiring");
finishActiveTurn();
}
}, TURN_TIMEOUT_MS + 5000);
try {
const ack = await client.sendMessage(message, {
images: images.length ? images : undefined,
signal: shutdownController.signal,
});
const events = turn.acknowledge(ack);
for (const te of events) {
if (te.type === "reply" && te.bound && te.done && te.text.trim()) {
if (forwardedIds.has(te.messageId)) continue;
forwardedIds.add(te.messageId);
turnReplied = true;
await forwardReplyText(te.text.trim());
armQuietTimer();
}
}
if (turn.complete()) {
finishActiveTurn();
}
} catch (e) {
if (shutdown) return;
warn(`sendMessage failed: ${e instanceof Error? e.message: String(e)}`);
await writeOutbox("未能确认 Muse 是否收到消息，请在 Muse App 查看本次请求。为避免重复执行，没有自动重发。");
finishActiveTurn();
}
}
} finally {
processing = false;
}
}

// ---------- HTTP interface for bridge.py (loopback only) ----------

function jsonResponse(obj: unknown, status = 200): Response {
return new Response(JSON.stringify(obj), {
status,
headers: { "content-type": "application/json"},
});
}

const server = Bun.serve({
hostname: HOST,
port: PORT,
async fetch(req) {
const url = new URL(req.url);
if (req.method === "GET" && url.pathname === "/health") {
return jsonResponse({
ok: true,
connected,
subscribed,
uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
last_event_at: lastEventAt || undefined,
queue_length: queue.length,
has_active_turn:!!activeTurn,
has_peer:!!peer,
});
}
if (req.method === "POST" && url.pathname === "/send") {
let body: unknown;
try {
body = await req.json();
} catch {
return jsonResponse({ ok: false, error: "invalid json"}, 400);
}
const b = (body?? {}) as Record<string, unknown>;
const text = typeof b.text === "string"? b.text: "";
const from_user_id = typeof b.from_user_id === "string"? b.from_user_id: "";
const context_token = typeof b.context_token === "string"? b.context_token: "";
const message_id = typeof b.message_id === "string"? b.message_id: "";
const image_path = typeof b.image_path === "string"? b.image_path: undefined;
const image_mime = typeof b.image_mime === "string"? b.image_mime: undefined;
const image_filename = typeof b.image_filename === "string"? b.image_filename: undefined;
if (!from_user_id ||!context_token) {
return jsonResponse({ ok: false, error: "missing from_user_id/context_token"}, 400);
}
if (!text.trim() &&!image_path) {
return jsonResponse({ ok: false, error: "empty message"}, 400);
}
queue.push({
text,
image_path,
image_mime,
image_filename,
from_user_id,
context_token,
message_id,
});
log(`queued message_id=${message_id} chars=${text.length} image=${!!image_path} queue=${queue.length}`);
void processQueue();
return jsonResponse({ ok: true, queued: queue.length});
}
return new Response("not found", { status: 404});
},
});

log(`muse-sidecar listening on ${HOST}:${PORT}`);

for (const name of ["SIGINT", "SIGTERM"] as const) {
process.once(name, () => {
log(`received ${name}, shutting down`);
shutdown = true;
shutdownController.abort();
disconnect();
server.stop();
process.exit(0);
});
}

await restore();
if (!shutdown) {
void watchSubscription();
}
