// WebSocket fan-out with ordered replay, optional Redis pub/sub between instances.
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';
import { MATCH_ID } from './match.js';

const CHANNEL = 'krikbuzz:demo';
const PAGE = 500;
const MAX_BUFFER = 4 * 1024 * 1024;

export async function createHub({ server, store, redisUrl }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const clients = new Set();
  const instance = crypto.randomUUID();
  let pub = null, sub = null, lease = null, leader = !redisUrl;

  const ballsAfter = (seq, limit) => store.all('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq LIMIT ?', [MATCH_ID, seq, limit]);
  const latestSeq = async () => (await store.get('SELECT COALESCE(MAX(seq),0) AS seq FROM balls WHERE match_id=?', [MATCH_ID])).seq;
  const frame = ball => JSON.stringify({ type: 'ball', seq: ball.seq, ball });
  let nodeSeq = await latestSeq(); // highest ball this instance has fanned out

  // A client that cannot keep up is disconnected, never silently skipped: it resumes from `since`.
  function send(client, text) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (client.ws.bufferedAmount > MAX_BUFFER) return client.ws.terminate();
    client.ws.send(text);
  }
  function deliver(client, msg, text) {
    if (msg.type === 'ball') {
      if (msg.seq <= client.seq) return;
      client.seq = msg.seq;
    }
    send(client, text);
  }
  function fanOut(msg, text = JSON.stringify(msg)) {
    for (const client of clients) {
      if (client.replaying) client.pending.push([msg, text]);
      else deliver(client, msg, text);
    }
  }

  // Every message goes through one chain so balls leave this instance strictly in order.
  let chain = Promise.resolve();
  function receive(msg) {
    chain = chain.then(async () => {
      if (msg.type === 'ball') {
        if (msg.seq <= nodeSeq) return;
        if (msg.seq > nodeSeq + 1) { // a pub/sub message was lost: fill the gap from the database
          for (const ball of await ballsAfter(nodeSeq, PAGE)) {
            if (ball.seq < msg.seq) fanOut({ type: 'ball', seq: ball.seq }, frame(ball));
          }
        }
        nodeSeq = msg.seq;
      }
      fanOut(msg);
    }).catch(e => console.error('Fan-out', e.message));
  }

  function publish(msg) {
    receive(msg);
    if (pub?.isReady) pub.publish(CHANNEL, JSON.stringify({ instance, msg })).catch(e => console.error('Redis publish', e.message));
  }

  async function connect(ws, since) {
    // Register first, so balls bowled while we read history are buffered, not lost.
    const client = { ws, seq: since, replaying: true, pending: [], alive: true };
    clients.add(client);
    ws.on('pong', () => { client.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => clients.delete(client));
    try {
      const latest = await latestSeq();
      if (since > latest) client.seq = latest; // client is ahead of us (database was reset)
      while (ws.readyState === WebSocket.OPEN) {
        const page = await ballsAfter(client.seq, PAGE);
        for (const ball of page) {
          client.seq = ball.seq;
          if (ws.bufferedAmount > MAX_BUFFER / 2) await new Promise(done => ws.send(frame(ball), done));
          else send(client, frame(ball));
        }
        if (page.length < PAGE) break;
      }
      for (const [msg, text] of client.pending) deliver(client, msg, text);
      client.pending = [];
      client.replaying = false;
    } catch (e) {
      console.error('Replay', e.message);
      ws.terminate();
    }
  }

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return socket.destroy(); }
    if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== MATCH_ID) return socket.destroy();
    const since = Math.max(0, Number.parseInt(url.searchParams.get('since'), 10) || 0);
    wss.handleUpgrade(req, socket, head, ws => void connect(ws, since));
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) { client.ws.terminate(); continue; }
      client.alive = false;
      if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
    }
  }, 30000);

  if (redisUrl) {
    const { createClient } = await import('redis');
    pub = createClient({ url: redisUrl });
    sub = pub.duplicate();
    pub.on('error', e => console.error('Redis publisher', e.message));
    sub.on('error', e => console.error('Redis subscriber', e.message));
    await Promise.all([pub.connect(), sub.connect()]);
    await sub.subscribe(CHANNEL, raw => {
      try {
        const { instance: from, msg } = JSON.parse(raw);
        if (from !== instance) receive(msg);
      } catch { /* ignore malformed messages */ }
    });
    // Only one instance runs the simulator; another takes over if it dies.
    const campaign = async () => {
      try {
        const won = await pub.set('krikbuzz:simulator', instance, { NX: true, PX: 6000 });
        leader = won === 'OK' || (await pub.get('krikbuzz:simulator')) === instance;
        if (leader && won !== 'OK') await pub.pExpire('krikbuzz:simulator', 6000);
      } catch { leader = false; }
    };
    await campaign();
    lease = setInterval(campaign, 2000);
  }

  return {
    publish,
    isLeader: () => leader,
    viewers: () => clients.size,
    redis: () => pub,
    async close() {
      clearInterval(heartbeat);
      clearInterval(lease);
      for (const c of clients) c.ws.terminate();
      if (pub) { if (leader) await pub.del('krikbuzz:simulator').catch(() => {}); await Promise.all([pub.quit(), sub.quit()]).catch(() => {}); }
    },
  };
}
