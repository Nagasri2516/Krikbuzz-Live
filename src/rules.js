// Pure cricket rules: no I/O, so every number on screen can be unit tested.
// A scorecard is always derived from the stored deliveries, never kept as a separate counter.

export const BUCKETS = ['0-5', '6-10', '11+'];
export const MAX_OVERS = 20;

export const TEAMS = {
  Royals: {
    batters: ['A. Sharma', 'V. Kohli', 'S. Gill', 'R. Pant', 'H. Pandya', 'S. Yadav', 'R. Jadeja', 'A. Patel', 'K. Yadav', 'J. Bumrah', 'M. Siraj'],
    bowlers: ['J. Bumrah', 'M. Siraj', 'H. Pandya', 'A. Patel', 'K. Yadav', 'R. Jadeja'],
  },
  Titans: {
    batters: ['D. Warner', 'T. Head', 'M. Marsh', 'G. Maxwell', 'S. Smith', 'A. Carey', 'M. Stoinis', 'P. Cummins', 'M. Starc', 'A. Zampa', 'J. Hazlewood'],
    bowlers: ['M. Starc', 'J. Hazlewood', 'P. Cummins', 'A. Zampa', 'G. Maxwell', 'M. Stoinis'],
  },
};
export const battingTeam = innings => (innings === 1 ? 'Royals' : 'Titans');
export const bowlingTeam = innings => (innings === 1 ? 'Titans' : 'Royals');

export const bucketIndex = runs => (runs <= 5 ? 0 : runs <= 10 ? 1 : 2);
export function scorePrediction(choice, overRuns) {
  const distance = Math.abs(BUCKETS.indexOf(choice) - bucketIndex(overRuns));
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

export const oversText = legal => `${Math.floor(legal / 6)}.${legal % 6}`;
const rate = (runs, legal) => (legal ? Number(((runs * 6) / legal).toFixed(2)) : 0);

const BOWLER_WICKETS = new Set(['bowled', 'caught', 'lbw', 'stumped']);
// Byes and leg byes are not charged to the bowler; wides and no-balls are.
const chargedToBowler = b => b.runs + (b.extra_type === 'wide' || b.extra_type === 'noball' ? b.extras : 0);
// Runs physically run between the wickets (decides who is on strike next).
const runsRun = b => (b.extra_type === 'wide' ? b.extras - 1 : b.extra_type === 'bye' || b.extra_type === 'legbye' ? b.extras : b.runs);

/** Replays one innings, ball by ball, into a full scorecard. */
export function inningsCard(balls, innings) {
  const order = TEAMS[battingTeam(innings)].batters;
  const batters = new Map();
  const bowlers = new Map();
  const extras = { wide: 0, noball: 0, bye: 0, legbye: 0, total: 0 };
  const overs = new Map();
  let runs = 0, wickets = 0, legal = 0;
  let striker = order[0], nonStriker = order[1], nextIn = 2;

  const batter = name => {
    if (!batters.has(name)) batters.set(name, { batter: name, runs: 0, balls: 0, fours: 0, sixes: 0, out: null });
    return batters.get(name);
  };

  for (const b of balls) {
    batter(striker);
    batter(nonStriker);
    const face = batter(b.batter);
    face.runs += b.runs;
    if (b.extra_type !== 'wide') face.balls += 1;
    if (b.runs === 4) face.fours += 1;
    if (b.runs === 6) face.sixes += 1;

    if (!bowlers.has(b.bowler)) bowlers.set(b.bowler, { bowler: b.bowler, legal: 0, conceded: 0, wickets: 0, maidens: 0 });
    const bowl = bowlers.get(b.bowler);
    bowl.legal += b.legal;
    bowl.conceded += chargedToBowler(b);

    const over = overs.get(b.over) || { over: b.over, runs: 0, legal: 0, charged: 0, wickets: 0, bowler: b.bowler };
    over.runs += b.runs + b.extras;
    over.legal += b.legal;
    over.charged += chargedToBowler(b);
    over.wickets += b.wicket;
    overs.set(b.over, over);
    if (over.legal === 6 && b.legal && over.charged === 0) bowl.maidens += 1;

    runs += b.runs + b.extras;
    legal += b.legal;
    if (b.extra_type) { extras[b.extra_type] += b.extras; extras.total += b.extras; }

    if (runsRun(b) % 2 === 1) [striker, nonStriker] = [nonStriker, striker];
    if (b.wicket) {
      wickets += 1;
      const outName = b.out_batter || b.batter;
      batter(outName).out = b.wicket_kind === 'run out' ? 'run out' : `${b.wicket_kind || 'out'} b ${b.bowler}`;
      if (BOWLER_WICKETS.has(b.wicket_kind)) bowl.wickets += 1;
      const incoming = order[nextIn++] ?? null;
      if (striker === outName) striker = incoming; else nonStriker = incoming;
    }
    if (b.legal && legal % 6 === 0) [striker, nonStriker] = [nonStriker, striker];
  }

  return {
    innings,
    team: battingTeam(innings),
    runs, wickets, legal,
    overs: oversText(legal),
    runRate: rate(runs, legal),
    extras,
    striker: wickets >= 10 ? null : striker,
    nonStriker: wickets >= 10 ? null : nonStriker,
    batters: [...batters.values()].map(x => ({ ...x, strikeRate: x.balls ? Number(((x.runs * 100) / x.balls).toFixed(1)) : 0 })),
    bowlers: [...bowlers.values()].map(x => ({ ...x, overs: oversText(x.legal), economy: rate(x.conceded, x.legal) })),
    overByOver: [...overs.values()],
  };
}

export const inningsOver = (card, target) =>
  card.legal >= MAX_OVERS * 6 || card.wickets >= 10 || (target != null && card.runs >= target);

/** Bowlers rotate: nobody bowls consecutive overs, and six bowlers share 20 overs (max 4 each). */
export function bowlerForOver(innings, over) {
  const attack = TEAMS[bowlingTeam(innings)].bowlers;
  return attack[over % attack.length];
}

/** Picks the next delivery. `random` is injectable so tests are deterministic. */
export function nextDelivery(card, random = Math.random) {
  const over = Math.floor(card.legal / 6);
  const inThisOver = card.overByOver.find(o => o.over === over);
  const b = {
    innings: card.innings, over, delivery: (inThisOver?.legal || 0) + 1,
    batter: card.striker, non_striker: card.nonStriker, bowler: bowlerForOver(card.innings, over),
    runs: 0, extras: 0, extra_type: null, legal: 1, wicket: 0, wicket_kind: null, out_batter: null,
  };
  const pick = list => list[Math.floor(random() * list.length)];
  const kind = random();
  if (kind < 0.04) Object.assign(b, { extra_type: 'wide', extras: 1, legal: 0 });
  else if (kind < 0.05) Object.assign(b, { extra_type: 'noball', extras: 1, legal: 0, runs: pick([0, 1, 4]) });
  else if (kind < 0.07) Object.assign(b, { extra_type: pick(['bye', 'legbye']), extras: 1 });
  else if (kind < 0.12) {
    const how = pick(['bowled', 'caught', 'caught', 'lbw', 'stumped', 'run out']);
    Object.assign(b, { wicket: 1, wicket_kind: how, out_batter: card.striker });
  } else b.runs = pick([0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 4, 4, 6]);
  return b;
}

/** Deterministic one-line commentary built only from the ball's own fields. */
export function templateCommentary(b) {
  const who = `${b.bowler} to ${b.batter}`;
  if (b.wicket) return `${who}: OUT, ${b.wicket_kind}! ${b.out_batter} has to go.`;
  if (b.extra_type === 'wide') return `${who}: wide, one extra.`;
  if (b.extra_type === 'noball') return `${who}: no ball${b.runs ? `, and ${b.runs} off the bat` : ''}.`;
  if (b.extra_type) return `${who}: ${b.extras} ${b.extra_type === 'bye' ? 'bye' : 'leg bye'}.`;
  if (b.runs === 6) return `${who}: SIX! Sails over the rope.`;
  if (b.runs === 4) return `${who}: FOUR! Races to the boundary.`;
  if (b.runs === 0) return `${who}: dot ball.`;
  return `${who}: ${b.runs} run${b.runs > 1 ? 's' : ''}.`;
}
