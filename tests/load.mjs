// Fan-out and reconnect check. Run against any deployment:
//   BASE_URL=https://your-app CLIENTS=50 DURATION_MS=30000 npm run load
import { WebSocket } from 'ws';

const base = process.env.BASE_URL || 'http://localhost:3000';
const clients = Number(process.env.CLIENTS) || 50;
const duration = Number(process.env.DURATION_MS) || 30000;
const start = (await (await fetch(base + '/api/matches')).json())[0].seq;
const url = since => base.replace(/^http/, 'ws') + `/ws?matchId=demo&since=${since}`;

const arrivals = new Map(); // seq -> arrival times
const received = Array.from({ length: clients }, () => []);
const latencies = [];
let errors = 0;
const sockets = received.map((list, i) => {
  const ws = new WebSocket(url(start));
  ws.on('error', () => errors++);
  ws.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.type !== 'ball') return;
    const now = Date.now();
    list.push(m.seq);
    if (!arrivals.has(m.seq)) arrivals.set(m.seq, []);
    arrivals.get(m.seq).push(now);
    if (m.ts) latencies.push(now - m.ts);
  });
  return ws;
});

// Drop client 0 for a while, then resume it from the last seq it saw.
await new Promise(r => setTimeout(r, duration / 3));
sockets[0].removeAllListeners('message');
sockets[0].terminate();
const last = received[0].at(-1) ?? start;
await new Promise(r => setTimeout(r, duration / 3));
const resumed = [...received[0]];
sockets[0] = new WebSocket(url(last));
sockets[0].on('message', raw => { const m = JSON.parse(raw); if (m.type === 'ball') resumed.push(m.seq); });
await new Promise(r => setTimeout(r, duration / 3));

// Ignore balls still in flight when the test ends.
const cutoff = Date.now() - 1000;
const settled = [...arrivals].filter(([, t]) => t[0] < cutoff).map(([seq]) => seq);
const missing = settled.reduce((n, seq) => n + received.slice(1).filter(list => !list.includes(seq)).length, 0);
const ordered = list => list.every((s, i) => i === 0 || s === list[i - 1] + 1);
const sorted = latencies.sort((a, b) => a - b);
const spread = Math.max(...[...arrivals.values()].map(t => Math.max(...t) - Math.min(...t)));
const report = {
  clients, errors, balls: settled.length, missedDeliveries: missing,
  allClientsInOrder: received.slice(1).every(ordered),
  reconnectReplayInOrderNoGaps: ordered(resumed) && resumed.at(-1) >= settled.at(-1),
  spreadBetweenFirstAndLastClientMs: spread,
  // server-to-client time; only meaningful if both clocks are synchronised
  latencyMs: { p50: sorted[Math.floor(sorted.length * 0.5)], p99: sorted[Math.floor(sorted.length * 0.99)], max: sorted.at(-1) },
};
console.log(JSON.stringify(report, null, 2));
sockets.forEach(s => s.terminate());
process.exit(errors || missing || !settled.length || !report.allClientsInOrder || !report.reconnectReplayInOrderNoGaps || spread > 1000 ? 1 : 0);
