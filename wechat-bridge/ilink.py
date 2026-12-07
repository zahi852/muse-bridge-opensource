#!/usr/bin/env python3
"""Minimal iLink (Tencent WeChat ClawBot) client — Python standard library only.

Public protocol (independent breakdown, chihao.li):
  GET  /ilink/bot/get_bot_qrcode?bot_type=3
  GET  /ilink/bot/get_qrcode_status?qrcode=<id>   (header iLink-App-ClientVersion: 1)
  POST /ilink/bot/getupdates                      (Bearer bot_token, long poll ~30s)
  POST /ilink/bot/sendmessage                     (Bearer bot_token)

Session (bot_token etc.) lives in <data-dir>/ilink-session-data.json, mode 0600.
No third-party dependencies, no Node, no Docker. WeChat side only —
there is no Muse coupling in this file.
"""
import argparse
import base64
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request
import uuid

DEFAULT_BASE = "https://ilinkai.weixin.qq.com"
CLIENT_VERSION = "1"


def data_dir():
    return os.environ.get("ILINK_DATA_DIR") or os.path.join(os.getcwd(), "data")


def session_path():
    return os.path.join(data_dir(), "ilink-session-data.json")


def state_path():
    return os.path.join(data_dir(), "state.json")


def _req(method, url, body=None, headers=None, timeout=30):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(url, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    r.add_header("iLink-App-ClientVersion", CLIENT_VERSION)
    for k, v in (headers or {}).items():
        r.add_header(k, v)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        raise RuntimeError("HTTP %s on %s %s: %s" % (e.code, method, url, raw[:500]))
    except urllib.error.URLError as e:
        raise RuntimeError("network error on %s %s: %s" % (method, url, e))


def load_session():
    with open(session_path(), "r", encoding="utf-8") as f:
        return json.load(f)


def save_session(sess):
    os.makedirs(data_dir(), exist_ok=True)
    p = session_path()
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(sess, ensure_ascii=False, indent=2).encode("utf-8"))
    finally:
        os.close(fd)


def auth_headers(sess):
    return {
        "Authorization": "Bearer " + sess["bot_token"],
        "AuthorizationType": "ilink_bot_token",
        "X-WECHAT-UIN": sess.get("uin") or "",
    }


# ---------------------------------------------------------------------------
# Inbound media download (images etc.)
#
# An inbound image item (type=2) carries image_item.media.full_url — a
# WeChat CDN download URL — plus an AES key (media.aes_key is base64 of the
# 32-char hex string in image_item.aeskey). The bytes at that URL are
# AES-128-ECB encrypted with PKCS7 padding; decrypt to get the real image.
# Reference (read-only): gfydfhcf/wechat-ilink-muse-bridge ilink.py
# download_media_item / _aes_ecb_decrypt / _parse_aes_key / _http_get_range.
# Reimplemented here; nothing was copied from or run out of that repo.
# ---------------------------------------------------------------------------

CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c"
MEDIA_MAX_BYTES = 100 * 1024 * 1024  # refuse anything larger before it eats RAM
ITEM_KEY = {2: "image_item", 3: "voice_item", 4: "file_item", 5: "video_item"}

# Standard AES S-box (FIPS-197 §5.1.1); inverse is derived from it.
_AES_SBOX = (
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b,
    0xfe, 0xd7, 0xab, 0x76, 0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0,
    0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0, 0xb7, 0xfd, 0x93, 0x26,
    0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2,
    0xeb, 0x27, 0xb2, 0x75, 0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0,
    0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84, 0x53, 0xd1, 0x00, 0xed,
    0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f,
    0x50, 0x3c, 0x9f, 0xa8, 0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5,
    0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2, 0xcd, 0x0c, 0x13, 0xec,
    0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14,
    0xde, 0x5e, 0x0b, 0xdb, 0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c,
    0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79, 0xe7, 0xc8, 0x37, 0x6d,
    0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f,
    0x4b, 0xbd, 0x8b, 0x8a, 0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e,
    0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e, 0xe1, 0xf8, 0x98, 0x11,
    0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f,
    0xb0, 0x54, 0xbb, 0x16,
)
_AES_INV_SBOX = [0] * 256
for _i, _v in enumerate(_AES_SBOX):
    _AES_INV_SBOX[_v] = _i
_AES_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36)


def _gf_mul(a, b):
    r = 0
    while b:
        if b & 1:
            r ^= a
        a = ((a << 1) ^ 0x11b) & 0xff if a & 0x80 else a << 1
        b >>= 1
    return r


def _aes128_decrypt_block_pure(block, round_keys):
    """One 16-byte AES-128-ECB decrypt (FIPS-197 InvCipher), stdlib only."""
    s = [[block[r + 4 * c] for c in range(4)] for r in range(4)]

    def add_rk(rk):
        for c in range(4):
            for r in range(4):
                s[r][c] ^= rk[4 * c + r]

    def inv_shift_rows():
        for r in range(1, 4):
            row = [s[r][c] for c in range(4)]
            for c in range(4):
                s[r][c] = row[(c - r) % 4]

    def inv_sub_bytes():
        for r in range(4):
            for c in range(4):
                s[r][c] = _AES_INV_SBOX[s[r][c]]

    def inv_mix_columns():
        for c in range(4):
            a = [s[r][c] for r in range(4)]
            s[0][c] = _gf_mul(a[0], 14) ^ _gf_mul(a[1], 11) ^ _gf_mul(a[2], 13) ^ _gf_mul(a[3], 9)
            s[1][c] = _gf_mul(a[0], 9) ^ _gf_mul(a[1], 14) ^ _gf_mul(a[2], 11) ^ _gf_mul(a[3], 13)
            s[2][c] = _gf_mul(a[0], 13) ^ _gf_mul(a[1], 9) ^ _gf_mul(a[2], 14) ^ _gf_mul(a[3], 11)
            s[3][c] = _gf_mul(a[0], 11) ^ _gf_mul(a[1], 13) ^ _gf_mul(a[2], 9) ^ _gf_mul(a[3], 14)

    add_rk(round_keys[10])
    for rnd in range(9, 0, -1):
        inv_shift_rows()
        inv_sub_bytes()
        add_rk(round_keys[rnd])
        inv_mix_columns()
    inv_shift_rows()
    inv_sub_bytes()
    add_rk(round_keys[0])
    return bytes(s[r][c] for c in range(4) for r in range(4))


def _aes128_expand_key_pure(key):
    w = [list(key[4 * i:4 * i + 4]) for i in range(4)]
    for i in range(4, 44):
        t = list(w[i - 1])
        if i % 4 == 0:
            t = t[1:] + t[:1]
            t = [_AES_SBOX[b] for b in t]
            t[0] ^= _AES_RCON[i // 4 - 1]
        w.append([w[i - 4][j] ^ t[j] for j in range(4)])
    return [b for word in w for b in word]


def _aes_ecb_decrypt_pure(ciphertext, key):
    if len(ciphertext) % 16:
        raise ValueError("ciphertext not a multiple of 16 bytes")
    rk = _aes128_expand_key_pure(key)
    round_keys = [rk[16 * i:16 * i + 16] for i in range(11)]
    out = bytearray()
    for off in range(0, len(ciphertext), 16):
        out += _aes128_decrypt_block_pure(ciphertext[off:off + 16], round_keys)
    n = out[-1]
    if not 1 <= n <= 16 or out[-n:] != bytes([n]) * n:
        raise ValueError("bad PKCS7 padding")
    return bytes(out[:-n])


def _aes_ecb_decrypt(ciphertext, key):
    """AES-128-ECB decrypt + PKCS7 unpad. Prefers `cryptography` if present."""
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        from cryptography.hazmat.primitives.padding import PKCS7
        cipher = Cipher(algorithms.AES(key), modes.ECB())
        dec = cipher.decryptor()
        padded = dec.update(ciphertext) + dec.finalize()
        unpadder = PKCS7(128).unpadder()
        return unpadder.update(padded) + unpadder.finalize()
    except ImportError:
        return _aes_ecb_decrypt_pure(ciphertext, key)


def _parse_aes_key(aes_key_b64):
    """media.aes_key is base64 of the 32-char hex string (image_item.aeskey)."""
    raw = base64.b64decode(aes_key_b64)
    if len(raw) == 16:
        return raw
    if len(raw) == 32:
        try:
            return bytes.fromhex(raw.decode("ascii"))
        except ValueError:
            pass
    raise ValueError("bad aes_key length: %d" % len(raw))


def _http_get_range(url, start=0, timeout=60):
    """GET url, resuming from byte `start`. Returns (status, data, total, complete)."""
    from http.client import IncompleteRead
    headers = {"User-Agent": "Mozilla/5.0"}
    if start:
        headers["Range"] = "bytes=%d-" % start
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        status = r.status
        total = None
        cr = r.headers.get("Content-Range")
        if cr and "/" in cr:
            try:
                total = int(cr.rsplit("/", 1)[1])
            except ValueError:
                pass
        if total is None:
            cl = r.headers.get("Content-Length")
            if cl:
                try:
                    total = int(cl) + (start if status == 206 else 0)
                except ValueError:
                    pass
        try:
            data = r.read()
            complete = True
        except IncompleteRead as e:
            data = e.partial or b""
            complete = False
        return status, data, total, complete


def detect_image_info(data):
    """(ext, mime, width, height) from magic bytes + headers; (None-safe)."""
    if data[:3] == b"\xff\xd8\xff":  # JPEG: scan for a SOF marker
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xff:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xd8, 0x01) or 0xd0 <= marker <= 0xd7:
                i += 2
                continue
            if i + 4 > len(data):
                break
            seg_len = int.from_bytes(data[i + 2:i + 4], "big")
            if marker in (0xc0, 0xc1, 0xc2) and i + 9 <= len(data):
                h = int.from_bytes(data[i + 5:i + 7], "big")
                w = int.from_bytes(data[i + 7:i + 9], "big")
                return "jpg", "image/jpeg", w, h
            i += 2 + seg_len
        return "jpg", "image/jpeg", None, None
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return ("png", "image/png",
                int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big"))
    if data[:6] in (b"GIF87a", b"GIF89a") and len(data) >= 10:
        return ("gif", "image/gif",
                int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little"))
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp", "image/webp", None, None
    return "bin", "application/octet-stream", None, None


def download_media_item(item, item_type, media_dir, tag=""):
    """Download + AES-ECB decrypt one inbound media item.

    Returns (saved_path, error): path is None and error is a short string on
    failure. Never raises for a bad item — the bridge must keep polling.
    """
    try:
        key = ITEM_KEY.get(item_type)
        if not key:
            return None, "unsupported item_type=%s" % item_type
        sub = item.get(key) or {}
        media = sub.get("media") or {}
        aes_key_b64 = media.get("aes_key")
        if not aes_key_b64:
            aes_hex = sub.get("aeskey")
            if aes_hex:
                aes_key_b64 = base64.b64encode(bytes.fromhex(aes_hex)).decode("ascii")
        if not aes_key_b64:
            return None, "no aes_key"
        aes_key = _parse_aes_key(aes_key_b64)
        full_url = media.get("full_url")
        eqp = media.get("encrypt_query_param")
        if full_url:
            url = full_url
        elif eqp:
            from urllib.parse import quote
            url = "%s/download?encrypted_query_param=%s" % (CDN_BASE_URL, quote(eqp, safe=""))
        else:
            return None, "no download url"
        ciphertext = b""
        total = None
        last_err = "no attempt"
        for attempt in range(4):
            try:
                status, chunk, total, complete = _http_get_range(
                    url, start=len(ciphertext), timeout=60)
            except Exception as e:
                last_err = "%s:%s" % (type(e).__name__, str(e)[:100])
                time.sleep(2 * (attempt + 1))
                continue
            if total is not None and total > MEDIA_MAX_BYTES:
                return None, "too large %s>%s" % (total, MEDIA_MAX_BYTES)
            if status == 206 and ciphertext:
                ciphertext += chunk
            else:
                ciphertext = chunk  # 200, or server ignored Range: restart from scratch
            if len(ciphertext) > MEDIA_MAX_BYTES:
                return None, "too large %s>%s" % (len(ciphertext), MEDIA_MAX_BYTES)
            last_err = "ok" if complete else "short read %d/%s" % (len(ciphertext), total)
            if total is not None and len(ciphertext) >= total:
                break
            if complete and ciphertext:
                break
            time.sleep(2 * (attempt + 1))
        if total is not None and len(ciphertext) < total:
            return None, "incomplete after retries %d/%s last=%s" % (len(ciphertext), total, last_err)
        if not ciphertext:
            return None, "empty download last=%s" % last_err
        plaintext = _aes_ecb_decrypt(ciphertext, aes_key)
        ext, _mime, _w, _h = detect_image_info(plaintext)
        if item_type == 4:
            fname = sub.get("file_name") or ""
            if "." in fname:
                ext = fname.rsplit(".", 1)[-1][:8]
        os.makedirs(media_dir, exist_ok=True)
        name = "%s.%s" % (tag or "%d_%06x" % (int(time.time()), secrets.randbits(24)), ext)
        path = os.path.join(media_dir, name)
        with open(path, "wb") as f:
            f.write(plaintext)
        os.chmod(path, 0o600)
        return path, None
    except Exception as e:
        return None, "%s:%s" % (type(e).__name__, str(e)[:200])



def cmd_qrcode(args):
    out = _req("GET", DEFAULT_BASE + "/ilink/bot/get_bot_qrcode?bot_type=3", timeout=15)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_status(args):
    out = _req("GET", DEFAULT_BASE + "/ilink/bot/get_qrcode_status?qrcode=" + args.qrcode,
               timeout=40)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_login(args):
    deadline = time.time() + args.timeout
    while True:
        try:
            out = _req("GET", DEFAULT_BASE + "/ilink/bot/get_qrcode_status?qrcode=" + args.qrcode,
                       timeout=40)
        except Exception as e:
            # Long-poll endpoint holds ~30s; transient network errors must not
            # kill the listener. Retry until the deadline.
            print("POLL_ERROR %s" % (e,), flush=True)
            if time.time() >= deadline:
                print("LOGIN_TIMEOUT", flush=True)
                return 1
            time.sleep(3)
            continue
        status = out.get("status")
        # NOTE: on 'confirmed' this prints bot_token; do not paste the output into chat.
        print(json.dumps(out, ensure_ascii=False), flush=True)
        if status == "confirmed":
            sess = {
                "bot_token": out["bot_token"],
                "ilink_bot_id": out.get("ilink_bot_id"),
                "ilink_user_id": out.get("ilink_user_id"),
                "baseurl": out.get("baseurl") or DEFAULT_BASE,
                "uin": base64.b64encode(secrets.token_bytes(12)).decode(),
                "created_at": int(time.time()),
            }
            save_session(sess)
            print("LOGIN_OK session saved to " + session_path(), flush=True)
            return 0
        if status == "expired":
            print("LOGIN_EXPIRED", flush=True)
            return 1
        if time.time() >= deadline:
            print("LOGIN_TIMEOUT", flush=True)
            return 1
        time.sleep(3)


def cmd_poll(args):
    sess = load_session()
    base = sess.get("baseurl") or DEFAULT_BASE
    buf = ""
    if os.path.exists(state_path()):
        try:
            with open(state_path(), "r", encoding="utf-8") as f:
                buf = json.load(f).get("get_updates_buf", "") or ""
        except Exception:
            buf = ""
    out = _req("POST", base + "/ilink/bot/getupdates",
               body={"get_updates_buf": buf, "base_info": {"channel_version": "0.1.0"}},
               headers=auth_headers(sess), timeout=65)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_send(args):
    sess = load_session()
    base = sess.get("baseurl") or DEFAULT_BASE
    text = sys.stdin.read() if args.text == "-" else args.text
    msg = {
        "to_user_id": args.to,
        "client_id": uuid.uuid4().hex,
        "message_type": 2,
        "message_state": 2,
        "item_list": [{"type": 1, "text_item": {"text": text}}],
        "context_token": args.ctx,
    }
    out = _req("POST", base + "/ilink/bot/sendmessage",
               body={"msg": msg}, headers=auth_headers(sess), timeout=30)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0 if out.get("ret", 0) == 0 else 1


def cmd_health(args):
    info = {"data_dir": data_dir(), "session": False}
    if os.path.exists(session_path()):
        try:
            sess = load_session()
            info["session"] = True
            info["ilink_bot_id"] = sess.get("ilink_bot_id")
            info["ilink_user_id"] = sess.get("ilink_user_id")
            info["created_at"] = sess.get("created_at")
        except Exception as e:
            info["session_error"] = str(e)
    if os.path.exists(state_path()):
        try:
            with open(state_path(), "r", encoding="utf-8") as f:
                st = json.load(f)
            info["last_poll_at"] = st.get("last_poll_at")
            info["seen_count"] = len(st.get("seen", []))
            info["has_cursor"] = bool(st.get("get_updates_buf"))
        except Exception as e:
            info["state_error"] = str(e)
    for d in ("inbox", "outbox", "sent", "failed", "processed"):
        p = os.path.join(data_dir(), d)
        try:
            info[d + "_count"] = len(os.listdir(p)) if os.path.isdir(p) else -1
        except Exception:
            info[d + "_count"] = -1
    print(json.dumps(info, ensure_ascii=False, indent=2))
    return 0 if info["session"] else 1


def cmd_download_media(args):
    """Download media for image items in a saved inbox/processed JSON file.

    Usage: ilink.py download-media <inbox-json> [--media-dir DIR]
    Prints {"saved": [...], "errors": [...]}; exit 0 only if all items saved.
    The JSON may be a bridge inbox record (items_raw) or a raw iLink msg
    (item_list). Used to backfill media for messages received before the
    bridge learned to download images.
    """
    with open(args.json_path, "r", encoding="utf-8") as f:
        rec = json.load(f)
    items = rec.get("items_raw") or rec.get("item_list") or []
    media_dir = args.media_dir or os.path.join(data_dir(), "media")
    tag_base = os.path.splitext(os.path.basename(args.json_path))[0]
    saved, errors = [], []
    for idx, it in enumerate(items):
        if it.get("type") != 2:
            continue
        path, err = download_media_item(it, 2, media_dir, tag="%s-%d" % (tag_base, idx))
        if path:
            try:
                with open(path, "rb") as f:
                    data = f.read()
                ext, mime, w, h = detect_image_info(data)
                saved.append({"media_path": path, "media_rel": "media/" + os.path.basename(path),
                              "mime": mime, "size_bytes": len(data), "width": w, "height": h})
            except Exception as e:
                errors.append(str(e))
        else:
            errors.append(err)
    print(json.dumps({"saved": saved, "errors": errors}, ensure_ascii=False, indent=2))
    return 0 if saved and not errors else 1


def main():
    ap = argparse.ArgumentParser(description="Minimal iLink client (stdlib only)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("qrcode", help="fetch a login QR code (prints qrcode id + image URL)")
    p = sub.add_parser("status", help="poll one QR scan status")
    p.add_argument("qrcode")
    p = sub.add_parser("login", help="poll QR status until confirmed, save session file")
    p.add_argument("qrcode")
    p.add_argument("--timeout", type=int, default=300)
    sub.add_parser("poll", help="one getupdates round (prints raw JSON)")
    p = sub.add_parser("send", help="send one text message")
    p.add_argument("--to", required=True)
    p.add_argument("--ctx", required=True)
    p.add_argument("--text", required=True, help="text, or - to read stdin")
    sub.add_parser("health", help="session + queue snapshot (exit 1 if not logged in)")
    p = sub.add_parser("download-media", help="download image items from a saved inbox JSON")
    p.add_argument("json_path")
    p.add_argument("--media-dir", default=None)
    args = ap.parse_args()
    try:
        return {
            "qrcode": cmd_qrcode, "status": cmd_status, "login": cmd_login,
            "poll": cmd_poll, "send": cmd_send, "health": cmd_health,
            "download-media": cmd_download_media,
        }[args.cmd](args)
    except RuntimeError as e:
        print("ERROR: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
