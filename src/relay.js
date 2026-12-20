// The relay: GOWA (WhatsApp) tells it about every message and receipt, it keeps them, and the app asks it
// for them with its own token. The app never holds the GOWA password.
import http from 'node:http';
import crypto from 'node:crypto';
import { GowaError } from './gowa.js';

const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** The sender's number or id from a WhatsApp id: 923001234567:4@s.whatsapp.net -> 923001234567 */
export const numberOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');

const MIME_EXT = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const EARLY_LIFE = 60_000;
/** WhatsApp lets a sent message be edited for about 15 minutes, and deleted for everyone for about 2 days. */
export const EDIT_WINDOW = 15 * 60_000;
export const REVOKE_WINDOW = 2 * 24 * 3600_000;

/**
 * `linkPhone` (LINK_PHONE) is the one number that may be linked, digits with the country code. The app never sends a
 * number: a code is always asked for this one, and if any other number gets linked it is logged out again.
 */
export function createRelay({ store, gowa, token, webhookSecret, linkPhone = '', watchMs = 3000, maxMedia = 16 * 1024 * 1024, now = () => Date.now(), retryMs = 1500, log = () => {} }) {
  if (!token || token.length < 16) throw new Error('RELAY_TOKEN must be at least 16 characters');
  if (!webhookSecret || webhookSecret.length < 8) throw new Error('GOWA_WEBHOOK_SECRET must be at least 8 characters');
  linkPhone = String(linkPhone ?? '').replace(/\D/g, '');
  if (linkPhone && !/^\d{8,15}$/.test(linkPhone)) throw new Error('LINK_PHONE must be digits with the country code, e.g. 923001234567');
  let wrong = false; // a number that is not LINK_PHONE was linked and has been logged out
  let watching = null;
  const early = new Map(); // receipts that came before we had saved the message
  let woke = 0;
  const pending = new Set(); // media downloads still running (tests wait for them)
  const unsent = new Map(); // read receipts GOWA did not take yet

  const rank = ['sent', 'delivered', 'read'];
  const remember = (id, status) => {
    const old = early.get(id);
    if (!old || rank.indexOf(status) > rank.indexOf(old.status)) early.set(id, { status, at: now() });
    for (const [k, v] of early) if (now() - v.at > EARLY_LIFE) early.delete(k);
  };

  async function download(id, path, kind) {
    for (let tries = 0; tries < 3; tries++) {
      try {
        const f = await gowa.file(path);
        if (f && f.data.length <= maxMedia) {
          await store.putMedia(id, f.mime, f.data);
          await store.attachMedia(id, id, 0);
          return;
        }
        if (f) return; // too big: the message stays, without its file
      } catch (e) {
        log('media', kind, e.message);
      }
      if (retryMs) await new Promise((r) => setTimeout(r, retryMs));
    }
  }
  const later = (p) => {
    pending.add(p);
    p.finally(() => pending.delete(p));
  };

  const pathOf = (v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? v.path || '' : '');
  const captionOf = (v) => (v && typeof v === 'object' ? v.caption || '' : '');

  async function onMessage(p) {
    const chat = String(p.chat_id ?? '');
    // only one-to-one chats: groups, status updates and channels are not the shop's orders
    if (!chat || /@g\.us$|^status@broadcast$|@newsletter$|@broadcast$/.test(chat) || !p.id) return;
    const fromMe = !!p.is_from_me;
    const at = Date.parse(p.timestamp) || now();
    let kind = 'text';
    let text = String(p.body ?? '');
    let path = '';
    if (p.audio) (kind = 'voice'), (path = pathOf(p.audio));
    else if (p.image) (kind = 'image'), (path = pathOf(p.image)), (text = text || captionOf(p.image));
    else if (!text) {
      const label = p.video ? 'Video' : p.document ? 'Document' : p.sticker ? 'Sticker' : p.video_note ? 'Video' : '';
      if (!label && !p.reaction) return;
      kind = 'other';
      text = label || '';
    }
    if (kind === 'text' && !text) return;
    const reply = p.replied_to_id ? { id: String(p.replied_to_id), text: String(p.quoted_body ?? '').slice(0, 80) } : null;
    const e = early.get(String(p.id));
    const m = await store.saveMessage(
      { id: String(p.id), chat, fromMe, kind, text: text.slice(0, 4000), at, status: fromMe ? e?.status || 'sent' : 'sent', reply },
      { name: fromMe ? '' : String(p.sender_display_name || p.from_name || '').slice(0, 80), phone: numberOf(chat) },
    );
    if (path) later(download(m.id, path, kind));
  }

  // the customer (or the shop's own phone) changed a message
  async function onEdited(p) {
    const id = String(p.original_message_id ?? '');
    const text = String(p.body ?? '').slice(0, 4000);
    if (id && text) await store.editMessage(id, text);
  }
  async function onRevoked(p) {
    const id = String(p.revoked_message_id ?? '');
    if (id) await store.deleteMessage(id);
  }

  /** True when the linked number is not LINK_PHONE: it is logged out at once and `wrong` is remembered for the status. */
  async function enforce(s) {
    if (!s.linked || !linkPhone || numberOf(s.jid) === linkPhone) return false;
    wrong = true;
    try {
      await gowa.logout();
    } catch (e) {
      log('wrong number: logout failed', e.message);
    }
    return true;
  }
  // after a code is given, look every few seconds (up to 5 minutes) so a wrong number is cut off even if the app is not looking
  function watch() {
    if (!watchMs || watching) return;
    const until = now() + 5 * 60_000;
    const loop = async () => {
      watching = null;
      let linked = false;
      try {
        const s = await gowa.status();
        await enforce(s);
        linked = s.linked;
      } catch {
        // GOWA not answering: try again
      }
      if (linked || now() > until) return;
      watching = setTimeout(loop, watchMs);
      watching.unref?.();
    };
    watching = setTimeout(loop, watchMs);
    watching.unref?.();
  }

  async function onAck(p) {
    const status = p.receipt_type === 'delivered' ? 'delivered' : p.receipt_type === 'read' || p.receipt_type === 'played' ? 'read' : '';
    if (!status) return;
    for (const id of p.ids ?? []) if (!(await store.setStatus(String(id), status))) remember(String(id), status);
  }

  // ---------- http ----------
  const json = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', ...cors });
    res.end(JSON.stringify(body));
  };
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-client-id',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  };

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const parts = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > limit) {
          reject(Object.assign(new Error('too big'), { status: 413 }));
          req.destroy();
        } else parts.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });
  }

  const fromGowa = (res, e) => {
    if (e instanceof GowaError) {
      log('gowa said no:', e.status, e.code, e.message); // what GOWA answered (never a password or token)
      if (e.down) return json(res, 502, { error: 'gowa_down' });
      if (e.status === 409 || e.code === 'DEVICE_NOT_READY') return json(res, 409, { error: 'not_linked' });
      return json(res, 502, { error: 'gowa_refused' });
    }
    log('error', e?.message);
    return json(res, 500, { error: 'server' });
  };

  async function webhook(req, res, raw) {
    const sig = String(req.headers['x-hub-signature-256'] ?? '');
    const want = 'sha256=' + crypto.createHmac('sha256', webhookSecret).update(raw).digest('hex');
    if (!same(sig, want)) return json(res, 401, { error: 'bad_signature' });
    const stamp = Number(req.headers['x-webhook-timestamp']);
    if (stamp) {
      const ms = stamp < 1e12 ? stamp * 1000 : stamp;
      if (Math.abs(now() - ms) > 10 * 60_000) return json(res, 401, { error: 'old' });
    }
    let ev;
    try {
      ev = JSON.parse(raw.toString('utf8'));
    } catch {
      return json(res, 400, { error: 'bad_body' });
    }
    // an event from a session that is not the shop's number: nothing is kept, and that session is cut off
    if (linkPhone && ev.device_jid && numberOf(ev.device_jid) !== linkPhone) {
      gowa.status().then(enforce).catch(() => {});
      return json(res, 200, { ok: true });
    }
    // saved before the answer (a database write is quick; the media file is fetched after)
    try {
      if (ev.event === 'message') await onMessage(ev.payload ?? {});
      else if (ev.event === 'message.ack') await onAck(ev.payload ?? {});
      else if (ev.event === 'message.edited') await onEdited(ev.payload ?? {});
      else if (ev.event === 'message.revoked') await onRevoked(ev.payload ?? {});
    } catch (e) {
      log('webhook', ev.event, e.message);
    }
    json(res, 200, { ok: true });
  }

  const chatIdOf = (s) => decodeURIComponent(s);

  async function api(req, res, url) {
    const path = url.pathname;
    const q = url.searchParams;
    const given = (req.headers.authorization || '').replace(/^Bearer /i, '') || (/^\/v1\/media\//.test(path) ? q.get('token') || '' : '');
    if (!same(given, token)) return json(res, 401, { error: 'no' });

    try {
      if (path === '/v1/status' && req.method === 'GET') {
        const s = await gowa.status();
        // some other number got linked: logged out here, and said so
        if (await enforce(s)) return json(res, 200, { connected: false, online: false, number: '', phone: linkPhone, state: 'wrong_number' });
        // linked but the line dropped: ask GOWA to connect again, at most twice a minute
        if (s.linked && !s.online && now() - woke > 30_000) {
          woke = now();
          gowa.reconnect().catch(() => {});
        }
        const state = s.linked ? 'linked' : !linkPhone ? 'not_set_up' : wrong ? 'wrong_number' : 'unlinked';
        return json(res, 200, { connected: s.linked, online: s.online, number: s.linked ? numberOf(s.jid) : '', phone: linkPhone, state });
      }
      if (path === '/v1/unread' && req.method === 'GET') return json(res, 200, await store.unread());
      if (path === '/v1/link/code' && req.method === 'POST') {
        // whatever the app sends, the number is the one set on this server
        if (!linkPhone) return json(res, 503, { error: 'not_set_up' });
        wrong = false;
        const r = await gowa.code(linkPhone);
        if (r.code === 'ALREADY_LOGGED_IN') return json(res, 409, { error: 'already' });
        if (r.status === 429 || /rate|too many/i.test(r.message)) return json(res, 429, { error: 'too_many' });
        if (r.status === 400) return json(res, 400, { error: 'bad_number' });
        if (!r.ok || !r.results.pair_code) return json(res, 502, { error: 'gowa_refused' });
        watch();
        return json(res, 200, { code: String(r.results.pair_code) });
      }
      if (path === '/v1/unlink' && req.method === 'POST') {
        await gowa.logout();
        return json(res, 200, { ok: true });
      }
      if (path === '/v1/chats' && req.method === 'GET') return json(res, 200, { chats: await store.chats() });
      if (path === '/v1/changes' && req.method === 'GET') {
        const after = Math.max(0, parseInt(q.get('after') ?? '0', 10) || 0);
        const limit = Math.min(500, Math.max(1, parseInt(q.get('limit') ?? '300', 10) || 300));
        return json(res, 200, await store.changes(after, limit));
      }
      let m;
      if ((m = path.match(/^\/v1\/media\/([^/]+)$/)) && req.method === 'GET') {
        const f = await store.media(decodeURIComponent(m[1]));
        if (!f) return json(res, 404, { error: 'none' });
        res.writeHead(200, { 'content-type': f.mime, 'content-length': f.data.length, 'cache-control': 'private, max-age=86400', ...cors });
        return res.end(f.data);
      }
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/messages$/)) && req.method === 'POST') {
        const chat = chatIdOf(m[1]);
        const b = JSON.parse((await readBody(req, 16 * 1024)).toString() || '{}');
        const text = String(b.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
        if (!text) return json(res, 400, { error: 'empty' });
        const cid = String(b.cid ?? '').slice(0, 64);
        const dup = await store.byClientId(cid);
        if (dup) return json(res, 200, { message: dup }); // the same send again (a retry after a lost answer)
        const r = await gowa.sendText(chat, text, b.replyTo?.id);
        const saved = await store.saveMessage(
          { id: r.id, chat, fromMe: true, kind: 'text', text, at: now(), status: early.get(r.id)?.status || 'sent', reply: b.replyTo?.id ? { id: String(b.replyTo.id), text: String(b.replyTo.text ?? '').slice(0, 80) } : null, clientId: cid },
          { phone: numberOf(chat) },
        );
        return json(res, 200, { message: saved });
      }
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/messages\/([^/]+)\/edit$/)) && req.method === 'POST') {
        const chat = chatIdOf(m[1]);
        const old = await store.message(decodeURIComponent(m[2]));
        if (!old || old.chat !== chat) return json(res, 404, { error: 'none' });
        const b = JSON.parse((await readBody(req, 16 * 1024)).toString() || '{}');
        const text = String(b.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
        if (!text) return json(res, 400, { error: 'empty' });
        if (!old.fromMe || old.kind !== 'text' || old.deleted) return json(res, 400, { error: 'not_allowed' });
        if (now() - old.at > EDIT_WINDOW) return json(res, 409, { error: 'too_old' });
        if (text === old.text) return json(res, 200, { message: old });
        await gowa.edit(chat, old.id, text);
        return json(res, 200, { message: await store.editMessage(old.id, text) });
      }
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/messages\/([^/]+)$/)) && req.method === 'DELETE') {
        const chat = chatIdOf(m[1]);
        const old = await store.message(decodeURIComponent(m[2]));
        if (!old || old.chat !== chat) return json(res, 404, { error: 'none' });
        if (!old.fromMe) return json(res, 400, { error: 'not_allowed' });
        if (old.deleted) return json(res, 200, { message: old });
        if (now() - old.at > REVOKE_WINDOW) return json(res, 409, { error: 'too_old' });
        await gowa.revoke(chat, old.id);
        return json(res, 200, { message: await store.deleteMessage(old.id) });
      }
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/voice$/)) && req.method === 'POST') {
        const chat = chatIdOf(m[1]);
        const bytes = await readBody(req, maxMedia);
        if (!bytes.length) return json(res, 400, { error: 'empty' });
        const mime = String(req.headers['content-type'] || 'audio/ogg').split(';')[0];
        const cid = String(req.headers['x-client-id'] ?? '').slice(0, 64);
        const dup = await store.byClientId(cid);
        if (dup) return json(res, 200, { message: dup });
        const r = await gowa.sendAudio(chat, bytes, mime, true);
        await store.putMedia(r.id, mime, bytes);
        const saved = await store.saveMessage({ id: r.id, chat, fromMe: true, kind: 'voice', text: '', media: r.id, at: now(), status: early.get(r.id)?.status || 'sent', clientId: cid }, { phone: numberOf(chat) });
        return json(res, 200, { message: saved, ext: MIME_EXT[mime] || 'bin' });
      }
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/image$/)) && req.method === 'POST') {
        const chat = chatIdOf(m[1]);
        const bytes = await readBody(req, maxMedia);
        if (!bytes.length) return json(res, 400, { error: 'empty' });
        const mime = String(req.headers['content-type'] || 'image/jpeg').split(';')[0];
        if (!mime.startsWith('image/')) return json(res, 400, { error: 'not_an_image' });
        const cid = String(req.headers['x-client-id'] ?? '').slice(0, 64);
        const dup = await store.byClientId(cid);
        if (dup) return json(res, 200, { message: dup });
        const r = await gowa.sendImage(chat, bytes, mime);
        await store.putMedia(r.id, mime, bytes);
        const saved = await store.saveMessage({ id: r.id, chat, fromMe: true, kind: 'image', text: '', media: r.id, at: now(), status: early.get(r.id)?.status || 'sent', clientId: cid }, { phone: numberOf(chat) });
        return json(res, 200, { message: saved });
      }
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/read$/)) && req.method === 'POST') {
        const chat = chatIdOf(m[1]);
        const { ids } = await store.markRead(chat);
        // tell WhatsApp too (the blue ticks on the customer's phone); a failure here must not fail the call.
        // A receipt GOWA did not take is remembered and sent again the next time this chat is read.
        const again = [...unsent.values()].filter((x) => x.chat === chat).map((x) => x.id);
        for (const id of [...new Set([...again, ...ids.slice(-100)])]) {
          const key = `${chat}|${id}`;
          if (await gowa.markRead(chat, id)) unsent.delete(key);
          else {
            log('read receipt not taken by GOWA', id);
            if (unsent.size < 500) unsent.set(key, { chat, id });
          }
        }
        return json(res, 200, { ok: true });
      }
      // a voice note of the customer's was played here: the blue microphone on their phone
      if ((m = path.match(/^\/v1\/chats\/([^/]+)\/messages\/([^/]+)\/played$/)) && req.method === 'POST') {
        const chat = chatIdOf(m[1]);
        const old = await store.message(decodeURIComponent(m[2]));
        if (!old || old.chat !== chat) return json(res, 404, { error: 'none' });
        if (old.fromMe || old.kind !== 'voice') return json(res, 400, { error: 'not_allowed' });
        if (!(await gowa.played(chat, old.id))) log('played receipt not taken by GOWA', old.id);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'none' });
    } catch (e) {
      if (e?.status === 413) return json(res, 413, { error: 'too_big' });
      if (e instanceof SyntaxError) return json(res, 400, { error: 'bad_body' });
      return fromGowa(res, e);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') return (res.writeHead(204, cors), res.end());
      const url = new URL(req.url, 'http://relay');
      if (url.pathname === '/health') return json(res, 200, { ok: true });
      if (url.pathname === '/webhook/gowa' && req.method === 'POST') return webhook(req, res, await readBody(req, 2 * 1024 * 1024));
      return await api(req, res, url);
    } catch (e) {
      if (!res.headersSent) json(res, e?.status === 413 ? 413 : 500, { error: 'server' });
    }
  });

  return {
    server,
    /** Waits for media still being fetched (for tests). */
    idle: () => Promise.all([...pending]),
    listen: (port, host = '0.0.0.0') => new Promise((r) => server.listen(port, host, () => r(server.address().port))),
    close: () => new Promise((r) => (clearTimeout(watching), (watching = null), server.closeAllConnections?.(), server.close(r))),
  };
}
