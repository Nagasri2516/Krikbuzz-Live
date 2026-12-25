import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { openStore } from './src/store.js';
import { createLlm } from './src/llm.js';
import { createHub } from './src/hub.js';
import { createMatch, MATCH_ID } from './src/match.js';
import { createPush, validSubscription } from './src/push.js';
import { ask } from './src/ask.js';
import { isAllowed } from './src/guard.js';

const env = process.env;
const PORT = Number(env.PORT) || 3000;
const TICK_MS = Math.min(2900, Math.max(100, Number(env.TICK_MS) || 2500)); // contract: a ball at least every 3 s
if (env.NODE_ENV === 'production' && (env.JWT_SECRET?.length || 0) < 32) throw new Error('JWT_SECRET of 32+ characters is required in production');
const secret = env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const store = await openStore({ databaseUrl: env.DATABASE_URL, dbPath: env.DB_PATH || 'krikbuzz.db' });
const llm = createLlm(env);
const app = express();
const server = http.createServer(app);
const hub = await createHub({ server, store, redisUrl: env.REDIS_URL });
const push = await createPush({ store, env });
const match = createMatch({
  store, llm,
  publish: hub.publish,
  hasViewers: () => hub.viewers() > 0 || Boolean(hub.redis()),
  onWicket: (ball, state) => void push.wicket(ball, state).catch(e => console.error('Push', e.message)),
});

// Optional: create the admin account at boot so admins can use the normal login endpoint.
if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD?.length >= 8) {
  await store.run("INSERT INTO users(email,name,hash,role) VALUES(?,?,?,'admin') ON CONFLICT(email) DO UPDATE SET role='admin', hash=excluded.hash",
    [env.ADMIN_EMAIL.toLowerCase(), 'Admin', await bcrypt.hash(env.ADMIN_PASSWORD, 10)]);
}

/** Sliding-window counter; shared through Redis when instances are scaled out. */
const windows = new Map();
async function hit(key, limit, ms) {
  const now = Date.now();
  const redis = hub.redis();
  if (redis?.isReady) {
    const name = `krikbuzz:rate:${key}`;
    const id = `${now}:${crypto.randomUUID()}`;
    const replies = await redis.multi().zRemRangeByScore(name, 0, now - ms).zAdd(name, { score: now, value: id }).zCard(name).pExpire(name, ms).exec();
    if (Number(replies[2]) <= limit) return true;
    await redis.zRem(name, id);
    return false;
  }
  const recent = (windows.get(key) || []).filter(t => now - t < ms);
  const ok = recent.length < limit;
  if (ok) recent.push(now);
  windows.set(key, recent);
  return ok;
}
setInterval(() => { for (const [k, v] of windows) if (!v.some(t => Date.now() - t < 60000)) windows.delete(k); }, 60000).unref();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  });
  next();
});
app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))));

const fail = (res, status, error) => res.status(status).json({ error });
const route = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const publicUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const session = u => ({ token: jwt.sign({ id: u.id }, secret, { expiresIn: '7d' }), user: publicUser(u) });

// The role is read from the database on every request, not trusted from the token.
const auth = route(async (req, res, next) => {
  let id;
  try { ({ id } = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), secret, { algorithms: ['HS256'] })); }
  catch { return fail(res, 401, 'Authentication required'); }
  req.user = await store.get('SELECT * FROM users WHERE id=?', [id]);
  return req.user ? next() : fail(res, 401, 'Authentication required');
});
const admin = (req, res, next) => (req.user.role === 'admin' ? next() : fail(res, 403, 'Admin only'));
const found = (req, res, next) => (req.params.id === MATCH_ID ? next() : fail(res, 404, 'Match not found'));

app.get('/api/health', (_, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', route(async (req, res) => {
  const { email, password, name, adminSetupSecret } = req.body || {};
  if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    || typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72
    || typeof name !== 'string' || !name.trim()) return fail(res, 400, 'Valid email, name and password of 8 to 72 characters required');
  const isAdmin = env.ADMIN_SETUP_SECRET && adminSetupSecret === env.ADMIN_SETUP_SECRET && email.toLowerCase() === env.ADMIN_EMAIL?.toLowerCase();
  const user = await store.get('INSERT INTO users(email,name,hash,role) VALUES(?,?,?,?) ON CONFLICT(email) DO NOTHING RETURNING *',
    [email.toLowerCase(), name.trim().slice(0, 40), await bcrypt.hash(password, 10), isAdmin ? 'admin' : 'fan']);
  if (!user) return fail(res, 409, 'Email already registered');
  res.status(201).json(session(user));
}));

app.post('/api/auth/login', route(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') return fail(res, 401, 'Invalid credentials');
  const key = `login:${req.ip}:${email.toLowerCase().slice(0, 254)}`;
  const user = await store.get('SELECT * FROM users WHERE email=?', [email.toLowerCase()]);
  if (!user || !(await bcrypt.compare(password, user.hash))) {
    return (await hit(key, 10, 60000)) ? fail(res, 401, 'Invalid credentials') : fail(res, 429, 'Too many attempts, try again in a minute');
  }
  res.json(session(user));
}));
app.get('/api/auth/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.get('/api/matches', route(async (_, res) => res.json([await match.state()])));
app.get('/api/matches/:id/scorecard', found, route(async (_, res) => res.json(await match.scorecard())));
app.get('/api/matches/:id/balls', found, route(async (req, res) => {
  const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
  res.json({ balls: await store.all('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq', [MATCH_ID, since]) });
}));

app.post('/api/matches/:id/simulate', auth, admin, found, route(async (_, res) => res.json({ ball: await match.simulate() })));

app.post('/api/matches/:id/predictions', auth, found, route(async (req, res) => {
  const { status, ...body } = await match.predict(req.user.id, req.body || {});
  res.status(status).json(status === 201 ? { ok: true, ...body } : body);
}));
app.get('/api/matches/:id/leaderboard', found, route(async (_, res) => res.json({ leaderboard: await match.leaderboard() })));

app.post('/api/matches/:id/chat', auth, found, route(async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 500) return fail(res, 400, 'Message must be 1-500 characters');
  // Count the attempt before the (slow) moderation call, so parallel requests cannot slip through.
  if (!(await hit(`chat:${req.user.id}`, 5, 10000))) return fail(res, 429, 'Maximum 5 messages per 10 seconds');
  if (!(await isAllowed(text, llm))) return fail(res, 422, 'Message blocked by moderation');
  const now = Date.now();
  const row = await store.get('INSERT INTO chat(user_id,match_id,text,created_at) VALUES(?,?,?,?) RETURNING id', [req.user.id, MATCH_ID, text, now]);
  const message = { id: row.id, name: req.user.name, text, created_at: now };
  hub.publish({ type: 'chat', message });
  res.status(201).json({ message });
}));
app.get('/api/matches/:id/chat', found, route(async (_, res) => {
  const rows = await store.all('SELECT c.id,u.name,c.text,c.created_at FROM chat c JOIN users u ON u.id=c.user_id WHERE c.match_id=? ORDER BY c.id DESC LIMIT 100', [MATCH_ID]);
  res.json({ messages: rows.reverse() });
}));

app.post('/api/matches/:id/ask', found, route(async (req, res) => {
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question || question.length > 300) return fail(res, 400, 'Question must be 1-300 characters');
  if (!(await hit(`ask:${req.ip}`, 30, 60000))) return fail(res, 429, 'Too many questions, try again in a minute');
  res.json({ answer: await ask(question, await match.askData(), llm) });
}));

app.get('/api/push/key', (_, res) => res.json({ publicKey: push.publicKey }));
app.post('/api/push/subscribe', route(async (req, res) => {
  if (!(await hit(`push:${req.ip}`, 10, 60000))) return fail(res, 429, 'Try again later');
  if (!validSubscription(req.body)) return fail(res, 400, 'Invalid push subscription');
  await push.subscribe(req.body);
  res.status(201).json({ ok: true });
}));
app.post('/api/push/unsubscribe', route(async (req, res) => { await push.unsubscribe(req.body?.endpoint); res.json({ ok: true }); }));

app.use('/api', (_, res) => fail(res, 404, 'Not found'));
app.use((err, _req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  fail(res, status, status >= 500 ? 'Something went wrong' : 'Invalid request body');
});

// The demo never stops. A tick is skipped if the previous ball is still being written.
let bowling = false;
const ticker = setInterval(async () => {
  if (bowling || !hub.isLeader()) return;
  bowling = true;
  try { await match.simulate(); } catch (e) { console.error('Simulator', e.message); } finally { bowling = false; }
}, TICK_MS);

server.listen(PORT, () => console.log(`Krikbuzz Live listening on ${PORT} (${store.kind}${env.REDIS_URL ? ', redis' : ''}, AI ${llm.enabled ? 'on' : 'off'})`));

async function shutdown() {
  clearInterval(ticker);
  await hub.close().catch(() => {});
  server.close();
  await store.close().catch(() => {});
  process.exit(0);
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
