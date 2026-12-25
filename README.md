# Krikbuzz Live | Submission package

Full-stack mobile-first real-time cricket match centre. Fictional always-live match `demo`, with two-innings 20-over cycles and sequenced deliveries every 2.5 seconds, scoreboard, WebSocket replay, fan accounts, server-enforced roles, predictions, leaderboard, moderated chat, AI-assisted commentary and grounded Q&A.

## Quick start

Requires **Node.js 24+** (uses built-in `node:sqlite`).

```bash
npm ci
cp .env.example .env
# Edit .env: use random values for JWT_SECRET and ADMIN_SETUP_SECRET
npm start
```

Open http://localhost:3000. For a Docker deployment: `docker compose up --build -d` (requires Docker Compose and a configured `.env`). Keep the `/data` volume persistent. Configure HTTPS/WSS at your reverse proxy for a public link.

## Configuration

| Variable | Needed | Description |
|---|---|---|
| `JWT_SECRET` | Production | Long, random JWT signing key, never commit |
| `ADMIN_EMAIL` | Admin | Email eligible for initial admin registration |
| `ADMIN_SETUP_SECRET` | Admin | Separate secret provided in `adminSetupSecret` field during admin signup |
| `OPENROUTER_API_KEY` | AI | Optional OpenRouter key for commentary, Q&A paraphrasing and chat moderation |
| `LLM_MODEL` | AI | OpenRouter model ID, default `openai/gpt-4o-mini` |
| `REDIS_URL` | Multi-process | Optional Redis pub/sub URL, for example `redis://redis:6379` |
| `DB_PATH` | Persistence | Writable SQLite file path; use persistent volume in production |
| `PORT` | Hosting | HTTP server port, default 3000 |

No secrets are included in the ZIP. Do not paste real secrets into public GitHub repos. Without an LLM key, ball commentary and grounded Q&A use deterministic fallbacks, while chat uses a limited local word filter. With a key, chat moderation fails closed if AI is unavailable.

## API contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{email,password,name}` → `{token,user}` (admin setup additionally requires `adminSetupSecret`)
- `POST /api/auth/login` `{email,password}` → `{token,user}`
- `GET /api/matches`
- `GET /api/matches/demo/scorecard` (batting and bowling aggregates)
- `GET /api/matches/demo/balls?since=<seq>` → `{balls:[...]}`
- `WS /ws?matchId=demo&since=<seq>` → ordered `{type:"ball",seq,ball}` events
- `POST /api/matches/demo/predictions` `{innings:1,over,bucket:"0-5"|"6-10"|"11+"}` (Bearer)
- `GET /api/matches/demo/leaderboard`
- `POST /api/matches/demo/chat` `{text}` (Bearer), moderation rejects with 422, rate limit with 429
- `GET /api/matches/demo/chat`
- `POST /api/matches/demo/ask` `{question}` → `{answer}`
- `POST /api/matches/demo/simulate` (admin Bearer only)

## Walkthrough answers

**Reconnect:** The browser retains the highest processed sequence number and connects using `since`. The server reads all deliveries with greater sequence from persistent storage in ascending order and sends them before registering the socket for new events. Client-side sequence deduplication prevents double rendering. On a single Node event loop, synchronous replay and registration do not interleave with the timer.

**AI grounding:** The authoritative score is computed from stored deliveries. Q&A first creates an answer from this database state, refuses unsupported questions and optionally asks an LLM to paraphrase it. The paraphrase is rejected if its numeric tokens differ. Ball commentary is queued asynchronously after the delivery is stored and broadcast; a deterministic line is available immediately. The LLM is instructed to use only the ball's fields, and numeric tokens are checked before updating the stored commentary.

**100,000 fans:** A single Node WebSocket process, synchronous SQLite aggregation and unbounded historical replay would become bottlenecks. Redis pub/sub can distribute live events across processes, but a true multi-host deployment needs a shared transactional database (PostgreSQL), a single elected simulation writer, bounded paginated replay, rate limiting in Redis, and measured backpressure and load tests. This package is not proven at 100,000 connections.

## Testing

```bash
npm test
npm start
# in another terminal:
CLIENTS=50 DURATION_MS=15000 node tests/load.mjs
```

`tests/contract.test.js` covers auth, roles, health, simulation, ball replay, moderation, Q&A and WS replay. `tests/load.mjs` checks fan-out delivery completeness for 50 sockets. It is **not** a validated end-to-end sub-second latency benchmark because it does not record server-side emission timestamps. Run it against your deployed URL with `BASE_URL=https://your-domain`.

## Known limitations (important for honest evaluation)

- SQLite is suitable for a **single writer on one host**. Redis broadcasts across instances but does not provide shared database replication; don't run two independent SQLite files and expect correct replay. PostgreSQL migration is required for robust multi-host scaling.
- The demo now rotates two 20-over innings, tracks batters, bowlers and a target, then starts a new match cycle. It is still a simplified simulation: strike rotation, dismissal types, extras and detailed bowling figures are not fully cricket-accurate. Top-scorer answers use the stored simplified batting totals.
- Local chat moderation is limited without an AI key; an installable PWA with cached last-viewed score, browser wicket notifications and browser-dependent voice questions are included. These browser features require supported APIs and usually HTTPS; they are not native mobile push or guaranteed offline live updates. Three innings highlights are generated from stored facts and optionally paraphrased by AI.
- The Redis simulator lease is a demonstration and not a fully fenced distributed lock. For production, use an atomic fenced lock and shared durable state.
- AI output validation checks numeric consistency but cannot guarantee every non-numeric assertion. Human review and stronger structured generation are advised.
- Public hosting is **not performed by this ZIP**. Configure a persistent host, domain, HTTPS, monitoring, secrets, and deployment yourself.

## Local verification result

On the local test server, the 50-client script connected 50/50 clients with zero socket errors; each of four observed deliveries reached all 50 clients during a 12-second measurement. This verifies delivery completeness **in that local run only**, not public hosting or a sub-second delivery SLA. The contract integration test also passed locally.

## Extra features

- Two-innings demo with 20-over limits, 10-wicket end, target chase, and new match cycles.
- `/api/matches/demo/scorecard` exposes simplified batting/bowling aggregates.
- AI or deterministic innings summary with three highlights.
- Installable service-worker PWA, cached last-viewed API score for offline viewing, opt-in browser wicket alerts, and speech-to-text Ask where supported.
- GitHub Actions CI in `.github/workflows/test.yml`.

### Security and deployment reminders

Never publish `.env`, database files or credentials. Use HTTPS and a persistent volume. Real public hosting, hosted LLM verification, and cross-host PostgreSQL scaling require infrastructure access and are not performed by this source-code package.
