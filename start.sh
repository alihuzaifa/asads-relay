#!/bin/sh
# Runs GOWA and the relay side by side; if either stops, the container stops (Render then starts it again).
set -e
for k in RELAY_TOKEN GOWA_USER GOWA_PASS GOWA_WEBHOOK_SECRET; do
  eval "v=\${$k:-}"
  [ -n "$v" ] || { echo "$k is not set"; exit 1; }
done

# GOWA: its own login, listening inside the container only, telling the relay about every message and receipt
export APP_PORT=3000
export APP_BASIC_AUTH="$GOWA_USER:$GOWA_PASS"
export APP_OS="${APP_OS:-Asads Eats}"
export WHATSAPP_WEBHOOK="http://127.0.0.1:${PORT:-8080}/webhook/gowa"
export WHATSAPP_WEBHOOK_SECRET="$GOWA_WEBHOOK_SECRET"
export WHATSAPP_WEBHOOK_EVENTS="message,message.ack,message.edited,message.revoked"
# LINK_PHONE (the one number that may be linked) is read by the relay from the container's environment; without it nothing can be paired
[ -n "${LINK_PHONE:-}" ] || echo "LINK_PHONE is not set: the app will say Not set up and no number can be linked"
export WHATSAPP_AUTO_DOWNLOAD_MEDIA=true
export WHATSAPP_AUTO_REPLY=""
export WHATSAPP_AUTO_MARK_READ=false
export MCP_ENABLED=false
export GOWA_URL="http://127.0.0.1:3000"
# an empty DB_URI means "use files": GOWA must not see an empty value. A real one is shared: GOWA keeps its session
# there (so a restart does not unlink the number) and the relay keeps the chats (its tables are all named relay_*).
[ -n "${DB_URI:-}" ] || unset DB_URI

# the dashboard download from GitHub is rate-limited on shared hosts and GOWA stops when it fails; the app does not use the dashboard
/entrypoint.sh rest --ui-enabled=false --ui-auto-update=false &
GOWA_PID=$!
mkdir -p /relay/data
node /relay/src/index.js &
RELAY_PID=$!
echo "relay started pid $RELAY_PID"

trap 'kill $GOWA_PID $RELAY_PID 2>/dev/null' TERM INT
while kill -0 $GOWA_PID 2>/dev/null && kill -0 $RELAY_PID 2>/dev/null; do sleep 2; done
echo "gowa=$GOWA_PID relay=$RELAY_PID"; ps 2>&1 | head -20; [ -d /proc/$GOWA_PID ] && echo "gowa proc dir exists"; [ -d /proc/$RELAY_PID ] && echo "relay proc dir exists"; kill -0 $GOWA_PID; echo "kill0 gowa rc=$?"; kill -0 $RELAY_PID; echo "kill0 relay rc=$?"
kill $GOWA_PID $RELAY_PID 2>/dev/null || true
exit 1
