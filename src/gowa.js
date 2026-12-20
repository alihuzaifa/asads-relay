// The relay's own small client for GOWA 10 (the WhatsApp server). Only the relay knows its password.
//   POST /devices, GET /devices/{id}/status, POST /devices/{id}/login/code, /logout, /reconnect
//   POST /send/message, /send/audio, /send/image, POST /message/{id}/read  (header X-Device-Id)
export class GowaError extends Error {
  constructor(message, { status = 0, code = '', down = false } = {}) {
    super(message);
    Object.assign(this, { status, code, down });
  }
}

export function gowaClient({ url, user, pass, device = 'asads-eats', fetchFn = fetch, timeout = 20_000 }) {
  const base = String(url).replace(/\/+$/, '');
  const auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  let made = false;

  async function ask(method, path, body, { form, raw, scoped = false } = {}) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeout);
    let r;
    try {
      r = await fetchFn(base + path, {
        method,
        headers: { authorization: auth, accept: raw ? '*/*' : 'application/json', ...(scoped ? { 'x-device-id': device } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: form ?? (body ? JSON.stringify(body) : undefined),
        signal: stop.signal,
      });
    } catch {
      throw new GowaError('WhatsApp server did not answer', { down: true });
    } finally {
      clearTimeout(timer);
    }
    if (raw) return r;
    let json = null;
    try {
      json = await r.json();
    } catch {
      // not the server's own answer
    }
    if (!json || r.status >= 502) throw new GowaError('WhatsApp server did not answer', { status: r.status, down: true });
    return { status: r.status, ok: r.ok, code: String(json.code ?? ''), message: String(json.message ?? ''), results: json.results ?? {} };
  }

  async function slot() {
    if (made) return;
    const r = await ask('POST', '/devices', { device_id: device });
    if (!r.ok && r.code !== 'DEVICE_ALREADY_EXISTS') throw new GowaError('Could not make the device', { status: r.status, code: r.code });
    made = true;
  }
  const at = `/devices/${encodeURIComponent(device)}`;

  return {
    device,
    async status() {
      const r = await ask('GET', `${at}/status`);
      if (r.status === 404) return { linked: false, online: false, jid: '' };
      if (!r.ok) throw new GowaError('status failed', { status: r.status, code: r.code });
      made = true;
      return { linked: !!r.results.is_logged_in, online: !!r.results.is_connected, jid: String(r.results.jid ?? '') };
    },
    async reconnect() {
      await ask('POST', `${at}/reconnect`);
    },
    async code(phone) {
      await slot();
      let r = await ask('POST', `${at}/login/code`, { phone });
      if (r.status === 404) {
        made = false;
        await slot();
        r = await ask('POST', `${at}/login/code`, { phone });
      }
      return r;
    },
    async logout() {
      const r = await ask('POST', `${at}/logout`);
      if (!r.ok && r.status !== 404) throw new GowaError('logout failed', { status: r.status, code: r.code });
    },
    async sendText(phone, message, replyId) {
      const r = await ask('POST', '/send/message', { phone, message, ...(replyId ? { reply_message_id: replyId } : {}) }, { scoped: true });
      return sent(r);
    },
    async sendAudio(phone, bytes, mime, ptt = true) {
      const form = new FormData();
      form.set('phone', phone);
      form.set('ptt', ptt ? 'true' : 'false');
      const ext = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/wav': 'wav' }[mime] || 'ogg';
      form.set('audio', new Blob([bytes], { type: mime }), `voice.${ext}`);
      return sent(await ask('POST', '/send/audio', null, { form, scoped: true }));
    },
    async sendImage(phone, bytes, mime, caption = '') {
      const form = new FormData();
      form.set('phone', phone);
      if (caption) form.set('caption', caption);
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mime] || 'jpg';
      form.set('image', new Blob([bytes], { type: mime }), `photo.${ext}`);
      return sent(await ask('POST', '/send/image', null, { form, scoped: true }));
    },
    /** Changes the text of a message we sent (WhatsApp allows it for about 15 minutes). POST /message/{id}/update */
    async edit(phone, id, message) {
      const r = await ask('POST', `/message/${encodeURIComponent(id)}/update`, { phone, message }, { scoped: true });
      return done(r);
    },
    /** Deletes a message we sent for everyone. POST /message/{id}/revoke */
    async revoke(phone, id) {
      const r = await ask('POST', `/message/${encodeURIComponent(id)}/revoke`, { phone }, { scoped: true });
      return done(r);
    },
    /** Tells WhatsApp a message was read (blue ticks for the customer). POST /message/{id}/read. True when GOWA took it. */
    async markRead(phone, id) {
      try {
        return (await ask('POST', `/message/${encodeURIComponent(id)}/read`, { phone }, { scoped: true })).ok;
      } catch {
        return false;
      }
    },
    /** A voice note was played (the blue microphone). POST /message/{id}/played. True when GOWA took it. */
    async played(phone, id) {
      try {
        return (await ask('POST', `/message/${encodeURIComponent(id)}/played`, { phone }, { scoped: true })).ok;
      } catch {
        return false;
      }
    },
    /** A file GOWA saved (statics/media/...), or null. */
    async file(path) {
      const clean = String(path).replace(/^\/+/, '');
      if (!/^statics\//.test(clean) || clean.includes('..')) return null;
      const r = await ask('GET', '/' + clean.split('/').map(encodeURIComponent).join('/'), null, { raw: true });
      if (!r.ok) return null;
      return { mime: (r.headers.get('content-type') || 'application/octet-stream').split(';')[0], data: Buffer.from(await r.arrayBuffer()) };
    },
  };
}

function done(r) {
  if (r.status === 409 || r.code === 'DEVICE_NOT_READY') throw new GowaError('WhatsApp is not connected', { status: r.status, code: r.code });
  // GOWA says "WhatsApp action succeeded, but failed to update local message ..." when only its own copy could not be
  // changed: the customer HAS the edit or the delete, so this is a success
  if (!r.ok && /action succeeded/i.test(r.message)) return;
  if (!r.ok) throw new GowaError(`WhatsApp did not allow it: ${r.message}`.slice(0, 200), { status: r.status, code: r.code });
}

function sent(r) {
  if (r.status === 409 || r.code === 'DEVICE_NOT_READY') throw new GowaError('WhatsApp is not connected', { status: r.status, code: r.code });
  const id = r.results.message_id ?? r.results.id;
  if (!r.ok || !id) throw new GowaError('WhatsApp did not take the message', { status: r.status, code: r.code });
  return { id: String(id) };
}
