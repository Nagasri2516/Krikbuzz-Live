const $ = id => document.getElementById(id);
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const storage = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let token = storage.get('token'), seq = 0, ws, retry = 0, state = null, picked = null, cardTimer = null;

async function api(path, body) {
  const r = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(Error(json.error || 'Request failed'), { status: r.status });
  return json;
}

/* ---------- scoreboard ---------- */
function renderState(s) {
  if (state && s.seq < state.seq) return; // never move the score backwards
  state = s;
  $('score').textContent = `${s.runs}/${s.wickets}`;
  $('overs').textContent = `${s.overs} overs`;
  $('rate').textContent = `Run rate ${s.runRate.toFixed(2)}`;
  $('batting').textContent = `${s.batting} batting · Innings ${s.innings} · Match ${s.cycle}`;
  $('target').textContent = s.target ? `Target ${s.target} · need ${s.need} from ${120 - s.legalBalls} balls` : '';
  $('crease').textContent = s.striker ? `${s.striker}* and ${s.nonStriker}` : '';
  const w = s.prediction;
  const key = `${w.cycle}-${w.innings}-${w.over}`;
  if ($('window').dataset.key !== key) {
    $('window').dataset.key = key;
    $('window').textContent = `Open now: innings ${w.innings}, over ${w.over + 1}. Locks when it starts.`;
    document.querySelectorAll('.predict').forEach(b => b.setAttribute('aria-pressed', String(picked?.key === key && picked.bucket === b.dataset.bucket)));
  }
}

function table(caption, headings, rows) {
  const t = el('table');
  t.append(el('caption', caption));
  const head = t.createTHead().insertRow();
  headings.forEach(h => { const th = el('th', h); th.scope = 'col'; head.append(th); });
  const body = t.createTBody();
  rows.forEach(cells => {
    const tr = body.insertRow();
    cells.forEach(c => { const td = tr.insertCell(); Array.isArray(c) ? td.append(c[0], el('small', c[1])) : (td.textContent = c); });
  });
  return t;
}

function renderScorecard(card) {
  renderState(card.match);
  const blocks = [];
  for (const inn of [...card.innings].reverse()) {
    if (!inn.batters.length) continue;
    blocks.push(
      table(`${inn.team} ${inn.runs}/${inn.wickets} (${inn.overs})`, ['Batter', 'R', 'B', '4s', '6s', 'SR'],
        inn.batters.map(b => [[b.batter, b.out || 'not out'], b.runs, b.balls, b.fours, b.sixes, b.strikeRate])),
      el('p', `Extras ${inn.extras.total} (wd ${inn.extras.wide}, nb ${inn.extras.noball}, b ${inn.extras.bye}, lb ${inn.extras.legbye})`, 'muted'),
      table('Bowling', ['Bowler', 'O', 'M', 'R', 'W', 'Econ'], inn.bowlers.map(b => [b.bowler, b.overs, b.maidens, b.conceded, b.wickets, b.economy])),
    );
  }
  $('scorecard').replaceChildren(...(blocks.length ? blocks : [el('p', 'No deliveries yet.')]));
  if (card.summaries.length) {
    $('summary').replaceChildren(...card.summaries.map(s => el('p', s.summary, 'pre')));
  }
}

function renderLeaders(list) {
  $('leaders').replaceChildren(...(list.length ? list.map((u, i) => el('div', `${i + 1}. ${u.name} · ${u.points} pts`, 'item')) : [el('p', 'No predictions yet. Be the first.')]));
}

const loadCard = () => api('/matches/demo/scorecard').then(renderScorecard).catch(e => { if (!state) $('scorecard').textContent = e.message; });
const loadLeaders = () => api('/matches/demo/leaderboard').then(d => renderLeaders(d.leaderboard)).catch(e => { $('leaders').textContent = e.message; });
// Coalesce refreshes and add jitter so a large crowd does not request at the same instant.
function refreshCardSoon() {
  if (!cardTimer) cardTimer = setTimeout(() => { cardTimer = null; loadCard(); }, 300 + Math.random() * 1200);
}

/* ---------- feed ---------- */
function showBall(b) {
  if (b.seq <= seq) return;
  if (!seq || !$('feed').querySelector('[data-seq]')) $('feed').replaceChildren();
  seq = b.seq;
  const item = el('li', `${b.over}.${b.delivery}  ${b.commentary}`, 'item' + (b.wicket ? ' wicket' : b.runs >= 4 ? ' boundary' : ''));
  item.dataset.seq = b.seq;
  item.dataset.label = `${b.over}.${b.delivery}`;
  $('feed').prepend(item);
  while ($('feed').children.length > 70) $('feed').lastChild.remove();
}

/* ---------- chat ---------- */
const chatIds = new Set();
function addChat(m) {
  if (chatIds.has(m.id)) return;
  if (!chatIds.size) $('chat').replaceChildren();
  chatIds.add(m.id);
  $('chat').append(el('div', `${m.name}: ${m.text}`, 'item'));
  while ($('chat').children.length > 80) $('chat').firstChild.remove();
  $('chat').scrollTop = $('chat').scrollHeight;
}
async function loadChat() {
  try {
    const { messages } = await api('/matches/demo/chat');
    if (!messages.length && !chatIds.size) $('chat').replaceChildren(el('p', 'No messages yet. Say hello!'));
    messages.forEach(addChat);
  } catch (e) { $('chat').textContent = e.message; }
}

/* ---------- realtime ---------- */
function connect() {
  clearTimeout(connect.timer);
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${scheme}://${location.host}/ws?matchId=demo&since=${seq}`);
  ws = socket;
  socket.onopen = () => { retry = 0; $('status').textContent = '● Connected'; $('offline').hidden = true; loadCard(); loadLeaders(); loadChat(); };
  socket.onmessage = event => {
    if (socket !== ws) return;
    const m = JSON.parse(event.data);
    if (m.type === 'ball') {
      if (seq && m.seq > seq + 1) return socket.close(); // gap: reconnect and replay from `seq`
      showBall(m.ball);
      if (!m.match) return refreshCardSoon(); // replayed history
      renderState(m.match);
      refreshCardSoon();
      if (m.ball.wicket) $('announce').textContent = `Wicket. ${m.ball.commentary} ${m.match.runs} for ${m.match.wickets}.`;
      else if (m.match.legalBalls % 6 === 0 && m.ball.legal) $('announce').textContent = `End of over. ${m.match.batting} ${m.match.runs} for ${m.match.wickets}.`;
    }
    if (m.type === 'commentary') {
      const item = $('feed').querySelector(`[data-seq="${Number(m.seq)}"]`);
      if (item) item.textContent = `${item.dataset.label}  ${m.commentary}`;
    }
    if (m.type === 'chat') addChat(m.message);
    if (m.type === 'leaderboard') renderLeaders(m.leaderboard);
    if (m.type === 'innings_summary') refreshCardSoon();
  };
  socket.onclose = () => {
    if (socket !== ws) return;
    $('status').textContent = 'Reconnecting…';
    connect.timer = setTimeout(connect, Math.min(10000, 500 * 2 ** retry++) * (0.5 + Math.random()));
  };
  socket.onerror = () => socket.close();
}

/* ---------- account and actions ---------- */
function signedIn(user) {
  $('account').hidden = Boolean(user);
  $('signedin').hidden = !user;
  $('who').textContent = user ? `Signed in as ${user.name}${user.role === 'admin' ? ' (admin)' : ''}` : '';
}
function logout() { token = null; storage.set('token', null); signedIn(null); }
$('logout').onclick = () => { logout(); $('authmsg').textContent = ''; };
$('account').onsubmit = async e => {
  e.preventDefault();
  const mode = e.submitter?.value || 'login';
  const body = { email: $('email').value, password: $('password').value };
  if (mode === 'signup') body.name = $('name').value;
  try {
    const d = await api('/auth/' + mode, body);
    token = d.token;
    storage.set('token', token);
    signedIn(d.user);
    $('password').value = '';
    $('authmsg').textContent = '';
  } catch (err) { $('authmsg').textContent = err.message; }
};
function needLogin(target) {
  if (token) return false;
  target.textContent = 'Log in or sign up first.';
  return true;
}
function showError(target, err) {
  if (err.status === 401) logout();
  target.textContent = err.message;
}

document.querySelectorAll('.predict').forEach(button => button.onclick = async () => {
  if (needLogin($('predmsg')) || !state) return;
  const { cycle, innings, over } = state.prediction;
  try {
    await api('/matches/demo/predictions', { innings, over, bucket: button.dataset.bucket });
    picked = { key: `${cycle}-${innings}-${over}`, bucket: button.dataset.bucket };
    button.setAttribute('aria-pressed', 'true');
    $('predmsg').textContent = `Saved: ${button.dataset.bucket} runs in over ${over + 1}.`;
    loadLeaders();
  } catch (err) { showError($('predmsg'), err); }
});

$('ask').onsubmit = async e => {
  e.preventDefault();
  $('answer').textContent = 'Checking the scorebook…';
  try { $('answer').textContent = (await api('/matches/demo/ask', { question: $('question').value })).answer; }
  catch (err) { $('answer').textContent = err.message; }
};

$('chatForm').onsubmit = async e => {
  e.preventDefault();
  if (needLogin($('chatmsg'))) return;
  const button = e.target.querySelector('button');
  button.disabled = true;
  try {
    addChat((await api('/matches/demo/chat', { text: $('chatText').value })).message);
    $('chatText').value = '';
    $('chatmsg').textContent = '';
  } catch (err) { showError($('chatmsg'), err); }
  button.disabled = false;
};

$('voice').onclick = () => {
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Speech) { $('answer').textContent = 'Voice recognition is not supported in this browser.'; return; }
  const rec = new Speech();
  rec.lang = 'en-IN';
  rec.onresult = e => { $('question').value = e.results[0][0].transcript; $('ask').requestSubmit(); };
  rec.onerror = () => { $('answer').textContent = 'Could not recognise speech. Check microphone permission.'; };
  $('answer').textContent = 'Listening…';
  rec.start();
};

/* ---------- wicket push alerts ---------- */
const keyBytes = base64 => Uint8Array.from(atob((base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
$('notify').onclick = async () => {
  const button = $('notify');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) { button.textContent = 'Alerts not supported here'; return; }
  try {
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    if (existing && button.dataset.on) {
      await api('/push/unsubscribe', { endpoint: existing.endpoint });
      await existing.unsubscribe();
      delete button.dataset.on;
      button.textContent = 'Enable wicket alerts';
      return;
    }
    if ((await Notification.requestPermission()) !== 'granted') { button.textContent = 'Alerts blocked in browser settings'; return; }
    const { publicKey } = await api('/push/key');
    const subscription = existing || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
    await api('/push/subscribe', subscription.toJSON());
    button.dataset.on = '1';
    button.textContent = 'Wicket alerts on (tap to stop)';
  } catch { button.textContent = 'Could not enable alerts'; }
};

/* ---------- start ---------- */
async function start() {
  if (token) api('/auth/me').then(d => signedIn(d.user)).catch(e => { if (e.status === 401) logout(); });
  try {
    const [match] = await api('/matches');
    renderState(match);
    const { balls } = await api(`/matches/demo/balls?since=${Math.max(0, match.seq - 60)}`);
    if (balls.length) balls.forEach(showBall);
    else $('feed').replaceChildren(el('li', 'Waiting for the first ball…', 'item'));
  } catch (e) { $('feed').replaceChildren(el('li', e.message, 'item')); }
  loadCard(); loadLeaders(); loadChat();
  connect();
}
addEventListener('offline', () => { $('offline').hidden = false; });
addEventListener('online', () => { $('offline').hidden = true; retry = 0; if (ws?.readyState !== WebSocket.OPEN) connect(); });
if (!navigator.onLine) $('offline').hidden = false;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
start();
