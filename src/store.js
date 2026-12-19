// The relay's storage: chats, messages and media. SQLite file by default (node:sqlite, nothing to
// install); set DB_URI=postgres://... to keep it in Postgres instead (Render free has no disk).
// Both speak the same plain SQL, so the rest of the relay does not know which one it has.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS relay_chats (
    id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
    last_at BIGINT NOT NULL DEFAULT 0, last_text TEXT NOT NULL DEFAULT '', last_from_me INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0, upd BIGINT NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS relay_messages (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, from_me INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'text',
    body TEXT NOT NULL DEFAULT '', media_id TEXT NOT NULL DEFAULT '', secs INTEGER NOT NULL DEFAULT 0,
    at BIGINT NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'sent', reply_id TEXT NOT NULL DEFAULT '',
    reply_text TEXT NOT NULL DEFAULT '', client_id TEXT NOT NULL DEFAULT '', upd BIGINT NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS relay_messages_upd ON relay_messages (upd)',
  'CREATE INDEX IF NOT EXISTS relay_messages_chat ON relay_messages (chat_id, at)',
  'CREATE INDEX IF NOT EXISTS relay_messages_client ON relay_messages (client_id)',
  `CREATE TABLE IF NOT EXISTS relay_media (
    id TEXT PRIMARY KEY, mime TEXT NOT NULL DEFAULT 'application/octet-stream', data BYTEA, size INTEGER NOT NULL DEFAULT 0)`,
  'CREATE TABLE IF NOT EXISTS relay_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
];

/** Opens the database: Postgres when `uri` is given, else the SQLite file at `file` (':memory:' for tests). */
export async function openDb({ uri = '', file = './data/relay.db' } = {}) {
  let db;
  let fix = (s) => s;
  if (uri) {
    const pg = await import('pg').catch(() => {
      throw new Error('DB_URI needs the "pg" package: run npm install in server/relay');
    });
    const Pool = pg.default?.Pool ?? pg.Pool;
    const local = /sslmode=disable|localhost|127\.0\.0\.1/.test(uri);
    // the pg driver reads sslmode=require as full verification; we set ssl ourselves, so drop it from the URL (GOWA keeps it)
    const pgUri = uri.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '');
    const pool = new Pool({ connectionString: pgUri, max: 4, ssl: local ? undefined : { rejectUnauthorized: false } });
    const numbered = (sql) => {
      let n = 0;
      return sql.replace(/\?/g, () => `$${++n}`);
    };
    db = {
      kind: 'postgres',
      all: async (sql, p = []) => (await pool.query(numbered(sql), p)).rows,
      run: async (sql, p = []) => void (await pool.query(numbered(sql), p)),
      close: () => pool.end(),
    };
  } else {
    const { DatabaseSync } = await import('node:sqlite');
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    const lite = new DatabaseSync(file);
    lite.exec('PRAGMA journal_mode = WAL');
    db = {
      kind: 'sqlite',
      all: async (sql, p = []) => lite.prepare(sql).all(...p),
      run: async (sql, p = []) => void lite.prepare(sql).run(...p),
      close: async () => lite.close(),
    };
    fix = (s) => s.replace('BYTEA', 'BLOB'); // the same thing under SQLite's name
  }
  for (const s of SCHEMA) await db.run(fix(s));
  // columns added later: an older database gets them once (a second try only says the column is there)
  for (const col of ['edited', 'deleted']) await db.run(`ALTER TABLE relay_messages ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  return db;
}

const num = (v) => Number(v ?? 0);
const msgOut = (r) => ({
  id: r.id, chat: r.chat_id, fromMe: !!num(r.from_me), kind: r.kind, text: r.body, media: r.media_id || null,
  secs: num(r.secs), at: num(r.at), status: r.status, reply: r.reply_id || r.reply_text ? { id: r.reply_id, text: r.reply_text } : null, upd: num(r.upd),
  edited: !!num(r.edited), deleted: !!num(r.deleted), cid: r.client_id || '',
});
const chatOut = (r) => ({
  id: r.id, name: r.name, phone: r.phone, at: num(r.last_at), last: r.last_text, lastFromMe: !!num(r.last_from_me), unread: num(r.unread), upd: num(r.upd),
});

const ORDER = ['pending', 'failed', 'sent', 'delivered', 'read'];

/** Everything the relay keeps. Every change takes the next number (`upd`), so the app only asks "what changed after N". */
export async function createStore(db) {
  const row = (await db.all("SELECT v FROM relay_meta WHERE k = 'seq'"))[0];
  let seq = row ? num(row.v) : 0;
  const next = async () => {
    seq += 1;
    await db.run("INSERT INTO relay_meta (k, v) VALUES ('seq', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", [String(seq)]);
    return seq;
  };
  // one write at a time: the relay is one small process, this keeps the numbers in order
  let line = Promise.resolve();
  const serial = (f) => {
    const r = line.then(f, f);
    line = r.catch(() => {});
    return r;
  };

  const getChat = async (id) => (await db.all('SELECT * FROM relay_chats WHERE id = ?', [id]))[0];
  const getMsg = async (id) => (await db.all('SELECT * FROM relay_messages WHERE id = ?', [id]))[0];

  async function touchChat(id, { name, phone, at, text, fromMe, addUnread = 0 }) {
    const old = await getChat(id);
    const upd = await next();
    const newest = !old || at >= num(old.last_at);
    await db.run(
      `INSERT INTO relay_chats (id, name, phone, last_at, last_text, last_from_me, unread, upd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, phone = excluded.phone, last_at = excluded.last_at,
       last_text = excluded.last_text, last_from_me = excluded.last_from_me, unread = excluded.unread, upd = excluded.upd`,
      [id, name || old?.name || '', phone || old?.phone || '', newest ? at : num(old.last_at), newest ? text : old.last_text, newest ? (fromMe ? 1 : 0) : num(old.last_from_me), num(old?.unread) + addUnread, upd],
    );
  }

  // when the newest message of a chat changes, the chat's last line follows it (a deleted unread message stops counting as unread)
  async function newestLine(chatId, msgId, line, unreadLess = 0) {
    const c = await getChat(chatId);
    if (!c) return;
    const newest = (await db.all('SELECT id FROM relay_messages WHERE chat_id = ? ORDER BY at DESC, upd DESC LIMIT 1', [chatId]))[0];
    const isNewest = newest?.id === msgId;
    if (!isNewest && !unreadLess) return;
    const upd = await next();
    await db.run('UPDATE relay_chats SET last_text = ?, unread = ?, upd = ? WHERE id = ?', [isNewest ? line : c.last_text, Math.max(0, num(c.unread) - unreadLess), upd, chatId]);
  }

  const lineOf = (m) => (m.kind === 'voice' ? 'Voice message' : m.kind === 'image' ? m.text || 'Photo' : m.text);

  const setStatusNow = async (id, status) => {
    const upd = await next();
    await db.run('UPDATE relay_messages SET status = ?, upd = ? WHERE id = ?', [status, upd, id]);
  };

  const store = {
    db,
    /** Saves a message (an incoming one, or one the relay just sent). The same id twice changes nothing but a better status. */
    saveMessage: (m, chat = {}) =>
      serial(async () => {
        const old = await getMsg(m.id);
        if (old) {
          if (ORDER.indexOf(m.status || 'sent') > ORDER.indexOf(old.status)) await setStatusNow(m.id, m.status);
          return msgOut(await getMsg(m.id));
        }
        const upd = await next();
        await db.run(
          `INSERT INTO relay_messages (id, chat_id, from_me, kind, body, media_id, secs, at, status, reply_id, reply_text, client_id, upd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [m.id, m.chat, m.fromMe ? 1 : 0, m.kind || 'text', m.text || '', m.media || '', m.secs || 0, m.at, m.status || 'sent', m.reply?.id || '', m.reply?.text || '', m.clientId || '', upd],
        );
        await touchChat(m.chat, { name: chat.name, phone: chat.phone || m.chat.split('@')[0], at: m.at, text: lineOf(m), fromMe: m.fromMe, addUnread: m.fromMe ? 0 : 1 });
        return msgOut(await getMsg(m.id));
      }),
    /** A receipt: a message only goes forward (sent, delivered, read), never back. Returns true when it changed. */
    setStatus: (id, status) =>
      serial(async () => {
        const m = await getMsg(id);
        if (!m || !num(m.from_me) || ORDER.indexOf(status) <= ORDER.indexOf(m.status)) return false;
        await setStatusNow(id, status);
        return true;
      }),
    /** The text of a message was changed (by the shop or the customer). The same text again changes nothing. Returns the message, or null. */
    editMessage: (id, text) =>
      serial(async () => {
        const m = await getMsg(id);
        if (!m || num(m.deleted) || m.kind !== 'text') return null;
        if (num(m.edited) && m.body === text) return msgOut(m);
        const upd = await next();
        await db.run('UPDATE relay_messages SET body = ?, edited = 1, upd = ? WHERE id = ?', [text, upd, id]);
        await newestLine(m.chat_id, id, text);
        return msgOut(await getMsg(id));
      }),
    /** A message was deleted for everyone: the row stays, the text and the file go. Returns the message, or null. */
    deleteMessage: (id) =>
      serial(async () => {
        const m = await getMsg(id);
        if (!m) return null;
        if (num(m.deleted)) return msgOut(m);
        const upd = await next();
        await db.run("UPDATE relay_messages SET body = '', media_id = '', deleted = 1, upd = ? WHERE id = ?", [upd, id]);
        if (m.media_id) await db.run('DELETE FROM relay_media WHERE id = ?', [m.media_id]);
        await newestLine(m.chat_id, id, 'This message was deleted', !num(m.from_me) && m.status !== 'read' ? 1 : 0);
        return msgOut(await getMsg(id));
      }),
    /** Messages waiting to be read, in all chats. One number, no messages: cheap enough to ask every few seconds. */
    unread: async () => {
      const r = (await db.all('SELECT COALESCE(SUM(unread), 0) AS n FROM relay_chats'))[0];
      return { unread: num(r.n), seq };
    },
    attachMedia: (id, media, secs = 0) =>
      serial(async () => {
        const upd = await next();
        await db.run('UPDATE relay_messages SET media_id = ?, secs = ?, upd = ? WHERE id = ?', [media, secs, upd, id]);
      }),
    putMedia: (id, mime, data) =>
      db.run('INSERT INTO relay_media (id, mime, data, size) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET mime = excluded.mime, data = excluded.data, size = excluded.size', [id, mime, data, data.length]),
    media: async (id) => {
      const r = (await db.all('SELECT mime, data FROM relay_media WHERE id = ?', [id]))[0];
      return r && r.data ? { mime: r.mime, data: Buffer.from(r.data) } : null;
    },
    message: async (id) => {
      const r = await getMsg(id);
      return r ? msgOut(r) : null;
    },
    byClientId: async (cid) => {
      const r = cid ? (await db.all('SELECT * FROM relay_messages WHERE client_id = ?', [cid]))[0] : null;
      return r ? msgOut(r) : null;
    },
    /** The shop opened the chat: everything of theirs is read. Returns the ids so WhatsApp can be told. */
    markRead: (chatId) =>
      serial(async () => {
        const c = await getChat(chatId);
        if (!c) return { ids: [] };
        const ids = (await db.all("SELECT id FROM relay_messages WHERE chat_id = ? AND from_me = 0 AND status <> 'read'", [chatId])).map((r) => r.id);
        for (const id of ids) await setStatusNow(id, 'read');
        if (num(c.unread) || ids.length) {
          const upd = await next();
          await db.run('UPDATE relay_chats SET unread = 0, upd = ? WHERE id = ?', [upd, chatId]);
        }
        return { ids };
      }),
    chats: async () => (await db.all('SELECT * FROM relay_chats ORDER BY last_at DESC')).map(chatOut),
    /** Everything that changed after `after`, oldest change first, at most `limit` messages. */
    changes: async (after = 0, limit = 300) => {
      const ms = (await db.all('SELECT * FROM relay_messages WHERE upd > ? ORDER BY upd ASC LIMIT ?', [after, limit])).map(msgOut);
      const more = ms.length === limit;
      const upto = more ? ms[ms.length - 1].upd : seq;
      const cs = (await db.all('SELECT * FROM relay_chats WHERE upd > ? AND upd <= ? ORDER BY upd ASC', [after, upto])).map(chatOut);
      return { cursor: upto, more, chats: cs, messages: ms };
    },
    close: () => db.close(),
  };
  return store;
}
