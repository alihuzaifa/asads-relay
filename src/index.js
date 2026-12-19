// Starts the relay from environment variables (names only in README.md).
import { createRelay } from './relay.js';
import { createStore, openDb } from './store.js';
import { gowaClient } from './gowa.js';

const env = process.env;
for (const k of ['RELAY_TOKEN', 'GOWA_URL', 'GOWA_USER', 'GOWA_PASS', 'GOWA_WEBHOOK_SECRET']) {
  if (!env[k]) {
    console.error(`${k} is not set`);
    process.exit(1);
  }
}
const db = await openDb({ uri: env.DB_URI || '', file: env.DB_FILE || './data/relay.db' });
const store = await createStore(db);
const relay = createRelay({
  store,
  gowa: gowaClient({ url: env.GOWA_URL, user: env.GOWA_USER, pass: env.GOWA_PASS, device: env.GOWA_DEVICE || 'asads-eats' }),
  token: env.RELAY_TOKEN,
  webhookSecret: env.GOWA_WEBHOOK_SECRET,
  linkPhone: env.LINK_PHONE || '',
  log: (...a) => console.log(new Date().toISOString(), ...a),
});
const port = await relay.listen(Number(env.PORT || 8080), env.HOST || '0.0.0.0');
console.log(`relay on :${port} (${db.kind})`);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => relay.close().then(() => process.exit(0)));
