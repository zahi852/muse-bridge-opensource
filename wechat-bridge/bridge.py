#!/usr/bin/env python3
"""WeChat iLink bridge daemon (ECS side). Python standard library only.

- Long-polls iLink getupdates in a dedicated thread; writes each inbound
  user message to inbox/ as one JSON file (atomic tmp+rename).
- Sends files found in outbox/ via sendmessage; moves them to sent/
  (or failed/ after repeated failures). The send loop runs on the main
  thread every ~1 s, independent of the ~30 s getupdates long poll, so a
  sidecar reply reaches WeChat within ~2-3 s of being written.
- The two threads share state.json; each persists only the keys it owns
  (see save_state_keys) so neither clobbers the other's cursor or retry
  counts.
- Persists the getupdates cursor, dedup fingerprints and the latest peer
  (to_user_id + context_token for proactive sends) in state.json / peer.json.
- No login here: run `ilink.py qrcode` + `ilink.py login` first. Without a
  session the daemon logs NOT_LOGGED_IN and waits (it does not crash-loop).
- Designed for systemd Restart=always: any poll/send exception is caught,
  logged, and retried with backoff. Never exits on a transient error.
"""
import hashlib
import json
import os
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ilink import (_req, load_session, DEFAULT_BASE, auth_headers,  # noqa: E402
                    download_media_item, detect_image_info)

DATA = os.environ.get("ILINK_DATA_DIR") or os.path.dirname(os.path.abspath(__file__))
INBOX = os.path.join(DATA, "inbox")
OUTBOX = os.path.join(DATA, "outbox")
SENT = os.path.join(DATA, "sent")
FAILED = os.path.join(DATA, "failed")
PROCESSED = os.path.join(DATA, "processed")
MEDIA = os.path.join(DATA, "media")
STATE = os.path.join(DATA, "state.json")
PEER = os.path.join(DATA, "peer.json")

# muse-sidecar: local Bun service that forwards WeChat messages to the Muse
# main session. bridge.py POSTs inbound messages here; the sidecar writes
# Muse replies back to outbox/ for send_outbox() to deliver.
SIDECAR_URL = os.environ.get("SIDECAR_URL") or "http://127.0.0.1:18790/send"
IMAGE_LIMIT = 2 * 1024 * 1024

STOP = False


def log(msg):
    print("[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg), flush=True)


def atomic_write_json(path, obj):
    tmp = path + ".tmp.%d.%d" % (os.getpid(), threading.get_ident())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def load_state():
    try:
        with open(STATE, "r", encoding="utf-8") as f:
            st = json.load(f)
        st.setdefault("get_updates_buf", "")
        st.setdefault("seen", [])
        st.setdefault("outbox_attempts", {})
        st.setdefault("last_poll_at", 0)
        st.setdefault("last_prune_at", 0)
        return st
    except Exception:
        return {"get_updates_buf": "", "seen": [], "outbox_attempts": {},
                "last_poll_at": 0, "last_prune_at": 0}


def save_state(st):
    atomic_write_json(STATE, st)


STATE_LOCK = threading.Lock()


def save_state_keys(st, keys):
    """Merge-save only the given keys of st into state.json.

    The poll thread owns get_updates_buf/seen/last_poll_at, the send thread
    owns outbox_attempts, and prune owns last_prune_at. A full save from a
    stale snapshot would clobber another thread's keys (e.g. a regressed
    getupdates cursor re-delivers old messages, or lost retry counts), so
    each writer persists only the keys it owns, under a lock.
    """
    with STATE_LOCK:
        cur = load_state()
        for k in keys:
            cur[k] = st[k]
        save_state(cur)


def normalize(msg):
    """Return (kind, text) from an iLink message's item_list.

    Text (type 1) and voice transcripts (type 3) behave exactly as before.
    Images (type 2) set kind="image" and leave a "[图片]" placeholder in
    text; the actual file is downloaded separately by download_msg_media().
    """
    parts = []
    kind = "text"
    for it in msg.get("item_list") or []:
        t = it.get("type")
        if t == 1:
            parts.append((it.get("text_item") or {}).get("text", ""))
        elif t == 2:
            kind = "image"
            parts.append("[图片]")
        elif t == 3:
            kind = "voice"
            parts.append((it.get("voice_item") or {}).get("text", ""))
        else:
            kind = "other"
            parts.append("[unsupported item type=%s]" % t)
    return kind, "\n".join(p for p in parts if p)


def download_msg_media(msg, now_ms, seq, fp):
    """Download every image item in a message; returns a list of media dicts.

    A failed download never raises: the entry carries "error" and the poll
    loop keeps going. The inbox record keeps kind="image" either way so the
    worker can see the attempt and retry via `ilink.py download-media`.
    """
    media = []
    for idx, it in enumerate(msg.get("item_list") or []):
        if it.get("type") != 2:
            continue
        tag = "%d-%04d-%s-%d" % (now_ms, seq, fp[:8], idx)
        path, err = download_media_item(it, 2, MEDIA, tag=tag)
        entry = {"item_type": 2, "error": err}
        if path:
            entry["media_path"] = path
            entry["media_rel"] = "media/" + os.path.basename(path)
            try:
                with open(path, "rb") as f:
                    data = f.read()
                _ext, mime, w, h = detect_image_info(data)
                entry.update({"mime": mime, "size_bytes": len(data),
                              "width": w, "height": h})
            except Exception as e:
                entry["error"] = "stat failed: %s" % e
            img = it.get("image_item") or {}
            entry["thumb_width"] = img.get("thumb_width")
            entry["thumb_height"] = img.get("thumb_height")
        media.append(entry)
    return media


def fingerprint(msg):
    raw = json.dumps({"f": msg.get("from_user_id"), "c": msg.get("context_token"),
                      "i": msg.get("item_list")}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def _image_mime(path):
    """Detect JPEG/PNG/GIF/WebP by magic bytes; return mime or None."""
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except Exception:
        return None
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def compress_image_if_needed(path):
    """Return a path the sidecar can send (<=2 MiB, JPEG/PNG/GIF/WebP).

    Returns the original path when already fine. Otherwise tries Pillow to
    convert/resize to JPEG under the limit and returns the new path.
    Returns None when the image cannot be made sendable.
    """
    try:
        size = os.path.getsize(path)
    except Exception:
        return None
    mime = _image_mime(path)
    if mime and size <= IMAGE_LIMIT:
        return path
    try:
        from PIL import Image
    except Exception as e:
        log("pillow unavailable, cannot compress %s: %s" % (path, e))
        return None
    try:
        img = Image.open(path)
        if img.mode in ("RGBA", "LA", "P"):
            img = img.convert("RGB")
        out_path = path + ".compressed.jpg"
        for edge, quality in ((1600, 72), (1280, 60), (1024, 50),
                              (800, 40), (640, 30), (480, 22)):
            w, h = img.size
            im = img
            if max(w, h) > edge:
                if w >= h:
                    im = img.resize((edge, int(h * edge / w)), Image.LANCZOS)
                else:
                    im = img.resize((int(w * edge / h), edge), Image.LANCZOS)
            im.save(out_path, "JPEG", quality=quality)
            if os.path.getsize(out_path) <= IMAGE_LIMIT:
                return out_path
        return None
    except Exception as e:
        log("compress failed %s: %s" % (path, e))
        return None


def forward_to_sidecar(rec):
    """POST an inbound message to muse-sidecar. Returns True on success.

    The sidecar sends it to the Muse main session; replies come back via
    outbox/. A False return means the sidecar is unreachable (caller should
    save the message to inbox/ so it is not lost).
    """
    media = rec.get("media") or []
    image_path = None
    image_mime = None
    image_filename = None
    usable = [m for m in media if m.get("media_path") and not m.get("error")]
    if rec.get("kind") == "image" and usable:
        if len(usable) > 1:
            log("message has %d images, forwarding the first" % len(usable))
        src = usable[0]["media_path"]
        sendable = compress_image_if_needed(src)
        if sendable:
            image_path = sendable
            image_mime = _image_mime(sendable) or "image/jpeg"
            image_filename = os.path.basename(sendable)
        else:
            log("image not sendable, forwarding text only: %s" % src)
    body = {
        "text": rec.get("text", ""),
        "from_user_id": rec.get("from_user_id"),
        "context_token": rec.get("context_token"),
        "message_id": rec.get("id"),
    }
    if image_path:
        body["image_path"] = image_path
        body["image_mime"] = image_mime
        body["image_filename"] = image_filename
    try:
        req = urllib.request.Request(
            SIDECAR_URL,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            out = json.load(resp)
        if out.get("ok"):
            return True
        log("sidecar rejected message: %s" % json.dumps(out)[:200])
        return False
    except Exception as e:
        log("sidecar forward failed: %s" % e)
        return False


def poll_once(sess, st):
    base = sess.get("baseurl") or DEFAULT_BASE
    out = _req("POST", base + "/ilink/bot/getupdates",
               body={"get_updates_buf": st.get("get_updates_buf", ""),
                     "base_info": {"channel_version": "0.1.0"}},
               headers=auth_headers(sess), timeout=65)
    if out.get("ret", 0) != 0:
        raise RuntimeError("getupdates ret=%s body=%s" % (out.get("ret"), json.dumps(out)[:300]))
    st["last_poll_at"] = int(time.time())
    if out.get("get_updates_buf") is not None:
        st["get_updates_buf"] = out["get_updates_buf"]
    seen = st.setdefault("seen", [])
    seq = 0
    for msg in out.get("msgs") or []:
        if msg.get("message_type") != 1:
            continue  # only inbound user messages; skip bot echoes
        fp = fingerprint(msg)
        if fp in seen:
            continue
        seen.append(fp)
        if len(seen) > 500:
            seen[:] = seen[-500:]
        kind, text = normalize(msg)
        now_ms = int(time.time() * 1000)
        seq += 1
        name = "%d-%04d-%s.json" % (now_ms, seq, fp[:8])
        rec = {
            "id": fp,
            "from_user_id": msg.get("from_user_id"),
            "context_token": msg.get("context_token"),
            "kind": kind,
            "text": text,
            "items_raw": msg.get("item_list"),
            "received_at": int(time.time()),
        }
        if kind == "image":
            try:
                rec["media"] = download_msg_media(msg, now_ms, seq, fp)
            except Exception as e:
                log("media download error %s: %s" % (name, e))
                rec["media"] = []
        # Forward to muse-sidecar (direct to Muse main session). If the
        # sidecar is unreachable, keep the message in inbox/ as a safety net
        # so it is not lost (the old hook can still pick it up).
        forwarded = forward_to_sidecar(rec)
        if not forwarded:
            atomic_write_json(os.path.join(INBOX, name), rec)
            log("sidecar unreachable, saved to inbox %s (manual recovery)" % name)
        atomic_write_json(PEER, {"to_user_id": msg.get("from_user_id"),
                                 "context_token": msg.get("context_token"),
                                 "updated_at": int(time.time())})
        log("inbox +%s kind=%s from=%s chars=%d forwarded=%s" % (name, kind, msg.get("from_user_id"), len(text), forwarded))
    save_state_keys(st, ("get_updates_buf", "seen", "last_poll_at"))


def send_outbox(sess):
    base = sess.get("baseurl") or DEFAULT_BASE
    st = load_state()
    attempts = st.setdefault("outbox_attempts", {})
    try:
        names = sorted(os.listdir(OUTBOX))
    except FileNotFoundError:
        return
    for name in names:
        if not name.endswith(".json"):
            continue
        path = os.path.join(OUTBOX, name)
        try:
            with open(path, "r", encoding="utf-8") as f:
                job = json.load(f)
            msg = {
                "to_user_id": job["to_user_id"],
                "client_id": job.get("client_id") or uuid.uuid4().hex,
                "message_type": 2,
                "message_state": 2,
                "item_list": [{"type": 1, "text_item": {"text": job["text"]}}],
                "context_token": job["context_token"],
            }
            out = _req("POST", base + "/ilink/bot/sendmessage",
                       body={"msg": msg}, headers=auth_headers(sess), timeout=30)
            if out.get("ret", 0) != 0:
                raise RuntimeError("sendmessage ret=%s body=%s" % (out.get("ret"), json.dumps(out)[:300]))
            os.replace(path, os.path.join(SENT, name))
            attempts.pop(name, None)
            log("sent %s to=%s chars=%d" % (name, job["to_user_id"], len(job["text"])))
        except Exception as e:
            n = attempts.get(name, 0) + 1
            attempts[name] = n
            log("send failed %s attempt=%d err=%s" % (name, n, e))
            if n >= 5:
                try:
                    os.replace(path, os.path.join(FAILED, name))
                    with open(os.path.join(FAILED, name + ".error"), "w") as f:
                        f.write(str(e))
                except Exception:
                    pass
                attempts.pop(name, None)
    save_state_keys(st, ("outbox_attempts",))


def prune():
    st = load_state()
    now = time.time()
    if now - st.get("last_prune_at", 0) < 86400:
        return
    st["last_prune_at"] = int(now)
    save_state_keys(st, ("last_prune_at",))
    for d, days in ((SENT, 7), (PROCESSED, 30)):
        try:
            files = sorted(os.listdir(d), key=lambda n: os.path.getmtime(os.path.join(d, n)))
            for n in files[:-1000]:
                os.remove(os.path.join(d, n))
            for n in files:
                p = os.path.join(d, n)
                if now - os.path.getmtime(p) > days * 86400:
                    os.remove(p)
        except Exception as e:
            log("prune %s: %s" % (d, e))
    # Media: keep 30 days (matches the quote-cache window upstream); never
    # delete a file still referenced by an unprocessed inbox record.
    try:
        live = set()
        for n in os.listdir(INBOX):
            try:
                with open(os.path.join(INBOX, n), "r", encoding="utf-8") as f:
                    rec = json.load(f)
                for m in rec.get("media") or []:
                    if m.get("media_path"):
                        live.add(os.path.basename(m["media_path"]))
            except Exception:
                continue
        for n in os.listdir(MEDIA):
            p = os.path.join(MEDIA, n)
            if n not in live and now - os.path.getmtime(p) > 30 * 86400:
                os.remove(p)
    except Exception as e:
        log("prune %s: %s" % (MEDIA, e))


def poll_loop():
    """Inbound thread: long-poll getupdates (~30 s per call when idle).

    Runs independently of the send loop so a pending long poll never delays
    outbound delivery. Only touches the state keys it owns (cursor/seen);
    see save_state_keys.
    """
    backoff = 5
    while not STOP:
        try:
            sess = load_session()
        except Exception:
            log("NOT_LOGGED_IN: no session file yet — run ilink.py qrcode + login; waiting")
            for _ in range(5):
                if STOP:
                    return
                time.sleep(1)
            continue
        try:
            poll_once(sess, load_state())
            backoff = 5
        except Exception as e:
            log("poll error: %s (retry in %ss)" % (e, backoff))
            for _ in range(backoff):
                if STOP:
                    return
                time.sleep(1)
            backoff = min(backoff * 2, 60)


def main():
    for d in (INBOX, OUTBOX, SENT, FAILED, PROCESSED, MEDIA):
        os.makedirs(d, exist_ok=True)

    def _stop(signum, frame):
        global STOP
        STOP = True

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    log("bridge starting, data=%s" % DATA)
    poller = threading.Thread(target=poll_loop, name="ilink-poll", daemon=True)
    poller.start()
    # Main thread: sweep outbox/ every ~1 s so a sidecar reply reaches
    # WeChat within ~2-3 s of being written, instead of waiting for the
    # ~30 s getupdates long poll to return first.
    while not STOP:
        try:
            sess = load_session()
        except Exception:
            sess = None
        if sess is not None:
            try:
                send_outbox(sess)
                prune()
            except Exception as e:
                log("send error: %s" % e)
        for _ in range(10):
            if STOP:
                break
            time.sleep(0.1)
    poller.join(timeout=5)
    log("bridge stopping")
    return 0


if __name__ == "__main__":
    sys.exit(main())
