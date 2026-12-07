# muse-bridge-opensource

Use a paired Muse Gadget device to connect **WeChat (iLink)** or **QQ Bot
(Open Platform API v2)** to your **existing Meta Muse main conversation**.

## 中文简介

- **直接接进 Muse 主对话。** 在 Muse 手机 App 的「设置 → 设备 → 添加设备」确认配对，
  授权一个 Gadget。服务器上的 Bun 侧车使用该设备的配对资料，把消息送进已有的
  Muse 主对话，接续原有上下文。
- **微信或 QQ，一次运行一个通道。** 微信走 iLink 扫码登录，QQ 走开放平台的官方机器人接口。
  作者在自己的部署中体验到 QQ 私聊近实时送达 Muse，体感上比在 Muse App 里发消息更快。
  这是个人体验，尚未做对照测速。Muse 生成回复和回传 QQ 所需时间另外计算。
- **已在海外 Linux 服务器部署。** 服务器需要能连接 Muse 和选定通道。本机电脑中转是可探索的
  部署方式，当前版本尚未实现或验证。
- **桥接软件本身不收订阅费。** Muse 账户是否有设备配对资格、是否需要套餐，以平台规则为准。
  服务器费用另计。
- **安卓配对见 §1b。** README 已有安装 Gadget 应用和在 Muse 确认配对的步骤，
  原部署记录已验证用指定调试版从三星手机导出，并传到 Linux；其他版本需单独验证。

```
Your phone (WeChat / QQ)
      ⇄  Tencent iLink gateway / QQ Open Platform API v2
      ⇄  this bridge (on your server)
      ⇄  muse-sidecar (127.0.0.1:18790)
      ⇄  Muse main session
```

One server, one sidecar, one front-end channel at a time. The sidecar is the
single client of the Muse main session; each front-end (WeChat or QQ) is a
thin adapter that forwards inbound messages to the sidecar and delivers
replies back. Switch channels by changing two environment variables
(`CHANNEL_LABEL`, `OUTBOX_DIR`) — no code changes.

> **Status:** this is a community project built from a real, running
> deployment. It is **not** affiliated with, endorsed by, or supported by
> Meta or Tencent. Use it at your own risk, and respect the terms of
> service of Muse, WeChat / iLink and the QQ Open Platform.

---

## How it works

- **muse-sidecar** (`muse-sidecar/`, Bun + `muse-client`) holds one
  long-lived subscription to your Muse main session. It accepts inbound
  messages on `POST /send`, sends them to the main session, and writes
  replies to an `outbox/` directory as JSON files. It listens only on
  `127.0.0.1:18790`.
- **WeChat front-end** (`wechat-bridge/`, Python stdlib only) talks to
  Tencent's iLink gateway: long-polls `getupdates` for inbound messages,
  downloads and AES-decrypts inbound images, forwards text/images to the
  sidecar, and sends `outbox/` replies back through `sendmessage`.
- **QQ front-end** (`qq-bridge/`, Bun + TypeScript, zero external deps)
  talks to the QQ Open Platform API v2: a Gateway WebSocket subscribes to
  `C2C_MESSAGE_CREATE` (direct messages), forwards text/images to the
  sidecar, and sends `outbox/` replies through the C2C send API.
- **Batching, not serial blocking.** Rapid consecutive messages are
  collected for a short window (~0.9 s) and sent to the main session as
  one batch — one turn, one reply. A message that arrives while a reply is
  still generating is sent straight in as an interruption instead of
  queueing behind the previous turn. After a reply is forwarded, the turn
  retires after a short quiet period instead of waiting for the turn
  timeout.
- **Reply capture.** The main session is shared, so reply events do not
  reliably carry parent linkage to the sidecar-sent message. The sidecar
  forwards bound replies when they exist, and otherwise falls back to
  forwarding the first completed text reply in the turn window (at most
  once per turn). Heartbeat and background events are filtered. An unrelated
  reply can still be forwarded if it completes during the same window.
  Avoid parallel Muse app conversations during a bridged turn.
- **Options and cards.** Option widgets become numbered lists; replying
  with a number selects that option. File/link cards become text + URL.

---

## Project layout

```
muse-bridge-opensource/
├── muse-sidecar/          # Bun sidecar: Muse main-session client
│   ├── index.ts           # sidecar (HTTP /send + /health, batching, fallback)
│   ├── package.json       # muse-client dependency
│   └── test-connect.ts    # diagnostic only: verify credentials + connect
├── wechat-bridge/         # WeChat iLink front-end (Python stdlib only)
│   ├── ilink.py           # minimal iLink client (QR login, poll, send, media decrypt)
│   └── bridge.py          # daemon: poll thread + 1 s outbox send loop
├── qq-bridge/             # QQ Bot API v2 front-end (Bun + TypeScript)
│   ├── index.ts           # gateway WS, token refresh, C2C handling, outbox send loop
│   ├── compress.py        # Pillow image compression (>2 MiB)
│   ├── package.json
│   └── qq-send.sh         # proactive QQ push (scheduled reminders)
├── systemd/               # service templates (copy, fill in, install)
│   ├── muse-sidecar.service.example
│   ├── wechat-bridge.service.example
│   └── qq-bridge.service.example
├── .env.example           # configuration placeholders (copy to .env)
├── .gitignore
├── LICENSE                # Apache-2.0
└── README.md
```

Runtime state (never committed): `.env`, the iLink session file
(`ilink-session-data.json`), `peer.json`, `state.json`, `*.log`,
`inbox/`, `outbox/`, `sent/`, `failed/`, `processed/`, `media/`,
`node_modules/`, `__pycache__/`. See `.gitignore`.

---

## Prerequisites

- A Linux server you control (2 vCPU / ~2 GB RAM is plenty; the bridge
  uses roughly 10–40 MB per process), reachable over SSH, with Python 3.11+
  and a way to run Bun (a user-level install is enough; no global Node
  required). Outbound HTTPS and WebSocket access must be allowed.
- A Muse account and the Muse phone app.
- For WeChat: a WeChat account you can scan a QR code with (see below).
- For QQ: a QQ Bot created in the QQ Open Platform console
  (https://q.qq.com), with its AppID and AppSecret, and the server's
  public IP added to the bot's IP whitelist.
- The server needs **no inbound public ports** for either channel: both
  front-ends only make outbound connections (iLink long-poll / QQ
  Gateway WebSocket + REST).

---

## 1. Muse pairing credentials (do this first)

The sidecar connects to your Muse main session through the Gadget SDK
pairing credentials. You need a paired device identity before the sidecar
can start. The credentials are files that live in the credentials
directory — by default `/var/lib/musegadget/` on Linux — and consist of
an identity file, a pairing file and an SDK-token file. **Treat them like
passwords: never commit them, never paste them into chat or issues, and
rotate/revoke them at the Gadgets console if they leak.**

### 1a. macOS pairing documented by muse-client

This is the path documented by `muse-client` ([wong2/muse-client](https://github.com/wong2/muse-client)):

1. Get an SDK token from the Gadgets console (SDK tokens page) and read
   the Gadget SDK Terms.
2. On a Mac, install Xcode Command Line Tools and allow Bluetooth access.
3. Run the pairing flow (`bun run cli pair` in a `muse-client` checkout),
   paste the SDK token when prompted.
4. In the Muse phone app, open Settings → Devices, enable Developer mode
   if required, then Add Device and select the printed gadget name.
5. Confirm the pairing and choose the current Wi-Fi connection. Wait for
   "Paired successfully".
6. Copy the resulting credential files from the credentials directory to
   your server's credentials directory (default `/var/lib/musegadget/`,
   mode `0700`), preserving the same layout. Only one device can use an
   identity at a time.

### 1b. Without a Mac: Android + muse-gadget-everywhere

This route was used on a Samsung Android phone with the
[`v0.3.0` universal debug APK](https://github.com/hypery11/muse-gadget-everywhere/releases/tag/v0.3.0).
The release includes SHA-256 checksums. Use a phone with BLE peripheral
support for the gadget and a second phone running the signed-in Muse app.
Use [Google's Android Platform-Tools](https://developer.android.com/tools/releases/platform-tools)
on your computer if you install or inspect the debug build through USB.

1. On the gadget phone, install the debug APK. Open **Home → Pair with
   Muse**, save your own SDK token, then select **Open setup (10 min)**.
   Allow the required Bluetooth permissions and note the displayed
   gadget name. In the reported Samsung setup, setting the Bluetooth
   device name to match the displayed gadget name helped discovery.
2. On the second phone, open **Muse → Settings → Devices → Add Device**.
   Enable developer mode if prompted. Select the gadget, approve pairing,
   and follow the Wi-Fi prompts. If you intend to move the identity to the
   server, make sure the Android gadget service is stopped before starting
   the server sidecar.
3. Confirm that pairing data was written. In the original deployment, the
   first check on the Samsung found only the device identity; the device
   appearing in Muse's list was insufficient. After a successful retry,
   both the identity and pairing files existed and passed JSON parsing.
4. The original deployment used Android's USB debugging tools on the
   user's own phone. ADB's `run-as` worked for the community app's debug
   build, and `adb exec-out` exported the identity, pairing data and SDK
   token to a private temporary directory. The files were sent over SSH
   and the SHA-256 of the archive matched on both sides. The app's public
   guide provides no export UI. This device and debug build were tested;
   export on other builds and devices remains unverified.
5. Install the files in the server's credentials directory (by default
   `/var/lib/musegadget/`). Set directory mode `0700` and file mode
   `0600`. Make the dedicated user configured as `User=` in the sidecar
   service the owner so the client can read credentials and save updates.
   Use the same paired identity in only one running client. After
   validation, remove temporary credential copies from both machines and
   disable USB debugging if you no longer need it.

A documented alternative is to pair on a Bluetooth-capable Linux machine
and transfer the pairing state to a server without Bluetooth. See the
[Meta Gadget SDK's headless Linux example](https://github.com/facebookincubator/muse-gadget-sdk/blob/main/linux/docs/raspberry-pi-2-headless.md).
That alternative was not part of this deployment.

### 1c. Verify the connection

The original deployment verified the running sidecar and both messaging
channels separately. See §5 for the service logs and loopback health check.
Look for `connected=true` and `subscribed=true`.

The repository also includes an optional standalone connection diagnostic.
Run it as the sidecar user while the service is stopped, to avoid two
clients using the same identity:

```sh
cd muse-sidecar
bun install
bun test-connect.ts
```

Expected from the script source: a zero exit status, the credentials
directory and field names, then `connected OK, vm id:` and `CLOSED-OK`.
This script was not run separately in the original deployment. Its output
includes a VM identifier; redact that if you share diagnostics. The
service health check and an actual message round trip verify the
subscription and delivery.

---

## 2. Deploy the WeChat channel

1. Copy this repo to the server (e.g. `/home/<user>/muse-bridge/`) and
   install Bun (user-level) if you have not already.
2. Start the sidecar first (see §4), with `CHANNEL_LABEL=微信` and
   `OUTBOX_DIR` pointing at `wechat-bridge/outbox`.
3. Log in to WeChat via iLink (run from `wechat-bridge/`):
   ```sh
   export ILINK_DATA_DIR="$PWD"
   python3 ilink.py qrcode        # prints a QR code id + image URL
   # Scan the QR code in WeChat, then:
   python3 ilink.py login <qrcode-id>
   ```
   On success the session is saved to `ilink-session-data.json`
   (mode `0600`) in the data directory. Keep it private.
4. Start the bridge daemon:
   ```sh
   python3 bridge.py   # run in the same shell as step 3
   ```
   Or install `systemd/wechat-bridge.service.example` (see §4).
5. Send a WeChat text and an image to the bot. They should arrive in
   your Muse main session with a `[微信]` prefix (`[微信] [图片]` for
   images), and your reply should come back to WeChat.

Notes and limits (measured on a live deployment):

- The iLink status endpoint is a ~30 s long poll; the login helper uses
  a 40 s client timeout with polling tolerance and early exit on expiry.
  QR codes live only a few minutes — scan promptly.
- Proactive sends depend on current iLink policy and a valid conversation
  token. Verify this feature on your account.

---

## 3. Deploy the QQ Bot channel

1. In the QQ Open Platform console, create a bot, note its AppID and
   AppSecret, add your server's public IP to the IP whitelist, and add
   the bot as a friend (or otherwise make it reachable by direct message).
2. Copy `.env.example` to `qq-bridge/.env` (mode `0600`) and fill in
   `QQ_APP_ID` and `QQ_APP_SECRET`. Set `QQ_OWNER_OPENID` if you already
   know your own openid. On first setup without this value, restrict bot
   access so only you can send the first message. Keep this file private.
3. Start the sidecar first (see §4), with `CHANNEL_LABEL=QQ` and
   `OUTBOX_DIR` pointing at `qq-bridge/outbox`.
4. Start the QQ bridge:
   ```sh
   cd qq-bridge && bun index.ts
   ```
   Or install `systemd/qq-bridge.service.example` (see §4).
5. Send the bot a QQ direct message (text + an image). If no owner is configured or saved, the first message
   sets the owner: the sender's user openid is persisted to
   `peer.json` (mode `0600`) and only that user is served afterwards.
   Verify that the configured or saved owner is yours.
   Messages arrive in your Muse main session with a `[QQ]` prefix
   (`[QQ] [图片]` for images); replies go back to QQ only.
6. If your QQ bot supports active C2C messages, test a proactive push:
   ```sh
   ./qq-send.sh "reminder text"
   ```
   This example reads the recipient from `peer.json`. Check the QQ
   Open Platform documentation for current availability and limits.

Notes and limits:

- The bridge uses `https://api.bot.qq.com`. It fetches the Gateway URL, identifies with the
  `GROUP_AND_C2C_EVENT` intent (`1 << 25`), and subscribes to
  `C2C_MESSAGE_CREATE`. No inbound public ports are needed.
- The access token is cached in memory only and refreshed ~120 s before
  expiry; a 401 triggers one forced refresh and retry.
- Inbound images are downloaded immediately (attachment URLs expire)
  and compressed to ≤ 2 MiB when needed (Pillow). Outbound replies are
  text only in this version; sending images back is not implemented
  (the QQ API requires an upload step first — see `qq-bridge/index.ts`).

---

## 4. systemd deployment (single channel)

Run **one** front-end at a time. The sidecar is single-channel: it serves
whichever front-end its environment points at.

1. Copy the templates and fill in `<user>` and paths:
   ```sh
   sudo cp systemd/muse-sidecar.service.example /etc/systemd/system/muse-sidecar.service
   sudo cp systemd/qq-bridge.service.example    /etc/systemd/system/qq-bridge.service
   # or, for WeChat:
   sudo cp systemd/wechat-bridge.service.example /etc/systemd/system/wechat-bridge.service
   sudo systemctl daemon-reload
   ```
2. Set the sidecar channel in `muse-sidecar.service`:
   - QQ: `Environment=CHANNEL_LABEL=QQ`,
     `Environment=OUTBOX_DIR=/home/<user>/muse-bridge/qq-bridge/outbox`
   - WeChat: `Environment=CHANNEL_LABEL=微信`,
     `Environment=OUTBOX_DIR=/home/<user>/muse-bridge/wechat-bridge/outbox`
3. Enable and start:
   ```sh
   sudo systemctl enable --now muse-sidecar.service qq-bridge.service
   # or: sudo systemctl enable --now muse-sidecar.service wechat-bridge.service
   ```
4. To switch channels later, stop the old front-end, change the two
   environment lines, restart the sidecar, and start the new front-end.
   The other front-end's files stay on disk as a restorable backup.

---

## 5. Verification and acceptance

```sh
# Sidecar health (should report connected=true, subscribed=true)
curl -s http://127.0.0.1:18790/health

# Service status
systemctl is-active muse-sidecar.service qq-bridge.service
# systemctl is-active muse-sidecar.service wechat-bridge.service

# Live logs
sudo journalctl -u qq-bridge.service -f
sudo journalctl -u muse-sidecar.service -f
sudo journalctl -u wechat-bridge.service -f

# No new public listeners (sidecar is loopback-only)
ss -tlnp
```

Acceptance checklist:

- [ ] Send a text from the front-end app → it appears in the Muse main
      session with the channel prefix (`[微信]` / `[QQ]`).
- [ ] Send an image → it appears as `[微信] [图片]` / `[QQ] [图片]`
      and the assistant can see it.
- [ ] Reply in the main session → the reply arrives in the same app
      while the bridged conversation is being tested on its own.
- [ ] Send three messages in quick succession → they arrive as one batch
      and get one reply.
- [ ] If your QQ bot supports active C2C messages, verify that a
      proactive push arrives without a fresh inbound message.

---

## 6. Configuration reference

| Setting | Where | Meaning |
|---|---|---|
| `BRIDGE_DIR` | sidecar env | WeChat bridge directory (default install path) |
| `CHANNEL_LABEL` | sidecar env | Prefix shown to the main session (`微信` / `QQ`) |
| `OUTBOX_DIR` | sidecar env | Where the sidecar writes replies for the front-end |
| `SIDECAR_PORT` | sidecar env | Sidecar HTTP port (default `18790`, loopback only) |
| `SIDECAR_URL` | bridge env | Sidecar `/send` URL (default `http://127.0.0.1:18790/send`) |
| `ILINK_DATA_DIR` | WeChat env | iLink session + queue directory |
| `QQ_APP_ID` / `QQ_APP_SECRET` | `qq-bridge/.env` | QQ Open Platform bot credentials |
| `QQ_OWNER_OPENID` | `qq-bridge/.env` (optional) | Pin the owner up front; otherwise auto-locked on first message |

Key timings (measured on a live deployment; your mileage may vary):

- Sidecar batch window: ~0.9 s (rapid messages join one batch).
- Sidecar turn retirement: ~5 s quiet after a reply; ~1 s early
  retirement when a new message arrives.
- Outbox scan interval: ~1 s (both front-ends).
- WeChat long-poll: ~30 s per `getupdates` call when idle.

---

## 7. FAQ / troubleshooting

**Replies never come back to the app.**
Check `journalctl` for the sidecar and the front-end. Common causes: the
sidecar is not connected (`/health` shows `connected=false`), the
front-end's outbox directory does not match the sidecar's `OUTBOX_DIR`,
or the front-end process cannot reach the sidecar on `127.0.0.1:18790`.

**Inbound messages arrive minutes late.**
The front-end is likely stuck behind a previous turn. Check the sidecar
log for `turn timed out, retiring` — a turn that never receives a bound
reply relies on the quiet timer / hard timeout. Make sure you run the
current sidecar (batching + early retirement + interrupt), not an older
build.

**QQ gateway never becomes READY.**
Verify the AppID/AppSecret, the server IP whitelist in the QQ console,
and that the bot can be reached by direct message. Check the qq-bridge
log for `getAppAccessToken` errors (a 401 usually means a wrong secret
or a missing whitelist entry).

**WeChat login shows the QR code as expired.**
QR codes live only a few minutes. Re-run `ilink.py qrcode` and scan
immediately; the login helper already tolerates the ~30 s status
long-poll.

**The sidecar says "no peer stored, cannot write outbox".**
No front-end message has arrived yet (the peer is set from the latest
inbound message). Send a message from the app first, then reply.

**Can I run WeChat and QQ at the same time?**
Not with this sidecar: it is single-channel by design (one peer, one
outbox). Running both front-ends would mix replies. Pick one channel,
or extend the sidecar to route replies per channel (not included).

---

## 8. Security notes

- Keep the Muse pairing directory (default `/var/lib/musegadget/`, mode
  `0700`), QQ `.env`, iLink session file (mode `0600`), logs and message
  queues private. Review diagnostics for account identifiers and message
  content before sharing them.
- The sidecar binds loopback only (`127.0.0.1`). Never expose port 18790
  publicly.
- Neither front-end opens an inbound public port; both connect outbound
  to their platform's API. Check with `ss -tlnp` after deploying.
- Rotate/revoke credentials at their consoles if they ever leak
  (Gadgets console for the SDK token, QQ Open Platform for the bot
  secret, WeChat by re-scanning the QR code).

---

## 9. Disclaimer

This is an **unofficial community project**, built for personal use. It
is not affiliated with, endorsed by, or supported by Meta (Muse), Tencent
(WeChat, QQ, iLink) or any other platform. It uses those platforms'
public or documented interfaces; if a platform changes its API, limits
or terms, parts of this bridge may stop working. You are responsible for
complying with each platform's terms of service, for keeping your
credentials private, and for anything the bridge sends from your
accounts. Use it at your own risk.
