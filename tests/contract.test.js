// Boots the real server and exercises the published contract.
// Runs on SQLite by default; set TEST_DATABASE_URL (an empty database) to run it on PostgreSQL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-'));
const port = 39000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const stamp = Date.now();
let child, fan, admin;

async function call(url, body, token) {
  const r = await fetch(base + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
const simulate = () => call('/api/matches/demo/simulate', {}, admin);
const state = async () => (await call('/api/matches')).data[0];
const collect = (since, until) => new Promise((resolve, reject) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${since}`);
  const seen = [];
  const timer = setTimeout(() => reject(Error('WS timeout')), 5000);
  socket.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.type !== 'ball') return;
    seen.push(m.seq);
    if (m.seq >= until) { clearTimeout(timer); socket.close(); resolve(seen); }
  });
  socket.on('error', reject);
});

before(async () => {
  child = spawn(process.execPath, ['server.js'], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 'test.db'), DATABASE_URL: process.env.TEST_DATABASE_URL || '', REDIS_URL: '', JWT_SECRET: 'test-secret-for-integration-tests-only', OPENROUTER_API_KEY: '', LLM_API_KEY: '', NODE_ENV: 'test', TICK_MS: '2900', ADMIN_EMAIL: `admin${stamp}@example.com`, ADMIN_PASSWORD: 'admin-password-123', ADMIN_SETUP_SECRET: '' },
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await call('/api/health')).status === 200) return; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error('Server failed to start');
});
after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
  rmSync(dir, { recursive: true, force: true });
});

test('health, auth and roles', async () => {
  assert.deepEqual((await call('/api/health')).data, { status: 'ok' });
  const account = { email: `fan${stamp}@example.com`, password: 'verysecurepass', name: 'Fan' };
  const signup = await call('/api/auth/signup', { ...account, role: 'admin' });
  assert.equal(signup.status, 201);
  assert.equal(signup.data.user.role, 'fan', 'a client cannot choose its role');
  assert.equal((await call('/api/auth/signup', account)).status, 409);
  assert.equal((await call('/api/auth/login', { ...account, password: 'wrong-password' })).status, 401);
  fan = (await call('/api/auth/login', account)).data.token;
  admin = (await call('/api/auth/login', { email: `admin${stamp}@example.com`, password: 'admin-password-123' })).data.token;
  assert.equal((await call('/api/matches/demo/simulate', {})).status, 401);
  assert.equal((await call('/api/matches/demo/simulate', {}, fan)).status, 403);
  assert.equal((await simulate()).status, 200);
  assert.equal((await call('/api/auth/login', '{broken')).status, 400);
});

test('balls are sequenced and replayable over HTTP and WebSocket', async () => {
  for (let i = 0; i < 15; i++) await simulate();
  const { balls } = (await call('/api/matches/demo/balls?since=0')).data;
  balls.forEach((b, i) => assert.equal(b.seq, i + 1));
  assert.ok((await call('/api/matches/demo/balls?since=5')).data.balls.every(b => b.seq > 5));
  const live = collect(3, balls.length + 3);
  for (let i = 0; i < 3; i++) await simulate();
  const seen = await live;
  seen.forEach((s, i) => assert.equal(s, i + 4, 'no gap, duplicate or reorder'));
});

test('scorecard matches the stored balls', async () => {
  const card = (await call('/api/matches/demo/scorecard')).data;
  const balls = (await call('/api/matches/demo/balls?since=0')).data.balls.filter(b => b.innings === card.match.innings && b.cycle === card.match.cycle && b.seq <= card.match.seq);
  assert.equal(card.match.runs, balls.reduce((n, b) => n + b.runs + b.extras, 0));
  assert.equal(card.match.legalBalls, balls.filter(b => b.legal).length);
});

test('predictions lock, reject duplicates and are scored', async () => {
  const { prediction: open } = await state();
  const pick = { innings: open.innings, over: open.over, bucket: '6-10' };
  assert.equal((await call('/api/matches/demo/predictions', pick)).status, 401);
  assert.equal((await call('/api/matches/demo/predictions', pick, fan)).status, 201);
  assert.equal((await call('/api/matches/demo/predictions', pick, fan)).status, 409);
  assert.equal((await call('/api/matches/demo/predictions', { ...pick, over: open.over + 3 }, fan)).status, 422);
  assert.equal((await call('/api/matches/demo/predictions', { ...pick, bucket: '99' }, fan)).status, 422);
  let done = false;
  for (let i = 0; i < 60 && !done; i++) {
    const { data } = await simulate();
    done = data.ball.over > open.over;
  }
  const balls = (await call('/api/matches/demo/balls?since=0')).data.balls.filter(b => b.innings === open.innings && b.over === open.over);
  const runs = balls.reduce((n, b) => n + b.runs + b.extras, 0);
  const expected = runs >= 6 && runs <= 10 ? 10 : 3;
  const { leaderboard } = (await call('/api/matches/demo/leaderboard')).data;
  assert.equal(leaderboard.find(u => u.name === 'Fan').points, expected);
});

test('chat: moderation, rate limit under parallel requests', async () => {
  const user = (await call('/api/auth/signup', { email: `chat${stamp}@example.com`, password: 'verysecurepass', name: 'Chatter' })).data.token;
  assert.equal((await call('/api/matches/demo/chat', { text: 'you idiot' }, user)).status, 422);
  const results = await Promise.all(Array.from({ length: 10 }, () => call('/api/matches/demo/chat', { text: 'Go Royals!' }, user)));
  assert.equal(results.filter(r => r.status === 201).length, 4); // the blocked attempt used one of 5
  assert.equal(results.filter(r => r.status === 429).length, 6);
});

test('ask answers and refuses', async () => {
  assert.match((await call('/api/matches/demo/ask', { question: 'who is the top scorer?' })).data.answer, /top scorer|No batter/);
  assert.match((await call('/api/matches/demo/ask', { question: 'who will win?' })).data.answer, /cannot answer/);
  assert.equal((await call('/api/matches/demo/ask', {})).status, 400);
  assert.equal((await call('/api/matches/other/ask', { question: 'score' })).status, 404);
});
