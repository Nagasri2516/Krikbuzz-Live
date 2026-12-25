# Architecture

Krikbuzz Live is a single-match cricket simulator and live match centre. The
server creates a delivery every 2.5 seconds, persists it, derives match state
from stored deliveries, and streams updates to connected browsers.

## Components

```text
Browser / PWA
  | HTTP API                         | WebSocket (/ws)
  v                                  v
Express server -----------------> Realtime hub
  |                                  |
  +--> Match engine --> Store        +--> connected clients
  |         |          (SQLite or PostgreSQL)
  |         +--> optional LLM
  +--> Authentication, chat, predictions, push
```

- `server.js` serves the static client, exposes the HTTP API, authenticates
  requests, applies rate limits, and runs the simulator timer.
- `src/rules.js` contains pure cricket calculations and scorecard construction.
- `src/match.js` coordinates deliveries, score state, predictions, commentary,
  and innings summaries.
- `src/store.js` provides the SQLite/PostgreSQL adapters.
- `src/hub.js` handles WebSocket replay and fan-out, with optional Redis
  coordination across instances.
- `src/ask.js` builds answers from scorecard data; `src/guard.js` validates
  optional model output and filters chat.
- `src/push.js` sends wicket notifications through Web Push.
- `public/` contains the browser client, PWA manifest, and service worker.

## Delivery and persistence flow

1. The simulator asks the match engine to create the next delivery.
2. Under the store's writer lock, the match engine reads the current state,
   applies the cricket rules, inserts the delivery, and derives the new score.
3. After the write completes, the engine publishes the delivery through the
   realtime hub. Optional commentary runs asynchronously so an LLM request
   does not hold up the ball feed.
4. Wicket deliveries can trigger a Web Push notification. Completed overs settle
   eligible predictions.

The database is the source of truth for deliveries. Match state and scorecards
are derived from those records. Setting `DATABASE_URL` selects PostgreSQL;
without it, the app uses local SQLite. SQLite uses WAL and an immediate write
transaction. PostgreSQL uses a connection pool and an advisory lock to
serialize match-state writes across processes.

## Reconnect and replay

The client keeps the last delivery sequence it displayed and reconnects with
`since=<sequence>`. The hub registers the socket in buffering mode before it
reads history, then loads history in pages of 500. Live deliveries received
during replay are buffered and flushed afterward; sequence checks prevent
duplicates. If a sequence gap is detected, the hub fills it from the database.
Slow sockets are terminated so clients can reconnect and replay instead of
silently losing deliveries.

When `REDIS_URL` is configured, instances use Redis pub/sub for cross-instance
fan-out and a renewable lease to elect one simulator leader. Without Redis,
the app runs as a single instance.

## API and client

The HTTP API covers authentication, match state and scorecards, historical
deliveries, predictions, leaderboard, chat, score-based Q&A, and push
subscriptions. The browser uses HTTP for queries and WebSockets for live events.
It also includes PWA/offline support, optional browser speech recognition, and
wicket notifications.

Authentication uses bcrypt password hashes and signed JWTs. Production startup
requires a `JWT_SECRET` of at least 32 characters. Authorization roles are read
from the database for each authenticated request. Rate limits use Redis when
available and otherwise use an in-process counter.

## Optional model behavior

The app accepts an OpenAI-compatible endpoint through `LLM_BASE_URL`, with
`LLM_API_KEY` and `LLM_MODEL`. Without a key, model calls are disabled:
commentary uses templates, Q&A uses its deterministic routes, and chat uses the
local moderation filter.

With a model enabled, commentary is requested only while viewers are connected.
The model may help route unusual score questions or rephrase an answer, but it
does not calculate match facts. The answer is built from stored scorecard data.
Output checks reject unsupported numbers and names, but do not catch every
possible non-numeric embellishment. The local chat filter is not a complete
moderation system.

## Scope and limitations

- The app contains one fictional demo match; it does not consume a real cricket
  data feed.
- Cricket rules are simplified; see the README's Known limits section.
- Redis-based multi-instance coordination is optional and requires a Redis
  service.
- Fan-out and reconnect replay are bounded by each process's event loop,
  sockets, memory, and database capacity. The 100,000-fan discussion in the
  README is a scaling analysis, not a verified load result.
