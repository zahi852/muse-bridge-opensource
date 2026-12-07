#!/bin/bash
# qq-send.sh — proactive QQ push (scheduled reminders, important notices).
# Writes a message into the qq-bridge outbox; the qq-bridge send loop
# delivers it via the QQ C2C API (active message, no msg_id).
#
# Usage:
#   qq-send.sh "提醒正文"            # send to the whitelisted owner
#   qq-send.sh "提醒正文" <openid>   # send to an explicit openid
#
# Requires the owner to have messaged the bot at least once (peer.json must
# exist) unless an explicit openid is given. Delivery requires the bot's
# active C2C messaging permission.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
TEXT="${1:-}"
if [ -z "$TEXT" ]; then
  echo "usage: qq-send.sh \"text\" [openid]" >&2
  exit 1
fi
OPENID="${2:-}"
if [ -z "$OPENID" ]; then
  OPENID="$(python3 -c "import json; print(json.load(open('$DIR/peer.json'))['user_openid'])" 2>/dev/null || true)"
fi
if [ -z "$OPENID" ]; then
  echo "no owner openid yet (peer.json missing); have the owner send a QQ message to the bot first" >&2
  exit 1
fi
mkdir -p "$DIR/outbox"
NAME="$(date +%s%3N)-proactive-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n').json"
python3 - "$DIR/outbox/$NAME" "$OPENID" "$TEXT" <<'PYEOF'
import json, sys
path, openid, text = sys.argv[1], sys.argv[2], sys.argv[3]
job = {"to_user_id": openid, "client_id": "qq-send-" + path.split("/")[-1].replace(".json", ""), "text": text, "proactive": True}
with open(path, "w", encoding="utf-8") as f:
    json.dump(job, f, ensure_ascii=False)
PYEOF
echo "queued $NAME"
