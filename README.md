# Krikbuzz Live

A mobile-first real-time cricket match centre with a fictional, never-ending demo match (`demo`): a ball every 2.5 s, two 20-over innings, then a new match.

## Run it

Needs Node.js 22.13+ (24 recommended).

```bash
npm ci
npm start                # http://localhost:3000
npm test                 # unit + contract tests
BASE_URL=http://localhost:3000 CLIENTS=50 npm run load
```

Create `.env` from the placeholder file before starting the server:

```powershell
Copy-Item .env.example .env
```

On macOS or Linux, use `cp .env.example .env`. Set local values in `.env`, not
in `.env.example`. Never commit real credentials or database URLs.

### Test accounts

There are no shared public test credentials. For a local admin account, set
`ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` before startup; the server creates
or updates that admin at boot. Otherwise, create a fan account through the
signup form or `POST /api/auth/signup`. Automated contract tests create
temporary accounts and databases; they are not reusable login credentials.

Two instances behind PostgreSQL and Redis: `docker compose up --build` (ports 3000 and 3001).

## Deploy (Render example)

1. Push this folder to GitHub.
2. Create a PostgreSQL database (any provider) and copy its connection string.
3. In Render choose New, Blueprint, and select the repo (`render.yaml`). Fill in `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `LLM_API_KEY`, `LLM_MODEL`.
4. Run the load test against the public URL.

Free hosting tiers usually sleep when idle and lose local files. Use an instance that stays awake while being judged, and PostgreSQL rather than SQLite.

**AI quota:** a ball every 2.5 s is up to 34,560 commentary calls a day. Model commentary is only requested while someone is watching, but free model tiers with small daily caps will run out quickly. Use a paid model with a spending limit. When the model is unavailable the app keeps working: template commentary, the local chat filter, and data-only answers.

## Configuration

See `.env.example`. `LLM_BASE_URL` accepts any OpenAI-compatible endpoint (OpenRouter, Groq, Gemini). `OPENROUTER_API_KEY` still works as an alias for `LLM_API_KEY`.

## API

| Method and path | Notes |
|---|---|
| `GET /api/health` | `{"status":"ok"}` |
| `POST /api/auth/signup`, `/login` | `{token,user}`; `GET /api/auth/me` |
| `GET /api/matches` | score, target and the open prediction window |
| `GET /api/matches/demo/scorecard` | batting, bowling, extras, summaries |
| `GET /api/matches/demo/balls?since=n` | every ball after `n` |
| `WS /ws?matchId=demo&since=n` | `{type:"ball",seq,ball}`; live balls also carry `match` and `ts` |
| `POST /api/matches/demo/predictions` | `{innings,over,bucket}`; `over` is 0-based, as in ball records |
| `GET /api/matches/demo/leaderboard` | |
| `GET`/`POST /api/matches/demo/chat` | 422 blocked, 429 rate limited |
| `POST /api/matches/demo/ask` | `{question}` gives `{answer}` |
| `POST /api/matches/demo/simulate` | admin only |
| `GET /api/push/key`, `POST /api/push/subscribe` | wicket Web Push |

## Layout

```
server.js       HTTP routes, auth, rate limits, simulator timer
src/rules.js    pure cricket rules and scorecard (unit tested)
src/match.js    ball pipeline, predictions, commentary, summaries
src/hub.js      WebSocket replay and fan-out, Redis, simulator leader
src/ask.js      grounded Q&A
src/guard.js    AI output checks and chat moderation
src/store.js    SQLite / PostgreSQL
public/         web client and PWA
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for request, persistence, replay, and
deployment-component details.

## Walkthrough answers

**How does a reconnecting fan get missed balls?** The client remembers the last `seq` it drew and reconnects with `since=seq`. The server adds the socket to the fan-out set first, in buffering mode, then reads history from the database in pages of 500, then flushes the buffer, skipping anything already sent. A ball bowled during the replay is therefore neither lost nor duplicated. The client also reconnects if it ever sees a jump in `seq`, and a slow socket is closed, not silently skipped. Between instances, a lost Redis message shows up as a gap and is filled from the database.

**How do you stop the AI inventing stats?** The model never computes anything. A rule-based router turns the question into one of a fixed set of intents; the answer sentence is built from the scorecard, which is derived from stored balls. Unknown words (another player, another year, "weather") mean refusal. The model may only map unusual phrasing to an intent, or rephrase a finished answer, and a rephrasing is discarded unless its numbers and names match exactly. Commentary and summaries are rejected if they add a number, a player or a number word. These checks cannot catch every non-numeric embellishment (for example "a huge shot" for a single), which is the remaining risk.

**What breaks first at 100,000 fans?** In order:
1. Fan-out on one Node event loop, plus sockets and memory per process. Add instances behind a load balancer (Redis pub/sub is built in).
2. Reconnect storms: everyone replaying at once hits the database. Clients already back off with jitter; next, serve recent balls from a memory or Redis ring buffer.
3. HTTP reads: each client reloads the scorecard after balls. Cache it per `seq`, or push it over the socket.
4. Simulator writes: each ball recomputes the innings from at most a few hundred rows, which is cheap, but all writes go through one lock and one database.
5. Web Push: the current loop sends to at most 5,000 subscribers. Move it to a job queue.

Nothing here has been tested at that size.

## Evaluation checklist

| Area | Where | Verified locally |
|---|---|---|
| Auth and roles | `server.js`, role read from the database per request | contract test |
| Feed and scorecard | `src/rules.js`, `src/match.js` | unit and contract tests |
| Realtime | `src/hub.js` | 50 clients, two instances, reconnect replay |
| Predictions | `src/match.js` (`predict`, `settle`) | lock, duplicate, scoring tests |
| Chat | `server.js`, `src/guard.js` | rate limit under parallel requests, moderation |
| AI | `src/ask.js`, `src/guard.js` | tests with a stand-in model; **not with a real provider** |
| Scale-out, summaries | `src/hub.js`, `src/match.js` | Redis failover locally |
| Bonus | Web Push, offline PWA, voice | offline scorecard in headless Chromium; **push delivery and voice need a real device** |

### Current deployment status (2026-12-25)

| Area | Observed status |
|---|---|
| Auth, roles, feed, scorecard, predictions | Automated unit/contract tests and GitHub Actions passed on the latest verified run. |
| Database | Render startup log reported PostgreSQL. |
| 50-client live test | Two runs had 0 errors, 0 missed deliveries, ordered deliveries, and gap-free reconnect replay. Client spread was 2,371 ms and 1,438 ms, both above the 1,000 ms requirement; the load command therefore failed its spread threshold. |
| Fan chat | Automated moderation/rate-limit tests pass. With no `LLM_API_KEY`, live chat uses only the local moderation filter. |
| AI | Tests use a stand-in model, not a real provider. In the zero-cost deployment, model calls are disabled: commentary uses templates and Q&A uses its deterministic routes. |
| Phone features | Push delivery and voice recognition have not been verified on a real device. |
| Docker | The GitHub Actions workflow runs tests but does not build the Docker image. |

### AI usage and attribution log

This log records the repository's commit attribution; it is not a claim that
the current submitter personally authored every change.

| Tool attribution | Recorded work |
|---|---|
| Claude | Initial project import and implementation commits covering dependencies, cricket rules and storage, grounded Q&A and moderation, realtime replay and predictions, scorecard/PWA/push, tests/CI, and deployment documentation. See commits `f68e664`, `82f1bfa`, `ff431fa`, `4e312ac`, `38dd267`, `c216ec5`, `6668376`, and `f4704c4`. |
| Copilot | Co-authored the test teardown fix and architecture documentation; assisted with the documentation updates recorded in the later commit history. |

For the walkthrough, explain where AI was used, what you personally specified,
reviewed, tested, and understand, and the limitations you found. Do not present
AI-authored code as hand-written work.

## Known limits

- One demo match. Simplified rules: no free hit, DLS or super over; strike does not change on a catch beyond the incoming batter taking the dismissed batter's end.
- Model commentary covers balls bowled while viewers are connected; other balls keep the template line.
- The local moderation list cannot catch everything; the model is the second layer.
- The Render Free deployment uses Neon PostgreSQL, and GitHub Actions passed as
  of 2026-12-25. Real-provider AI and a Docker image build have not been tested.
- The live 50-client runs did not meet the 1-second client-spread threshold.
  Push delivery and voice recognition still need real-device testing.
