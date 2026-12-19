# Relay (WhatsApp for Online Orders)

```
customer's WhatsApp  <->  GOWA 10.5.0  --webhook-->  relay  <--token--  the app (Online Orders, More > WhatsApp)
```

GOWA is the WhatsApp server (unchanged). The relay is a small Node service (no framework, Node 24) that
receives GOWA's signed webhooks (message in, receipts, voice notes and photos saved), keeps the chats, and gives the
app a small JSON API with **its own token**. The app never holds the GOWA password.

Storage: a SQLite file by default; set `DB_URI=postgres://...` to keep everything in Postgres instead (Render free
has no disk). Voice notes and photos are stored in the same database.

## Environment variable names

| Name | What |
| --- | --- |
| `RELAY_TOKEN` | The app's key to the relay, 16+ characters. Also `EXPO_PUBLIC_RELAY_TOKEN` in the app build. |
| `GOWA_USER`, `GOWA_PASS` | GOWA's own login, used only between relay and GOWA. |
| `GOWA_WEBHOOK_SECRET` | GOWA signs webhooks with it (header `X-Hub-Signature-256`); the relay refuses anything else. 8+ characters. |
| `LINK_PHONE` | The only number that may be linked, digits with country code (`923001234567`). The app sends no number: `POST /v1/link/code` always uses this one. Unset = pairing refused (`503 not_set_up`). If another number gets linked it is logged out and `/v1/status` says `wrong_number`. |
| `DB_URI` | Optional Postgres address. Empty = SQLite. |
| `PORT` | Public port (default 8080; Render sets it). |
| `GOWA_URL`, `GOWA_DEVICE`, `DB_FILE`, `HOST` | Only when running the relay on its own (the image sets them). |

Never put real values in git. Use a long random value for each.

## The API (all need `Authorization: Bearer <RELAY_TOKEN>`)

| Call | |
| --- | --- |
| `GET /health` | no token; for UptimeRobot |
| `GET /v1/status` | `{ connected, online, number, state }`, state = `linked`, `unlinked`, `wrong_number`, `not_set_up` |
| `GET /v1/unread` | `{ unread, seq }`: one number from the database, no messages. The app asks it every 10 s while open on another tab |
| `POST /v1/link/code` (body ignored) | `{ code }` (8 letters) for `LINK_PHONE`; 409 `already`, 429 `too_many`, 503 `not_set_up` |
| `POST /v1/chats/:id/messages/:mid/edit` `{ text }` | edit our own text message on WhatsApp (GOWA `POST /message/{id}/update`); 409 `too_old` after 15 minutes |
| `DELETE /v1/chats/:id/messages/:mid` | delete our own message for everyone (GOWA `POST /message/{id}/revoke`); 409 `too_old` after 2 days |
| `POST /v1/unlink` | |
| `GET /v1/chats` | the chat list |
| `GET /v1/changes?after=N&limit=` | what changed after cursor N (messages, receipts, chats); `more` = ask again |
| `POST /v1/chats/:id/messages` `{ text, cid, replyTo? }` | send text; the same `cid` again is not sent twice |
| `POST /v1/chats/:id/voice` (audio bytes, `X-Client-Id`) | send a voice note (GOWA `/send/audio`, needs ffmpeg: in the image) |
| `POST /v1/chats/:id/read` | mark read here and on WhatsApp (blue ticks); a receipt GOWA misses is sent again on the next read |
| `POST /v1/chats/:id/messages/:mid/played` | a customer's voice note was heard (blue microphone) |
| `GET /v1/media/:id` | voice note or photo; for media only the token may be `?token=` |
| `POST /webhook/gowa` | GOWA only; signature checked, old stamps refused |

The app asks `/v1/changes` every 2 s while a chat is open and every 4 s on the chat list, only while the Online tab is open and the app is in front; on other tabs it asks `/v1/unread` every 10 s (foreground only) for the number on the tab.
Webhooks `message.edited` and `message.revoked` (customer edits or deletes) update the chat; GOWA must be started with `WHATSAPP_WEBHOOK_EVENTS=message,message.ack,message.edited,message.revoked` (the image's `start.sh` does).
The app records voice notes (mic button) and sends them with `/voice`.

## On this computer

```
copy .env.example .env      # fill the values (names above), LINK_PHONE included
docker compose up -d --build
curl http://localhost:8787/health
```

One container `asads-relay-app` runs GOWA and the relay (only port 8787 is open (change it with `RELAY_PORT` in `.env`); GOWA is inside). The linked number
and the chats are kept in Docker volumes. Stop with `docker compose stop`.

Relay alone, against a GOWA you already run (needs Node 24):

```
cd server/relay
$env:RELAY_TOKEN='...'; $env:GOWA_URL='http://127.0.0.1:3011'; $env:GOWA_USER='...'; $env:GOWA_PASS='...'; $env:GOWA_WEBHOOK_SECRET='...'
node src/index.js
```

(GOWA must then be started with `WHATSAPP_WEBHOOK=http://<relay>/webhook/gowa`, the same `WHATSAPP_WEBHOOK_SECRET`,
`WHATSAPP_WEBHOOK_EVENTS=message,message.ack,message.edited,message.revoked` and `WHATSAPP_AUTO_DOWNLOAD_MEDIA=true`; the image's `start.sh` does this.)

## On Render (Ali does this)

1. New > Web Service > this repo, Runtime **Docker**, Root directory `server/relay`, Dockerfile `Dockerfile`, Free plan.
2. Environment: `RELAY_TOKEN`, `GOWA_USER`, `GOWA_PASS`, `GOWA_WEBHOOK_SECRET`, and `DB_URI` (see below). Leave `PORT` alone.
3. Health check path `/health`.
4. **Free has no disk.** Set `DB_URI` to a free Postgres (for example a Supabase or Neon connection string). The
   image gives the same address to GOWA (its WhatsApp session) and to the relay (the chats; its tables are all named
   `relay_*`), so a restart or deploy keeps both. Without `DB_URI` everything is in files and is lost at every restart
   on free: the number would have to be linked again from More > WhatsApp. (The relay on Postgres is tested here;
   GOWA keeping its session in Postgres is GOWA's own feature and is not tested here.)
5. After deploy, the app build needs `EXPO_PUBLIC_RELAY_URL=https://<service>.onrender.com` and `EXPO_PUBLIC_RELAY_TOKEN`.

## UptimeRobot

A free Render service sleeps after 15 minutes without a request, and while it sleeps no webhook arrives and the
session drops. Add a monitor: type **HTTP(s)**, URL `https://<service>.onrender.com/health`, interval **5 minutes**.
That keeps it awake.

## The app build and a test APK

A normal build reads `EXPO_PUBLIC_RELAY_URL` and `EXPO_PUBLIC_RELAY_TOKEN` (`.env.local` or the shell). Without them the
Online tab is the offline sample.

A TEST build that installs next to the real app (id `com.alihuzaifa.asadseats.test`, name "Asads Eats Test", plain http
allowed, no updates, no backup keys; move `.env.local` aside first):

```
$env:APP_VARIANT='test'; $env:ALLOW_HTTP='1'; $env:UPDATE_CHANNEL='test'
$env:EXPO_PUBLIC_RELAY_URL='http://<this PC's Wi-Fi address>:8787'; $env:EXPO_PUBLIC_RELAY_TOKEN='<RELAY_TOKEN>'
npx expo prebuild --platform android --clean --no-install
cd android; .\gradlew.bat assembleRelease '-PreactNativeArchitectures=arm64-v8a,armeabi-v7a'
```

(`JAVA_HOME` and `ANDROID_HOME` as in the main README.) The APK is `android\app\build\outputs\apk\release\app-release.apk`.

## Checked and not checked

Tested here with a pretend GOWA (`tests/fake-gowa.mjs`): webhooks and signatures, receipts, media, sending, retries,
restart, the app against the relay. Not tested: a real WhatsApp number, GOWA calling the webhook itself, Postgres
on Render.
