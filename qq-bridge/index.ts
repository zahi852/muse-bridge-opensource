// qq-bridge — QQ official Bot API v2 front-end for muse-sidecar (QQ single channel).
//
// Bun + TypeScript, zero external deps (Bun WebSocket + fetch).
// - Gateway WebSocket subscribes to C2C_MESSAGE_CREATE (intent
//   GROUP_AND_C2C_EVENT, 1<<25). No public listener ports.
// - Inbound QQ text/image -> POST to sidecar /send (sidecar adds the [QQ]
//   prefix, batches + interrupts like the WeChat flow did).
// - Sidecar replies (outbox/) -> POST to QQ C2C send API. A reply to a
//   recent inbound message is sent as a passive reply (msg_id + msg_seq,
//   msg_seq increments per source message, max 4); otherwise it is sent as
//   an active message (no msg_id).
// - qq-send.sh writes proactive messages into outbox/ for the send loop.
// - Whitelist: the first inbound C2C message's author.user_openid is
//   persisted to peer.json (0600); only that user is served afterwards.
// - Credentials live only in .env (0600). Tokens are cached in memory only.
//   Nothing secret is ever printed to logs.
//
// API base is the current official https://api.bot.qq.com (the older
// api.sgroup.qq.com / bots.qq.com bases are superseded; see PLAN.md).

import { mkdir, readFile, writeFile, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const DIR = import.meta.dir;
const OUTBOX_DIR = join(DIR, "outbox");
const SENT_DIR = join(DIR, "sent");
const FAILED_DIR = join(DIR, "failed");
const MEDIA_DIR = join(DIR, "media");
const INBOX_DIR = join(DIR, "inbox");
const PEER_FILE = join(DIR, "peer.json");
const ENV_FILE = join(DIR, ".env");
const COMPRESS_PY = join(DIR, "compress.py");
const SIDECAR_URL = process.env.SIDECAR_URL || "http://127.0.0.1:18790/send";
const IMAGE_LIMIT = 2 * 1024 * 1024;
const API_BASE = "https://api.bot.qq.com";
// C2C single-chat events live under GROUP_AND_C2C_EVENT (1<<25).
const INTENT_C2C = 1 << 25;

const log = (msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`);
const warn = (msg: string) => console.warn(`[${new Date().toISOString()}] WARN ${msg}`);

// ---------- .env (0600, never logged) ----------

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  let raw = "";
  try {
    raw = Bun.file(ENV_FILE).textSync();
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const ENV = loadEnv();
const APP_ID = ENV.QQ_APP_ID || process.env.QQ_APP_ID || "";
const APP_SECRET = ENV.QQ_APP_SECRET || process.env.QQ_APP_SECRET || "";
const OWNER_ENV = ENV.QQ_OWNER_OPENID || process.env.QQ_OWNER_OPENID || "";
if (!APP_ID || !APP_SECRET) {
  console.error("qq-bridge: missing QQ_APP_ID / QQ_APP_SECRET in .env; refusing to start");
  process.exit(1);
}

// ---------- peer state (peer.json, 0600) ----------

interface PeerState {
  user_openid: string;
  updated_at: number;
  last_msg_id?: string;
  last_msg_at?: number;
  next_seq?: number;
  seen_ids?: string[];
}

let peer: PeerState = { user_openid: OWNER_ENV, updated_at: 0, next_seq: 1, seen_ids: [] };

async function loadPeer(): Promise<void> {
  try {
    const raw = await readFile(PEER_FILE, "utf8");
    const p = JSON.parse(raw) as PeerState;
    if (p && typeof p.user_openid === "string") {
      peer = {
        user_openid: p.user_openid,
        updated_at: p.updated_at || 0,
        last_msg_id: p.last_msg_id,
        last_msg_at: p.last_msg_at,
        next_seq: p.next_seq || 1,
        seen_ids: Array.isArray(p.seen_ids) ? p.seen_ids.slice(-200) : [],
      };
    }
  } catch {
    // No peer file yet: the first inbound message locks the whitelist.
  }
  if (!peer.user_openid && OWNER_ENV) {
    peer.user_openid = OWNER_ENV;
    peer.updated_at = Date.now();
    await savePeer();
  }
}

async function savePeer(): Promise<void> {
  const tmp = `${PEER_FILE}.tmp.${process.pid}`;
  await writeFile(tmp, JSON.stringify(peer, null, 2), { mode: 0o600, encoding: "utf8" });
  await rename(tmp, PEER_FILE);
}

function markSeen(id: string): boolean {
  const seen = peer.seen_ids ?? (peer.seen_ids = []);
  if (seen.includes(id)) return false;
  seen.push(id);
  if (seen.length > 200) seen.splice(0, seen.length - 200);
  return true;
}

// ---------- access token (memory only) ----------

let accessToken = "";
let tokenExpiresAt = 0;

async function getToken(force = false): Promise<string> {
  const now = Date.now();
  // Refresh 120 s before expiry. The API returns the same token while it is
  // still valid and only rotates it inside the last 60 s, so refreshing
  // early is harmless.
  if (!force && accessToken && now < tokenExpiresAt - 120_000) return accessToken;
  const res = await fetch(`${API_BASE}/app/getAppAccessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: APP_ID, clientSecret: APP_SECRET }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new Error(`getAppAccessToken failed: code=${String(data.code ?? "?")}`);
  }
  accessToken = data.access_token;
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 7200;
  tokenExpiresAt = now + expiresIn * 1000;
  return accessToken;
}

// ---------- QQ REST helper ----------

async function qqPost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = await getToken();
  const doPost = async (tok: string) => {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: {
        Authorization: `QQBot ${tok}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };
  let data = await doPost(token);
  // Token rejected: refresh once and retry. err_code is authoritative;
  // the human-readable message field is not.
  const code = Number(data.err_code ?? data.code ?? 0);
  if (code === 401 || code === 100012 || code === 100013) {
    const fresh = await getToken(true);
    data = await doPost(fresh);
  }
  return data;
}

// ---------- Gateway WebSocket ----------

let ws: WebSocket | undefined;
let wsSeq: number | undefined;
let sessionId = "";
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let heartbeatIntervalMs = 45_000;
let lastHeartbeatAckAt = 0;
let reconnectAttempt = 0;
let shutdown = false;

function wsSend(obj: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
}

function startHeartbeat(): void {
  stopHeartbeat();
  lastHeartbeatAckAt = Date.now();
  heartbeatTimer = setInterval(() => {
    // No heartbeat ACK for two intervals: the connection is dead.
    if (Date.now() - lastHeartbeatAckAt > heartbeatIntervalMs * 2) {
      warn("heartbeat ACK timeout, reconnecting gateway");
      try { ws?.close(); } catch { /* already closed */ }
      return;
    }
    wsSend({ op: 1, d: wsSeq ?? null });
  }, heartbeatIntervalMs);
}

function scheduleReconnect(): void {
  if (shutdown) return;
  reconnectAttempt += 1;
  const waitMs = Math.min(5000 * 2 ** Math.min(reconnectAttempt - 1, 4), 60_000);
  log(`gateway reconnect in ${waitMs / 1000}s (attempt ${reconnectAttempt})`);
  setTimeout(() => {
    if (!shutdown) void connectGateway();
  }, waitMs);
}

async function fetchGatewayUrl(): Promise<string> {
  const token = await getToken();
  const res = await fetch(`${API_BASE}/gateway/bot`, {
    headers: { Authorization: `QQBot ${token}` },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof data.url !== "string" || !data.url) {
    throw new Error(`gateway/bot failed: code=${String(data.code ?? "?")}`);
  }
  return data.url;
}

async function connectGateway(): Promise<void> {
  if (shutdown) return;
  let url: string;
  try {
    url = await fetchGatewayUrl();
  } catch (e) {
    warn(`gateway url failed: ${e instanceof Error ? e.message : String(e)}`);
    scheduleReconnect();
    return;
  }
  log("gateway connecting");
  const socket = new WebSocket(url);
  ws = socket;

  socket.onopen = () => {
    log("gateway websocket open, waiting for Hello");
  };

  socket.onmessage = (ev) => {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    const op = msg.op;
    const d = msg.d ?? {};
    if (typeof msg.s === "number") wsSeq = msg.s;
    if (op === 10) {
      // Hello: heartbeat interval comes from the server, never hardcode it.
      if (typeof d.heartbeat_interval === "number" && d.heartbeat_interval > 0) {
        heartbeatIntervalMs = d.heartbeat_interval;
      }
      startHeartbeat();
      if (sessionId) {
        wsSend({ op: 6, d: { token: `QQBot ${accessToken}`, session_id: sessionId, seq: wsSeq ?? null } });
      } else {
        wsSend({
          op: 2,
          d: {
            token: `QQBot ${accessToken}`,
            intents: INTENT_C2C,
            shard: [0, 1],
            properties: { $os: "linux", $browser: "qq-bridge", $device: "qq-bridge" },
          },
        });
      }
      return;
    }
    if (op === 11) {
      lastHeartbeatAckAt = Date.now();
      return;
    }
    if (op === 1) {
      // Server heartbeat request: answer with our latest seq.
      wsSend({ op: 1, d: wsSeq ?? null });
      return;
    }
    if (op === 7) {
      log("gateway asked to reconnect (op 7)");
      try { socket.close(); } catch { /* already closed */ }
      return;
    }
    if (op === 9) {
      warn("gateway invalid session (op 9), re-identifying");
      sessionId = "";
      try { socket.close(); } catch { /* already closed */ }
      return;
    }
    if (op !== 0) return;
    const t = String(msg.t || "");
    if (t === "READY") {
      sessionId = String(d.session_id || "");
      reconnectAttempt = 0;
      log("gateway READY, subscribed to C2C messages");
      return;
    }
    if (t === "RESUMED") {
      reconnectAttempt = 0;
      log("gateway RESUMED, missed events replayed");
      return;
    }
    if (t === "C2C_MESSAGE_CREATE") {
      void handleC2C(d).catch((e) => warn(`C2C handle failed: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    // Other dispatches are ignored (group events, friend add/del, ...).
  };

  socket.onerror = () => {
    warn("gateway websocket error");
  };

  socket.onclose = () => {
    stopHeartbeat();
    if (ws === socket) ws = undefined;
    if (shutdown) return;
    log("gateway websocket closed");
    scheduleReconnect();
  };
}

// ---------- inbound C2C messages -> sidecar ----------

function imageMimeOf(data: Uint8Array): string | undefined {
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  const ascii = (start: number, len: number) =>
    data.length >= start + len ? String.fromCharCode(...data.subarray(start, start + len)) : "";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  return undefined;
}

async function compressImageIfNeeded(path: string): Promise<string | undefined> {
  // Returns a path the sidecar can send (<=2 MiB, JPEG/PNG/GIF/WebP).
  // Small + supported images pass through untouched; oversized ones are
  // resized by Pillow (same ladder as the WeChat bridge). Returns undefined
  // when the image cannot be made sendable (the sidecar then sends a notice).
  try {
    const st = await stat(path);
    if (st.size <= IMAGE_LIMIT) {
      const head = new Uint8Array((await readFile(path)).subarray(0, 16));
      if (imageMimeOf(head)) return path;
      return path; // let the sidecar report an unsupported format
    }
  } catch {
    return undefined;
  }
  const r = spawnSync(["python3", COMPRESS_PY, path], { timeout: 60_000 });
  const out = (r.stdout?.toString() ?? "").trim();
  if (r.status === 0 && out) return out;
  warn(`image compress failed for ${path}: ${(r.stderr?.toString() ?? "").slice(0, 200)}`);
  return undefined;
}

async function forwardToSidecar(rec: {
  text: string;
  from_user_id: string;
  context_token: string;
  message_id: string;
  image_path?: string;
  image_mime?: string;
  image_filename?: string;
}): Promise<boolean> {
  try {
    const res = await fetch(SIDECAR_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rec),
      signal: AbortSignal.timeout(15_000),
    });
    const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (out.ok) return true;
    warn(`sidecar rejected message: ${JSON.stringify(out).slice(0, 200)}`);
    return false;
  } catch (e) {
    warn(`sidecar forward failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

async function saveInbox(rec: Record<string, unknown>): Promise<void> {
  await mkdir(INBOX_DIR, { recursive: true });
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const tmp = join(INBOX_DIR, `${name}.tmp`);
  await writeFile(tmp, JSON.stringify(rec, null, 2), "utf8");
  await rename(tmp, join(INBOX_DIR, name));
}

async function handleC2C(d: Record<string, any>): Promise<void> {
  const author = (d.author ?? {}) as Record<string, unknown>;
  const openid = typeof author.user_openid === "string" ? author.user_openid : "";
  const msgId = typeof d.id === "string" ? d.id : "";
  const content = typeof d.content === "string" ? d.content.trim() : "";
  if (!openid || !msgId) return;
  if (!markSeen(msgId)) return; // gateway redelivery

  // Whitelist: the first inbound message locks the owner; everyone else is ignored.
  if (!peer.user_openid) {
    peer.user_openid = openid;
    peer.updated_at = Date.now();
    await savePeer();
    log("owner whitelist locked (first C2C message)");
  }
  if (openid !== peer.user_openid) {
    log(`ignoring C2C message from non-owner openid (chars=${content.length})`);
    return;
  }
  // Track the latest inbound message for passive replies (60 min window, 4 max).
  peer.last_msg_id = msgId;
  peer.last_msg_at = Date.now();
  peer.next_seq = 1;
  await savePeer();

  // Images: download attachment URLs immediately (they expire).
  let imagePath: string | undefined;
  let imageMime: string | undefined;
  let imageFilename: string | undefined;
  const attachments = Array.isArray(d.attachments) ? d.attachments : [];
  const images = attachments.filter(
    (a: Record<string, unknown>) =>
      typeof a?.content_type === "string" &&
      (a.content_type as string).startsWith("image/") &&
      typeof a.url === "string",
  );
  if (images.length > 1) log(`message has ${images.length} images, forwarding the first`);
  if (images.length > 0) {
    const att = images[0] as Record<string, unknown>;
    try {
      const res = await fetch(String(att.url), { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      await mkdir(MEDIA_DIR, { recursive: true });
      const ext = String(att.filename || "").split(".").pop() || "jpg";
      const name = `${Date.now()}-${msgId.slice(-8)}.${ext.replace(/[^A-Za-z0-9]/g, "") || "jpg"}`;
      const path = join(MEDIA_DIR, name);
      await writeFile(path, buf);
      const sendable = await compressImageIfNeeded(path);
      if (sendable) {
        imagePath = sendable;
        imageMime = imageMimeOf(buf) || "image/jpeg";
        imageFilename = sendable.split("/").pop();
      } else {
        log("image not sendable, forwarding text only");
      }
    } catch (e) {
      warn(`image download failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const kind = imagePath ? "image" : "text";
  const text = content || (imagePath ? "[图片]" : "");
  if (!text.trim() && !imagePath) return;
  const forwarded = await forwardToSidecar({
    text,
    from_user_id: openid,
    // QQ has no context_token; the sidecar only stores and echoes it, so
    // the openid doubles as a stable value.
    context_token: openid,
    message_id: msgId,
    ...(imagePath ? { image_path: imagePath, image_mime: imageMime, image_filename: imageFilename } : {}),
  });
  if (!forwarded) {
    // Safety net: keep the message so it is not lost if the sidecar is down.
    await saveInbox({ id: msgId, from_user_id: openid, kind, text, image_path: imagePath, received_at: Math.floor(Date.now() / 1000) });
    log(`sidecar unreachable, saved to inbox (chars=${text.length})`);
  } else {
    log(`inbox +${msgId.slice(-8)} kind=${kind} chars=${text.length} forwarded=true`);
  }
}

// ---------- outbox -> QQ send loop ----------

const sendAttempts = new Map<string, number>();

async function sendOneQQ(openid: string, text: string, opts: { proactive: boolean }): Promise<{ ok: boolean; retryAsActive?: boolean }> {
  // Passive reply when a recent inbound message exists (60 min, max 4 per
  // source message); otherwise an active message. Proactive pushes
  // (qq-send.sh) are always active so they never consume the passive budget.
  let body: Record<string, unknown> = { msg_type: 0, content: text };
  const usePassive =
    !opts.proactive &&
    !!peer.last_msg_id &&
    !!peer.last_msg_at &&
    Date.now() - peer.last_msg_at < 60 * 60 * 1000 &&
    (peer.next_seq ?? 1) <= 4;
  if (usePassive) {
    body.msg_id = peer.last_msg_id;
    body.msg_seq = peer.next_seq ?? 1;
  } else {
    body.msg_seq = 1;
  }
  const data = await qqPost(`/v2/users/${openid}/messages`, body);
  const errCode = Number(data.err_code ?? data.code ?? 0);
  if (data.id && errCode === 0) {
    if (usePassive) {
      peer.next_seq = (peer.next_seq ?? 1) + 1;
      await savePeer().catch(() => undefined);
    }
    return { ok: true };
  }
  // Passive reply rejected (msg_id expired / duplicate seq / over the 4 cap):
  // fall back to one active send so the reply still gets through.
  if (usePassive && (errCode === 40034005 || errCode === 40054005 || errCode === 40034128 || errCode === 40034025)) {
    const retry = await qqPost(`/v2/users/${openid}/messages`, { msg_type: 0, content: text, msg_seq: 1 });
    const rc = Number(retry.err_code ?? retry.code ?? 0);
    if (retry.id && rc === 0) return { ok: true };
    return { ok: false };
  }
  return { ok: false };
}

async function sendOutboxOnce(): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(OUTBOX_DIR)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(OUTBOX_DIR, name);
    let job: Record<string, unknown>;
    try {
      job = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    } catch {
      await rename(path, join(FAILED_DIR, name)).catch(() => undefined);
      continue;
    }
    const text = typeof job.text === "string" ? job.text : "";
    const openid = (typeof job.to_user_id === "string" && job.to_user_id) || peer.user_openid;
    const proactive = job.proactive === true;
    if (!openid || !text) {
      await rename(path, join(FAILED_DIR, name)).catch(() => undefined);
      warn(`outbox ${name} has no target/text, moved to failed`);
      continue;
    }
    try {
      const r = await sendOneQQ(openid, text, { proactive });
      if (r.ok) {
        await rename(path, join(SENT_DIR, name));
        sendAttempts.delete(name);
        log(`sent ${name} to=qq chars=${text.length}`);
      } else {
        throw new Error("qq send failed");
      }
    } catch (e) {
      const n = (sendAttempts.get(name) ?? 0) + 1;
      sendAttempts.set(name, n);
      warn(`send failed ${name} attempt=${n} err=${e instanceof Error ? e.message : String(e)}`);
      if (n >= 5) {
        await rename(path, join(FAILED_DIR, name)).catch(() => undefined);
        await writeFile(join(FAILED_DIR, `${name}.error`), String(e instanceof Error ? e.message : e), "utf8").catch(() => undefined);
        sendAttempts.delete(name);
      }
    }
  }
}

// ---------- main ----------

async function main(): Promise<void> {
  for (const d of [OUTBOX_DIR, SENT_DIR, FAILED_DIR, MEDIA_DIR, INBOX_DIR]) {
    await mkdir(d, { recursive: true });
  }
  await loadPeer();
  log(`qq-bridge starting, owner=${peer.user_openid ? "locked" : "unset (first C2C message locks it)"}`);
  void connectGateway();
  setInterval(() => {
    void sendOutboxOnce().catch((e) => warn(`send loop failed: ${e instanceof Error ? e.message : String(e)}`));
  }, 1000);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    log(`received ${sig}, shutting down`);
    shutdown = true;
    stopHeartbeat();
    try { ws?.close(); } catch { /* already closed */ }
    process.exit(0);
  });
}

await main();
