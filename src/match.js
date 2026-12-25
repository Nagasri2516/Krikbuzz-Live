// Match engine for the always-live demo: simulation, scoring, predictions, commentary, summaries.
import { BUCKETS, MAX_OVERS, battingTeam, inningsCard, inningsOver, nextDelivery, scorePrediction, templateCommentary } from './rules.js';
import { isGrounded } from './guard.js';

export const MATCH_ID = 'demo';

export function createMatch({ store, llm, publish, onWicket = () => {}, hasViewers = () => true }) {
  const inningsBalls = (db, cycle, innings) =>
    db.all('SELECT * FROM balls WHERE match_id=? AND cycle=? AND innings=? ORDER BY seq', [MATCH_ID, cycle, innings]);

  /** Where the match stands right now, derived entirely from stored balls. */
  async function position(db = store) {
    const last = await db.get('SELECT seq,cycle,innings FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', [MATCH_ID]);
    let cycle = last?.cycle ?? 1, innings = last?.innings ?? 1;
    let first = inningsCard(await inningsBalls(db, cycle, 1), 1);
    let card = innings === 1 ? first : inningsCard(await inningsBalls(db, cycle, 2), 2);
    let target = innings === 2 ? first.runs + 1 : null;
    if (last && inningsOver(card, target)) {
      if (innings === 1) { innings = 2; target = first.runs + 1; }
      else { cycle += 1; innings = 1; target = null; first = null; }
      card = inningsCard([], innings);
      if (innings === 1) first = card;
    }
    return { seq: last?.seq ?? 0, cycle, innings, card, first, target };
  }

  /** The one over that can still be predicted: the next over with no ball bowled in it. */
  function openWindow({ cycle, innings, card }) {
    const current = Math.floor(card.legal / 6);
    const over = card.overByOver.some(o => o.over === current) ? current + 1 : current;
    if (over < MAX_OVERS) return { cycle, innings, over };
    return innings === 1 ? { cycle, innings: 2, over: 0 } : { cycle: cycle + 1, innings: 1, over: 0 };
  }

  function summaryOf(p) {
    const { card, target } = p;
    const need = target == null ? null : Math.max(0, target - card.runs);
    return {
      id: MATCH_ID, name: 'Krikbuzz Demo: Royals vs Titans', status: 'live', batting: card.team,
      cycle: p.cycle, innings: p.innings, runs: card.runs, wickets: card.wickets, overs: card.overs,
      legalBalls: card.legal, runRate: card.runRate, seq: p.seq, target, need,
      firstInnings: p.innings === 2 ? { team: battingTeam(1), runs: p.first.runs, wickets: p.first.wickets, overs: p.first.overs } : null,
      striker: card.striker, nonStriker: card.nonStriker,
      thisOver: card.overByOver.find(o => o.over === Math.floor(card.legal / 6))?.runs ?? 0,
      nextOver: Math.floor(card.legal / 6), prediction: openWindow(p),
    };
  }
  const state = async () => summaryOf(await position());

  async function scorecard() {
    const p = await position();
    const cards = p.innings === 2 ? [p.first, p.card] : [p.card];
    return { match: summaryOf(p), batters: p.card.batters, bowlers: p.card.bowlers, extras: p.card.extras, innings: cards, summaries: await summaries() };
  }
  const summaries = () => store.all('SELECT cycle,innings,summary FROM innings_summary ORDER BY cycle DESC, innings DESC LIMIT 2');

  async function askData() {
    const p = await position();
    return {
      cards: p.innings === 2 ? [p.first, p.card] : [p.card],
      target: p.target,
      balls: (await store.all('SELECT * FROM balls WHERE match_id=? AND cycle=? ORDER BY seq DESC LIMIT 1', [MATCH_ID, p.cycle])),
      summaries: await summaries(),
    };
  }

  async function settle(db, { cycle, innings, over }, runs) {
    const open = await db.all('SELECT id,bucket FROM predictions WHERE match_id=? AND cycle=? AND innings=? AND over=? AND points IS NULL', [MATCH_ID, cycle, innings, over]);
    for (const p of open) await db.run('UPDATE predictions SET points=? WHERE id=?', [scorePrediction(p.bucket, runs), p.id]);
    return open.length;
  }

  /** Bowls one delivery. All reads and writes happen under the store lock. */
  async function simulate() {
    const result = await store.locked(async db => {
      const p = await position(db);
      const next = nextDelivery(p.card);
      const ball = { match_id: MATCH_ID, seq: p.seq + 1, cycle: p.cycle, ...next, commentary: templateCommentary(next) };
      const keys = Object.keys(ball);
      await db.run(`INSERT INTO balls(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, Object.values(ball));

      const card = inningsCard(await inningsBalls(db, p.cycle, p.innings), p.innings);
      const ended = inningsOver(card, p.target);
      const over = card.overByOver.find(o => o.over === ball.over);
      let settled = 0;
      if (over.legal === 6 || ended) settled = await settle(db, ball, over.runs);
      if (ended) {
        // Overs that were never bowled are void (0 points).
        await db.run('UPDATE predictions SET points=0 WHERE match_id=? AND cycle=? AND innings=? AND points IS NULL', [MATCH_ID, p.cycle, p.innings]);
      }
      const after = await position(db);
      return { ball, settled, ended, card, match: summaryOf(after) };
    });

    const { ball, match, settled, ended, card } = result;
    publish({ type: 'ball', seq: ball.seq, ball, match, ts: Date.now() }); // broadcast first
    void comment(ball); // AI runs afterwards and never delays the feed
    if (ball.wicket) onWicket(ball, match);
    if (settled) publish({ type: 'leaderboard', leaderboard: await leaderboard() });
    if (ended) void summarise(ball.cycle, card).catch(e => console.error('Summary', e.message));
    return ball;
  }

  // Commentary: template line is stored with the ball; the model upgrades it in the background.
  const waiting = [];
  let workers = 0;
  function comment(ball) {
    if (!llm.enabled || !hasViewers()) return;
    waiting.push(ball);
    if (waiting.length > 10) waiting.shift(); // stay live rather than fall behind a slow model
    if (workers < 3) void work();
  }
  async function work() {
    workers += 1;
    try {
      while (waiting.length) {
        const b = waiting.shift();
        const facts = `${templateCommentary(b)} Bowler: ${b.bowler}. Batter: ${b.batter}. Over ${b.over}.${b.delivery}. Runs off the bat: ${b.runs}. Extras: ${b.extras}.`;
        const line = await llm('Write one short, lively cricket commentary sentence using ONLY these facts. No other players, numbers, scores or claims. No markdown.', facts, 60);
        if (!isGrounded(line, facts, { maxLength: 220 })) continue;
        await store.run('UPDATE balls SET commentary=? WHERE match_id=? AND seq=?', [line, MATCH_ID, b.seq]);
        publish({ type: 'commentary', seq: b.seq, commentary: line });
      }
    } catch (e) {
      console.error('Commentary', e.message);
    } finally { workers -= 1; }
  }

  async function summarise(cycle, card) {
    const bat = [...card.batters].sort((a, b) => b.runs - a.runs)[0];
    const bowl = [...card.bowlers].sort((a, b) => b.wickets - a.wickets || a.conceded - b.conceded)[0];
    const facts = [
      `${card.team} finished on ${card.runs}/${card.wickets} in ${card.overs} overs.`,
      `${bat.batter} top-scored with ${bat.runs} from ${bat.balls} balls.`,
      `${bowl.bowler} was the pick of the bowlers with ${bowl.wickets}/${bowl.conceded}.`,
    ].join('\n');
    const written = await llm('Rewrite these as exactly three lively highlight lines, one per line. Keep every number and name. Add nothing.', facts, 140);
    const summary = isGrounded(written, facts, { keepAll: true, maxLength: 500 }) && written.split('\n').filter(l => l.trim()).length === 3 ? written : facts;
    await store.run('INSERT INTO innings_summary(cycle,innings,summary) VALUES(?,?,?) ON CONFLICT(cycle,innings) DO UPDATE SET summary=excluded.summary', [cycle, card.innings, summary]);
    publish({ type: 'innings_summary', cycle, innings: card.innings, summary });
  }

  /** Stores a prediction; the lock guarantees no ball can start the over in between. */
  async function predict(userId, { innings, over, bucket }) {
    if (!BUCKETS.includes(bucket) || !Number.isInteger(over) || !Number.isInteger(innings)) return { status: 422, error: 'Send innings, over and a bucket of 0-5, 6-10 or 11+' };
    return store.locked(async db => {
      const open = openWindow(await position(db));
      const existing = await db.get('SELECT id FROM predictions WHERE user_id=? AND match_id=? AND cycle=? AND innings=? AND over=?', [userId, MATCH_ID, open.cycle, innings, over]);
      if (existing) return { status: 409, error: 'You have already predicted this over' };
      if (innings !== open.innings || over !== open.over) return { status: 422, error: `Predictions are locked for that over. Open now: innings ${open.innings}, over ${open.over}` };
      await db.run('INSERT INTO predictions(user_id,match_id,cycle,innings,over,bucket) VALUES(?,?,?,?,?,?)', [userId, MATCH_ID, open.cycle, innings, over, bucket]);
      return { status: 201, prediction: { innings, over, bucket } };
    });
  }

  function leaderboard() {
    return store.all('SELECT u.id,u.name,COALESCE(SUM(p.points),0) AS points FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id=? GROUP BY u.id,u.name ORDER BY points DESC, u.id ASC LIMIT 100', [MATCH_ID])
      .then(rows => rows.map(r => ({ ...r, points: Number(r.points) })));
  }

  return { state, scorecard, askData, simulate, predict, leaderboard, openWindow };
}
