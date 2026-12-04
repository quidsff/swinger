{
'use strict';
const API = 'https://api.sleeper.app/v1';
const GIF = 'https://media.giphy.com/media/NOffSQvUis7g4/giphy.gif';
const GIF_PAGE = 'https://giphy.com/gifs/baby-the-simpsons-bart-NOffSQvUis7g4';
const C = STDCore;
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => (Math.round(n * 10) / 10).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } }
};

/* ---------- network ---------- */
const cache = new Map();
async function getJSON(path, tries = 3) {
  const url = path.startsWith('http') ? path : API + path;
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url);
        if (r.status === 429 && i < tries) { await new Promise(res => setTimeout(res, 800 * (i + 1))); continue; }
        if (r.status === 404) return null;
        if (!r.ok) throw new Error('Sleeper answered ' + r.status);
        const t = await r.text();
        return t ? JSON.parse(t) : null;
      } catch (e) {
        if (i >= tries) throw e;
        await new Promise(res => setTimeout(res, 600 * (i + 1)));
      }
    }
  })();
  cache.set(url, p);
  p.catch(() => cache.delete(url));
  return p;
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/* ---------- players (names and positions) ---------- */
let PLAYERS = null;
async function loadPlayers(onProgress) {
  if (PLAYERS) return PLAYERS;
  const saved = store.get('swinger_players_v1');
  if (saved && saved.t && Date.now() - saved.t < 3 * 864e5) return (PLAYERS = saved.p);
  const r = await fetch(API + '/players/nfl');
  if (!r.ok) throw new Error('Could not load player names (' + r.status + ')');
  let text = '';
  if (r.body && r.body.getReader) {
    const rd = r.body.getReader(), dec = new TextDecoder(); let got = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; got += value.length; text += dec.decode(value, { stream: true }); onProgress && onProgress(got); }
    text += dec.decode();
  } else text = await r.text();
  const raw = JSON.parse(text), p = {};
  for (const id in raw) {
    const x = raw[id];
    const pos = x.position || (x.fantasy_positions && x.fantasy_positions[0]) || '';
    const name = pos === 'DEF' ? ((x.first_name || '') + ' ' + (x.last_name || '')).trim() : (x.full_name || ((x.first_name || '') + ' ' + (x.last_name || '')).trim());
    p[id] = [name, pos, x.team || ''];
  }
  store.set('swinger_players_v1', { t: Date.now(), p });
  return (PLAYERS = p);
}
const posGroup = pos => ({ DE: 'DL', DT: 'DL', NT: 'DL', ILB: 'LB', OLB: 'LB', CB: 'DB', S: 'DB', SS: 'DB', FS: 'DB', PK: 'K' }[pos] || pos);
const look = {
  posOf: pid => PLAYERS && PLAYERS[pid] ? posGroup(PLAYERS[pid][1]) : '',
  nameOf: pid => PLAYERS && PLAYERS[pid] ? PLAYERS[pid][0] : '',
  teamOf: pid => PLAYERS && PLAYERS[pid] ? PLAYERS[pid][2] : ''
};

/* ---------- state ---------- */
const S = { nfl: null, user: null, leaguesByYear: {}, data: null, opts: store.get('swinger_opts') || { startersOnly: false, playoffs: false }, trades: null };

async function nflState() { if (!S.nfl) S.nfl = await getJSON('/state/nfl'); return S.nfl; }
async function findUser(name) {
  if (S.user && S.user.username && S.user.username.toLowerCase() === name.toLowerCase()) return S.user;
  const u = await getJSON('/user/' + encodeURIComponent(name));
  if (!u || !u.user_id) return null;
  S.user = u; S.leaguesByYear = {};
  return u;
}
async function leaguesFor(year) {
  if (!S.leaguesByYear[year]) S.leaguesByYear[year] = (await getJSON('/user/' + S.user.user_id + '/leagues/nfl/' + year)) || [];
  return S.leaguesByYear[year];
}

async function fetchTrades(leagueId) {
  const rounds = Array.from({ length: 18 }, (_, i) => i + 1);
  const txWeeks = await pool(rounds, 6, r => getJSON('/league/' + leagueId + '/transactions/' + r).catch(() => []));
  const seen = new Set(), trades = [];
  txWeeks.forEach(list => (list || []).forEach(t => {
    if (t.type === 'trade' && t.status === 'complete' && !seen.has(t.transaction_id)) { seen.add(t.transaction_id); trades.push(t); }
  }));
  return trades.sort((a, b) => (a.status_updated || a.created) - (b.status_updated || b.created));
}
async function loadDrafts(e) {
  if (e.draftsLoaded) return;
  const drafts = (await getJSON('/league/' + e.leagueId + '/drafts').catch(() => [])) || [];
  e.drafts = await pool(drafts, 3, async d => ({
    draft: (await getJSON('/draft/' + d.draft_id).catch(() => null)) || d,
    picks: (await getJSON('/draft/' + d.draft_id + '/picks').catch(() => [])) || []
  }));
  e.draftsLoaded = true;
}
const chainEntry = L => ({
  season: String(L.season), leagueId: L.league_id, name: L.name,
  playoffStart: (L.settings && +L.settings.playoff_week_start) || 0, matchups: {}, weekList: [], drafts: []
});

/* Earlier seasons of the league, loaded only when someone looks up a player. */
async function loadHistory(progress) {
  const d = S.data;
  if (d.hist) return d.hist;
  progress('seasons', 'Earlier seasons of this league');
  const back = [];
  let cur = d.league;
  while (cur.previous_league_id && cur.previous_league_id !== '0' && back.length < 20) {
    const L = await getJSON('/league/' + cur.previous_league_id).catch(() => null);
    if (!L || !L.league_id) break;
    back.unshift(L); cur = L;
  }
  progress('seasons', back.length ? `${plural(back.length, 'earlier season')} found (${back[0].season} to ${back[back.length - 1].season})` : 'No earlier seasons found');
  let done = 0;
  progress('trades', 'Trades in earlier seasons');
  const tradesBy = await pool(back, 2, async L => {
    const t = await fetchTrades(L.league_id);
    done++; progress('trades', `Trades in earlier seasons (${done} of ${back.length} seasons)`);
    return t;
  });
  const entries = back.map(chainEntry);
  // Weekly points are needed from the first earlier season that had a trade.
  const first = tradesBy.findIndex(ts => ts.length);
  const jobs = [];
  if (first >= 0) entries.forEach((e, i) => { if (i >= first) for (let w = 1; w <= 18; w++) jobs.push({ i, w }); });
  done = 0;
  progress('weeks', `Weekly points (0 of ${jobs.length} weeks)`);
  const weekData = await pool(jobs, 6, async j => {
    const r = await getJSON('/league/' + entries[j.i].leagueId + '/matchups/' + j.w).catch(() => []);
    done++; progress('weeks', `Weekly points (${done} of ${jobs.length} weeks)`);
    return r;
  });
  jobs.forEach((j, k) => {
    const x = C.indexWeek(weekData[k]);
    if (x.any) { entries[j.i].matchups[j.w] = x.map; entries[j.i].weekList.push(j.w); }
  });
  entries.forEach(e => e.weekList.sort((a, b) => a - b));
  const full = entries.concat(d.chain);
  const pickSeasons = new Set();
  tradesBy.flat().concat(d.trades).forEach(t => (t.draft_picks || []).forEach(p => pickSeasons.add(String(p.season))));
  progress('drafts', 'Drafts used by traded picks');
  await pool(full.filter(e => pickSeasons.has(e.season)), 3, loadDrafts);
  progress('done', 'Done');
  d.hist = { leagues: back, entries, full, tradesBy };
  computeHist();
  return d.hist;
}
function computeHist() {
  const h = S.data && S.data.hist;
  if (!h) return;
  h.trades = [];
  h.leagues.forEach((L, i) => {
    const ts = h.tradesBy[i].map(t => C.computeTrade(t, h.full.slice(i), look, S.opts));
    if (S.opts.chains !== false) C.applyChains(ts);
    h.trades.push(...ts);
  });
}
const allTrades = () => ((S.data.hist && S.data.hist.trades) || []).concat(S.trades);

/* Load everything one league needs: trades, rosters, later seasons, weekly points, drafts. */
async function loadLeague(leagueId, progress) {
  const st = await nflState();
  progress('league', 'League settings and teams');
  const [league, users, rosters] = await Promise.all([
    getJSON('/league/' + leagueId), getJSON('/league/' + leagueId + '/users'), getJSON('/league/' + leagueId + '/rosters')]);
  if (!league) throw new Error('That league could not be found.');
  progress('trades', 'Trades, week by week');
  const trades = await fetchTrades(leagueId);

  // Follow the league forward through renewals, so a trade is scored up to the present.
  progress('chain', 'Later seasons of this league');
  const chainLeagues = [league];
  const lastSeason = Math.max(+st.league_season || 0, +st.season || 0);
  for (let y = +league.season + 1; y <= lastSeason; y++) {
    const prevId = chainLeagues[chainLeagues.length - 1].league_id;
    const ls = await leaguesFor(String(y)).catch(() => []);
    const next = ls.find(l => l.previous_league_id === prevId);
    if (!next) break;
    chainLeagues.push(next);
  }

  // Weekly points for every season in the chain.
  const jobs = [];
  chainLeagues.forEach((L, ci) => {
    let last = 18;
    if (+L.season === +st.season && st.season_type !== 'off') last = st.season_type === 'pre' ? 0 : Math.min(18, +st.week || 0);
    if (+L.season > +st.season) last = 0;
    for (let w = 1; w <= last; w++) jobs.push({ ci, w, id: L.league_id });
  });
  let done = 0;
  progress('weeks', 'Weekly points (0 of ' + jobs.length + ' weeks)');
  const weekData = await pool(jobs, 6, async j => {
    const r = await getJSON('/league/' + j.id + '/matchups/' + j.w).catch(() => []);
    done++; progress('weeks', 'Weekly points (' + done + ' of ' + jobs.length + ' weeks)');
    return r;
  });
  const chain = chainLeagues.map(chainEntry);
  jobs.forEach((j, k) => {
    const x = C.indexWeek(weekData[k]);
    if (x.any) { chain[j.ci].matchups[j.w] = x.map; chain[j.ci].weekList.push(j.w); }
  });

  // Drafts, only for seasons where traded picks need resolving.
  const pickSeasons = new Set();
  trades.forEach(t => (t.draft_picks || []).forEach(p => pickSeasons.add(String(p.season))));
  progress('drafts', pickSeasons.size ? 'Drafts used by traded picks' : 'No traded picks to look up');
  await pool(chain.filter(e => pickSeasons.has(e.season)), 3, loadDrafts);

  progress('players', 'Player names and positions');
  await loadPlayers(b => progress('players', 'Player names and positions (' + (b / 1048576).toFixed(1) + ' MB)'));
  progress('done', 'Done');

  const teams = {};
  (rosters || []).forEach(r => {
    const u = (users || []).find(x => x.user_id === r.owner_id) || {};
    teams[r.roster_id] = {
      name: String((u.metadata && u.metadata.team_name) || u.display_name || ('Team ' + r.roster_id)).trim(),
      owner: u.display_name || '', avatar: u.avatar || null
    };
  });
  return { league, chain, trades, teams };
}

function compute() {
  const d = S.data;
  S.trades = d.trades.map(t => C.computeTrade(t, d.chain, look, S.opts));
  if (S.opts.chains !== false) C.applyChains(S.trades);
  computeHist();
  S.ranked = C.rank(S.trades);
  S.swing = C.swingers(S.trades);
}

/* ---------- small render helpers ---------- */
const team = rid => (S.data.teams[rid] || { name: 'Team ' + rid });
const avatar = rid => {
  const a = team(rid).avatar;
  return a ? `<img class="av" alt="" src="https://sleepercdn.com/avatars/thumbs/${esc(a)}" onerror="this.remove()">` : `<span class="av av0">${esc(team(rid).name[Symbol.iterator]().next().value || '?')}</span>`;
};
const headshot = (pid, pos) => {
  if (!pid) return '<span class="hs hs0"></span>';
  const src = pos === 'DEF' ? `https://sleepercdn.com/images/team_logos/nfl/${esc(String(pid).toLowerCase())}.png` : `https://sleepercdn.com/content/nfl/players/thumb/${esc(pid)}.jpg`;
  return `<img class="hs" alt="" loading="lazy" src="${src}" onerror="this.style.visibility='hidden'">`;
};
const dateOf = t => t.created ? new Date(t.created).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
const whenText = t => 'Week ' + Math.max(1, t.leg || 1) + ', ' + t.season + (t.created ? ' · ' + dateOf(t) : '');
function assetLabel(a) {
  if (a.kind === 'player') return esc(a.name);
  if (a.kind === 'faab') return '$' + esc(a.amount) + ' FAAB';
  const orig = team(a.origRoster).name;
  const base = `${esc(a.season)} round ${esc(a.round)} pick`;
  const own = a.from !== a.origRoster ? ` (${esc(orig)}'s)` : '';
  if (a.resolved && a.resolved.pid) return `${esc(a.name)} <span class="via">via ${base}${own}</span>`;
  return `${base}${own} <span class="via">the ${esc(a.season)} draft hasn't happened yet</span>`;
}
const pendingSeasons = t => [...new Set(t.sides.flatMap(s => s.assets.filter(a => a.kind === 'pick' && !(a.resolved && a.resolved.pid)).map(a => a.season)))].sort();
function pendingText(t) {
  const ys = pendingSeasons(t), list = ys.length > 1 ? ys.slice(0, -1).join(', ') + ' and ' + ys[ys.length - 1] : ys[0];
  return `This trade includes picks in the ${list} draft${ys.length > 1 ? 's' : ''}, which ${ys.length > 1 ? "haven't" : "hasn't"} happened yet. Those picks count as zero for now. Once the draft is held, Swinger looks up the draft results and counts the player taken with each pick, so this result will change.`;
}
const shortAssets = side => side.assets.map(a => a.kind === 'player' ? a.name : a.kind === 'faab' ? '$' + a.amount + ' FAAB' : (a.resolved && a.resolved.pid ? a.name + ' (pick)' : a.season + ' R' + a.round + ' pick')).join(', ') || 'Nothing';
const leagueHref = () => `#/u/${encodeURIComponent(S.route.user)}/${S.route.year}/${S.route.league}`;
const playerHref = q => leagueHref() + '/p/' + encodeURIComponent(q);
const tradeHref = t => `#/u/${encodeURIComponent(S.route.user)}/${S.route.year}/${S.route.league}/t/${encodeURIComponent(t.id)}`;

/* ---------- screens ---------- */
function shell(inner, crumbs) {
  app.innerHTML = `<header class="top band"><div class="wrap topin"><a class="brand" href="#/">Swinger</a><nav class="crumbs">${crumbs || ''}</nav></div></header>${inner}
  <footer class="band foot"><div class="wrap">Data from the public Sleeper API. Not affiliated with Sleeper. Gif via <a href="${GIF_PAGE}" rel="noopener">GIPHY</a>.</div></footer>`;
}

function renderLogin(msg) {
  const last = store.get('swinger_user') || '';
  shell(`<section class="band hero"><div class="wrap heroin">
    <div class="herotext"><h1>See who won every trade in your Sleeper league</h1>
    <p class="lede">Enter your Sleeper username, pick a league and a season, and Swinger adds up the points each side's new players scored for them, using your league's own scoring.</p>
    <form id="login" class="login" autocomplete="on"><label for="uname">Sleeper username</label>
    <div class="row"><input id="uname" name="username" required placeholder="e.g. your_sleeper_name" value="${esc(last)}" autocapitalize="off" spellcheck="false"><button class="btn">Find my leagues</button></div>
    ${msg ? `<p class="err">${esc(msg)}</p>` : ''}</form></div>
    <figure class="herofig"><img src="${GIF}" alt="Bart Simpson swinging hand over hand along a clothesline"></figure>
  </div></section>`);
  $('#login').addEventListener('submit', e => {
    e.preventDefault();
    const v = $('#uname').value.trim();
    if (v) location.hash = '#/u/' + encodeURIComponent(v);
  });
}

function renderLoading(title, steps) {
  shell(`<section class="band"><div class="wrap narrow"><h2>${esc(title)}</h2><ol class="steps" id="steps">${steps || ''}</ol></div></section>`);
}

async function renderPicker(username, year) {
  renderLoading('Finding ' + username + '…', '<li class="on">Looking up the username</li>');
  let u;
  try { u = await findUser(username); } catch (e) { return renderLogin('Could not reach Sleeper. Check your connection and try again.'); }
  if (!u) return renderLogin(`No Sleeper user called "${username}". Check the spelling.`);
  store.set('swinger_user', u.username || username);
  const st = await nflState().catch(() => ({ season: String(new Date().getFullYear()) }));
  const top = Math.max(+st.league_season || 0, +st.season || 0) || new Date().getFullYear();
  year = year || String(st.season || top);
  const years = []; for (let y = top; y >= 2018; y--) years.push(String(y));
  let leagues = [];
  try { leagues = await leaguesFor(year); } catch (e) { /* shown as empty */ }
  const name = u.display_name || u.username;
  shell(`<section class="band"><div class="wrap">
    <div class="pickhead"><div><h1>Hi, ${esc(name)}. Pick a league.</h1><p class="lede">Choose the season whose trades you want to judge. Points are counted from each trade through today.</p></div>
    <label class="yearsel">Season <select id="year">${years.map(y => `<option${y === year ? ' selected' : ''}>${y}</option>`).join('')}</select></label></div>
    <div class="leagues">${leagues.length ? leagues.map(l => `<a class="lg" href="#/u/${encodeURIComponent(username)}/${esc(year)}/${esc(l.league_id)}">
      ${l.avatar ? `<img class="av" alt="" src="https://sleepercdn.com/avatars/thumbs/${esc(l.avatar)}" onerror="this.remove()">` : '<span class="av av0">' + esc((l.name || '?')[Symbol.iterator]().next().value || '?') + '</span>'}
      <span class="lgt"><b>${esc(l.name)}</b><span>${esc(l.total_rosters)} teams · ${esc(l.season)}${l.settings && l.settings.type === 2 ? ' · dynasty' : l.settings && l.settings.type === 1 ? ' · keeper' : ''}</span></span></a>`).join('')
      : `<p class="empty">${esc(name)} has no NFL leagues on Sleeper for ${esc(year)}. Try another season.</p>`}</div>
  </div></section>`, `<a href="#/">Change user</a>`);
  $('#year').addEventListener('change', e => { location.hash = '#/u/' + encodeURIComponent(username) + '/' + e.target.value; });
}

async function ensureLeague(r) {
  if (S.data && S.data.league.league_id === r.league) return true;
  const order = ['league', 'trades', 'chain', 'weeks', 'drafts', 'players'];
  const labels = {};
  renderLoading('Loading the league…');
  const draw = (k, text) => {
    labels[k] = text;
    const ix = order.indexOf(k);
    const el = $('#steps'); if (!el) return;
    el.innerHTML = order.filter(x => labels[x]).map(x => `<li class="${order.indexOf(x) < ix || k === 'done' ? 'ok' : 'on'}">${esc(labels[x])}</li>`).join('');
  };
  try {
    if (!S.user || S.user.username.toLowerCase() !== r.user.toLowerCase()) {
      const u = await findUser(r.user);
      if (!u) { renderLogin(`No Sleeper user called "${r.user}".`); return false; }
    }
    S.data = await loadLeague(r.league, draw);
    compute();
    return true;
  } catch (e) {
    shell(`<section class="band"><div class="wrap narrow"><h2>Something went wrong</h2><p class="err">${esc(e.message || e)}</p><p><button class="btn" id="retry">Try again</button></p></div></section>`);
    $('#retry').onclick = () => route();
    return false;
  }
}

function optsBar() {
  return `<div class="opts"><span class="optl">Count</span>
    <div class="seg" role="group" aria-label="Which points count">
      <button data-o="bench" class="${!S.opts.startersOnly ? 'act' : ''}">Every week on the roster</button>
      <button data-o="start" class="${S.opts.startersOnly ? 'act' : ''}">Only weeks they started</button></div>
    <label class="chk"><input type="checkbox" id="po" ${S.opts.playoffs ? 'checked' : ''}> Include playoff weeks</label>
    <label class="chk"><input type="checkbox" id="ch" ${S.opts.chains !== false ? 'checked' : ''}> Follow flipped players</label></div>`;
}
function wireOpts() {
  app.querySelectorAll('.seg button').forEach(b => b.onclick = () => { S.opts.startersOnly = b.dataset.o === 'start'; store.set('swinger_opts', S.opts); compute(); route(); });
  const po = $('#po'); if (po) po.onchange = () => { S.opts.playoffs = po.checked; store.set('swinger_opts', S.opts); compute(); route(); };
  const ch = $('#ch'); if (ch) ch.onchange = () => { S.opts.chains = ch.checked; store.set('swinger_opts', S.opts); compute(); route(); };
}

function playerSearch(value) {
  return `<form class="psearch" id="psearch" role="search"><label for="pq">Look up a player's trades</label>
    <div class="row"><span class="acw"><input id="pq" placeholder="e.g. Puka Nacua" value="${esc(value && PLAYERS && PLAYERS[value] ? PLAYERS[value][0] : value || '')}" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="pqlist"><ul id="pqlist" class="ac" role="listbox" hidden></ul></span><button class="btn">Search</button></div>
    <p class="hint">Finds every trade of that player in this league, back to its first season, scored through today.</p></form>`;
}
// Names to suggest: built once, players this league traded first, then players on an NFL team.
let NAME_INDEX = null;
function nameIndex() {
  if (NAME_INDEX || !PLAYERS) return NAME_INDEX || [];
  NAME_INDEX = Object.keys(PLAYERS).filter(pid => PLAYERS[pid][0]).map(pid => {
    const n = norm(PLAYERS[pid][0]);
    return { pid, n, words: n.split(' ') };
  });
  return NAME_INDEX;
}
function suggest(q) {
  const n = norm(q); if (n.length < 2) return [];
  const words = n.split(' ');
  const traded = new Set();
  if (S.data) allTrades().forEach(t => t.sides.forEach(s => s.assets.forEach(a => { if (a.scoredPid) traded.add(a.scoredPid); })));
  const out = [];
  nameIndex().forEach(x => {
    let sc = 0;
    if (x.n.startsWith(n)) sc = 3;
    else if (words.every(w => x.words.some(y => y.startsWith(w)))) sc = 2;
    else if (words.length === 1 && x.n.includes(n)) sc = 1;
    if (!sc) return;
    out.push({ pid: x.pid, sc: sc + (traded.has(x.pid) ? 4 : 0) + (look.teamOf(x.pid) ? 1 : 0) });
  });
  return out.sort((a, b) => b.sc - a.sc || look.nameOf(a.pid).localeCompare(look.nameOf(b.pid))).slice(0, 8).map(x => x.pid);
}
function wireSearch() {
  const f = $('#psearch'); if (!f) return;
  const inp = $('#pq'), list = $('#pqlist');
  let items = [], cur = -1;
  const close = () => { list.hidden = true; inp.setAttribute('aria-expanded', 'false'); inp.removeAttribute('aria-activedescendant'); cur = -1; };
  const mark = () => {
    list.querySelectorAll('li').forEach((li, i) => li.classList.toggle('on', i === cur));
    if (cur >= 0) inp.setAttribute('aria-activedescendant', 'pqo' + cur); else inp.removeAttribute('aria-activedescendant');
  };
  const go = pid => { close(); inp.value = look.nameOf(pid); location.hash = playerHref(pid); };
  inp.addEventListener('input', () => {
    items = suggest(inp.value); cur = -1;
    if (!items.length) return close();
    list.innerHTML = items.map((pid, i) => `<li id="pqo${i}" role="option" data-pid="${esc(pid)}">${headshot(pid, look.posOf(pid))}<span><b>${esc(look.nameOf(pid))}</b><span>${esc([look.posOf(pid), look.teamOf(pid) || 'Free agent'].filter(Boolean).join(' · '))}</span></span></li>`).join('');
    list.hidden = false; inp.setAttribute('aria-expanded', 'true');
    list.querySelectorAll('li').forEach(li => li.addEventListener('mousedown', e => { e.preventDefault(); go(li.dataset.pid); }));
  });
  inp.addEventListener('keydown', e => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); cur = (cur + 1) % items.length; mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cur = (cur - 1 + items.length) % items.length; mark(); }
    else if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && cur >= 0) { e.preventDefault(); go(items[cur]); }
  });
  inp.addEventListener('blur', () => setTimeout(close, 100));
  f.addEventListener('submit', e => {
    e.preventDefault();
    const v = inp.value.trim(); if (!v) return;
    // Pressing Search with one clear suggestion goes straight to that player.
    const top = suggest(v);
    location.hash = playerHref(top.length && norm(look.nameOf(top[0])) === norm(v) ? top[0] : v);
  });
}

function sideNames(t) { return t.sides.map(s => esc(team(s.rosterId).name)).join(' <span class="vs">and</span> '); }

function widestRow(t, i, scale) {
  const order = t.sides.map((s, k) => k).sort((a, b) => t.sides[b].total - t.sides[a].total);
  return `<a class="wr" href="${tradeHref(t)}"><span class="rk">${i + 1}</span>
    <span class="wrb">${order.map((k, j) => { const s = t.sides[k]; return `<span class="bl">
      <span class="bn">${avatar(s.rosterId)}<span class="tn">${esc(team(s.rosterId).name)}</span><span class="got">got ${esc(shortAssets(s))}</span></span>
      <span class="bt"><span class="bf ${j === 0 ? 'win' : 'lose'}" style="width:${Math.max(0.5, s.total / scale * 100).toFixed(2)}%"></span></span>
      <span class="bv">${fmt(s.total)}</span></span>`; }).join('')}
    <span class="when">${esc(whenText(t))}${t.chained ? ' · includes flipped players' : ''}${t.pending ? ' · includes picks for drafts not held yet' : ''}</span></span>
    <span class="dl"><b>${fmt(t.delta)}</b><span>point swing</span></span></a>`;
}

function closestRow(t, i, scale) {
  const [a, b] = t.sides.slice().sort((x, y) => y.total - x.total);
  const xa = a.total / scale * 100, xb = b.total / scale * 100;
  return `<a class="cr" href="${tradeHref(t)}"><span class="rk">${i + 1}</span>
    <span class="crb"><span class="crn"><span>${avatar(a.rosterId)} ${esc(team(a.rosterId).name)} <b>${fmt(a.total)}</b></span><span><b>${fmt(b.total)}</b> ${esc(team(b.rosterId).name)} ${avatar(b.rosterId)}</span></span>
      <span class="db"><span class="dbl" style="left:${xb.toFixed(2)}%;width:${Math.max(0.3, xa - xb).toFixed(2)}%"></span><span class="dot da" style="left:${xa.toFixed(2)}%"></span><span class="dot dbb" style="left:${xb.toFixed(2)}%"></span></span>
      <span class="when">${esc(whenText(t))}${t.sides.length > 2 ? ' · ' + t.sides.length + '-team trade' : ''}</span></span>
    <span class="dl"><b>${fmt(t.delta)}</b><span>apart</span></span></a>`;
}

const signed = x => (x > 0.05 ? '+' : x < -0.05 ? '−' : '') + fmt(Math.abs(x));
const others = (t, rid) => t.sides.filter(s => s.rosterId !== rid).map(s => team(s.rosterId).name).join(' and ');
function recordText(r) {
  const parts = [r.won + ' won', r.lost + ' lost'];
  if (r.even) parts.push(r.even + ' even');
  return plural(r.trades, 'trade') + ' · ' + parts.join(', ');
}
function swingRow(r, i, scale) {
  const w = Math.max(0.6, Math.abs(r.net) / scale * 50).toFixed(2);
  const pos = r.net > 0.05, neg = r.net < -0.05;
  const bar = pos ? `<span class="sbf win" style="left:50%;width:${w}%"></span>` : neg ? `<span class="sbf lose" style="right:50%;width:${w}%"></span>` : '';
  const link = (x, word) => x ? `<a href="${tradeHref(x.trade)}">${word} ${signed(x.delta)} with ${esc(others(x.trade, r.rosterId))}</a>` : '';
  const best = r.best && r.best.delta > 0.05 ? link(r.best, 'Best') : '';
  const worst = r.worst && r.worst.delta < -0.05 ? link(r.worst, 'Worst') : '';
  return `<div class="sr"><span class="rk">${i + 1}</span>
    <span class="srn">${avatar(r.rosterId)}<span><span class="tn">${esc(team(r.rosterId).name)}</span><span class="rec">${esc(recordText(r))}</span>
      <span class="bw">${[best, worst].filter(Boolean).join('<span aria-hidden="true"> · </span>')}</span></span></span>
    <span class="sb" aria-hidden="true"><span class="sb0"></span>${bar}</span>
    <span class="dl ${pos ? 'up' : neg ? 'down' : ''}"><b>${signed(r.net)}</b><span>net points</span></span></div>`;
}
function swingersSection() {
  const L = S.swing; if (!L || L.length < 2) return '';
  const scale = Math.max(1, ...L.map(r => Math.abs(r.net)));
  const top = L[0], bot = L[L.length - 1];
  const pick = (r, cls, title, line) => `<div class="hl ${cls}">${avatar(r.rosterId)}<span><span class="hlt">${title}</span><b>${esc(team(r.rosterId).name)}</b><span>${line}</span></span></div>`;
  const highs = (top.net > 0.05 ? pick(top, 'up', 'Doing the swinging', `${signed(top.net)} points net across ${plural(top.trades, 'trade')}`) : '') +
    (bot.net < -0.05 ? pick(bot, 'down', 'Getting swung', `${signed(bot.net)} points net across ${plural(bot.trades, 'trade')}`) : '');
  return `<section class="band"><div class="wrap skyin">
    <div class="skyhead"><h2>Biggest swingers</h2><p>Every team that traded this season, ranked by how many points its trades won or lost it in total. A team's net is what it got minus what it gave up, added across all its trades. Points from flipped players are left out here, because the later trade already counts them.</p>
      <div class="hls">${highs}</div></div>
    <div class="slist">${L.map((r, i) => swingRow(r, i, scale)).join('')}</div>
  </div></section>`;
}

function renderDashboard() {
  const d = S.data, L = d.league, T = S.trades;
  const last = d.chain[d.chain.length - 1];
  const thru = last.weekList.length ? `${last.season} week ${last.weekList[last.weekList.length - 1]}` : last.season;
  const crumbs = `<a href="#/u/${encodeURIComponent(S.route.user)}/${S.route.year}">${esc(S.route.user)}'s leagues</a>`;
  if (!T.length) {
    shell(`<section class="band"><div class="wrap narrow"><h1>${esc(L.name)}</h1><p class="lede">No completed trades in the ${esc(L.season)} season of this league. Try another season, or look up a player's trades from earlier seasons.</p>${playerSearch()}</div></section>`, crumbs);
    return wireSearch();
  }
  const wScale = Math.max(1, ...S.ranked.widest.flatMap(t => t.sides.map(s => s.total)));
  const cScale = Math.max(1, ...S.ranked.closest.flatMap(t => t.sides.map(s => s.total)));
  const biggest = S.ranked.widest[0];
  const bigWin = biggest.sides[biggest.leader];
  shell(`
  <section class="band lhead"><div class="wrap lheadin">
    <div><h1>${esc(L.name)} · ${esc(L.season)} trades</h1>
    <p class="lede">${plural(T.length, 'trade')}, scored with this league's settings from the week of each trade through ${esc(thru)}. The biggest swing went to ${esc(team(bigWin.rosterId).name)}, by ${fmt(biggest.delta)} points.</p></div>
    ${optsBar()}${playerSearch()}</div></section>
  <section class="band sky"><div class="wrap skyin">
    <div class="skyhead"><h2>Widest swings</h2><p>The five trades where one side came out furthest ahead.</p>
      <figure class="bart"><img src="${GIF}" alt="Bart Simpson swinging hand over hand along a clothesline"><figcaption><a href="${GIF_PAGE}" rel="noopener">via GIPHY</a></figcaption></figure></div>
    <div class="wlist">${S.ranked.widest.map((t, i) => widestRow(t, i, wScale)).join('')}</div>
  </div></section>
  <section class="band"><div class="wrap skyin">
    <div class="skyhead"><h2>Closest calls</h2><p>The five trades that came out nearest to even. Trades where one side has scored nothing yet are left out.</p></div>
    <div class="clist">${S.ranked.closest.length ? S.ranked.closest.map((t, i) => closestRow(t, i, cScale)).join('') : '<p class="empty">No trades where both sides have scored yet.</p>'}</div>
  </div></section>
  ${swingersSection()}
  <section class="band alt"><div class="wrap">
    <h2>Every trade, in order</h2>
    <div class="scroll"><table class="all stack"><thead><tr><th>When</th><th>Teams and what each got</th><th class="n">Swing</th><th>Ahead</th></tr></thead><tbody>
    ${T.map(t => `<tr data-h="${tradeHref(t)}" tabindex="0"><td data-l="When">${esc(whenText(t))}</td><td data-l="Trade">${t.sides.map(s => `<div><b>${esc(team(s.rosterId).name)}</b> got ${esc(shortAssets(s))}</div>`).join('')}</td><td data-l="Swing" class="n">${fmt(t.delta)}</td><td data-l="Ahead">${t.delta > 0 ? esc(team(t.sides[t.leader].rosterId).name) : 'Even'}</td></tr>`).join('')}
    </tbody></table></div>
    ${explainer()}
  </div></section>`, crumbs);
  wireOpts(); wireSearch();
  app.querySelectorAll('tr[data-h]').forEach(tr => {
    tr.onclick = () => { location.hash = tr.dataset.h; };
    tr.onkeydown = e => { if (e.key === 'Enter') location.hash = tr.dataset.h; };
  });
}

function explainer() {
  return `<details class="how" open><summary>How the swing is counted</summary>
  <p>For each trade, Swinger takes every player a team received and adds up the points that player scored while staying on that team's roster, starting the week of the trade. The points come straight from your league's weekly results, so your scoring settings, including any IDP or bonus rules, are already built in.</p>
  <p>The swing is the gap between the two sides' totals. A positive number means that side got more points out of the deal than the team on the other end. In a trade with three or more teams, each team is compared with the best of the others.</p>
  <p>Points keep counting after the season ends: if your league renewed into later seasons, those seasons are included through the most recent week played. Once a player is dropped or traded away, that player's points stop counting for that team.</p>
  <p>When a team trades away a player it got in a trade, the first trade also counts what that player was flipped for. Say you trade for a running back, never start that player, and later flip the running back for a receiver. The first trade then counts the receiver's points for you from the second trade onward, because the receiver is what the running back turned into. If the flipped player went out with other players or picks, the return is split evenly among everything you sent. The trail keeps going if the receiver gets flipped too, and it stops when a player is cut or the season's trades run out. Turn off "Follow flipped players" to count only the players each trade moved.</p>
  <p>Biggest swingers adds up each team's swing across every trade it made this season. A team that won one trade by 40 and lost another by 15 sits at +25. Points from flipped players are left out of this ranking, because the later trade already counts them. The team at the top did the swinging; the team at the bottom got swung.</p>
  <p>A traded draft pick counts as the player that was drafted with it. Swinger reads the league's draft results, finds the player taken with that pick, and counts that player's points while the player stays with the team that received the pick, starting in week 1 of the draft's season. A pick in a draft that hasn't happened yet counts as zero until the draft is held, and those trades are marked. FAAB money counts as zero.</p>
  <p>By default bench weeks count too, since a player on your bench still had value to you. Switch to "Only weeks they started" to count just the points that showed up in your lineup. Playoff weeks are left out unless you turn them on, because teams knocked out of the playoffs stop playing.</p></details>`;
}

/* ---------- trade chains ---------- */
const andList = xs => xs.length > 1 ? xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1] : (xs[0] || '');
const gotNames = got => andList(got.map(g => g.kind === 'player' ? g.name : g.kind === 'faab' ? '$' + g.amount + ' FAAB' : (g.resolved && g.resolved.pid ? g.name + ' (pick)' : g.season + ' round ' + g.round + ' pick'))) || 'nothing';
const whenShort = t => 'week ' + Math.max(1, t.leg || 1) + (t.created ? ' on ' + dateOf(t) : ', ' + t.season);
const gcd = (x, y) => y ? gcd(y, x % y) : x;
const fracText = (k, n) => { const g = gcd(k, n), a = k / g, b = n / g; return a === 1 && b === 2 ? 'half' : a + '/' + b; };
// One trail line for pieces that left together in the same later trade, then the lines for what came back.
function trailLine(pieces, f, rid, share, depth) {
  const k = pieces.length, sh = share * k * f.share;
  const own = f.got.reduce((n, g) => n + g.points, 0);
  const who = depth === 0 ? 'Flipped' : `${esc(gotNames(pieces))} ${k > 1 ? 'were' : 'was'} flipped`;
  const split = f.sentCount > k ? ` <span class="via">${k > 1 ? 'They' : 'It'} went out with ${plural(f.sentCount - k, 'other piece')}, so ${k > 1 ? 'they carry' : 'it carries'} ${fracText(k, f.sentCount)} of the return.</span>` : '';
  return `<div class="fl" style="--d:${depth}"><span class="flt">↳ ${who} to ${esc(others(f.trade, rid))} in ${esc(whenShort(f.trade))} for ${esc(gotNames(f.got))}.${split} <a href="${tradeHref(f.trade)}">See that trade</a></span><span class="flp">+${fmt(sh * own)}</span></div>` +
    trailBelow(f.got, rid, sh, depth + 1);
}
function trailBelow(got, rid, share, depth) {
  if (depth > 5) return '';
  const groups = new Map();
  got.filter(g => g.flip).forEach(g => { const id = g.flip.trade.id; if (!groups.has(id)) groups.set(id, []); groups.get(id).push(g); });
  return [...groups.values()].map(ps => trailLine(ps, ps[0].flip, rid, share, depth)).join('');
}
const trail = (a, rid) => a.flip ? trailLine([a], a.flip, rid, 1, 0) : '';

/* ---------- trade detail ---------- */
const SIDE_COL = ['var(--a)', 'var(--b)', 'var(--c)', 'var(--d)'];
function renderTrade(id) {
  const t = allTrades().find(x => String(x.id) === String(id));
  const back = `<a href="#/u/${encodeURIComponent(S.route.user)}/${S.route.year}/${S.route.league}">All trades</a>`;
  if (!t) return shell(`<section class="band"><div class="wrap narrow"><h2>Trade not found</h2><p><a href="#/u/${encodeURIComponent(S.route.user)}/${S.route.year}/${S.route.league}">Back to the league</a></p></div></section>`, back);
  const lead = t.sides[t.leader];
  const head = t.delta < 0.05 ? 'Dead even so far' : `${team(lead.rosterId).name} came out ${fmt(t.delta)} points ahead`;
  const seasons = [...new Set(t.timeline.map(x => x.season))];
  const two = t.sides.length === 2;
  const posList = [...new Set(t.sides.flatMap(s => Object.keys(s.byPos)))].sort((a, b) =>
    Math.max(...t.sides.map(s => s.byPos[b] || 0)) - Math.max(...t.sides.map(s => s.byPos[a] || 0)));
  const maxSeason = Math.max(1, ...seasons.flatMap(se => t.sides.map(s => s.bySeason[se] || 0)));
  const maxPos = Math.max(1, ...posList.flatMap(p => t.sides.map(s => s.byPos[p] || 0)));
  const deltaCell = (vals) => {
    if (!two) return '';
    const dv = vals[0] - vals[1];
    return `<span class="dd ${dv > 0 ? 'pa' : dv < 0 ? 'pb' : ''}">${Math.abs(dv) < 0.05 ? 'Even' : esc(team(t.sides[dv > 0 ? 0 : 1].rosterId).name) + ' by ' + fmt(Math.abs(dv))}</span>`;
  };
  const barsRow = (label, vals, max) => `<div class="br"><span class="brl">${label}</span><span class="brs">${vals.map((v, k) =>
    `<span class="brr"><span class="bt"><span class="bf" style="background:${SIDE_COL[k % 4]};width:${Math.max(0.5, v / max * 100).toFixed(2)}%"></span></span><span class="bv">${fmt(v)}</span></span>`).join('')}</span>${deltaCell(vals)}</div>`;
  const legend = `<div class="legend">${t.sides.map((s, k) => `<span><i style="background:${SIDE_COL[k % 4]}"></i>${esc(team(s.rosterId).name)}</span>`).join('')}</div>`;

  shell(`
  <section class="band lhead"><div class="wrap">
    <p class="kicker"><a href="#/u/${encodeURIComponent(S.route.user)}/${S.route.year}/${S.route.league}">← ${esc(S.data.league.name)}</a></p>
    <h1>${esc(head)}</h1>
    <p class="lede">Trade made in ${esc(whenText(t))}. Points counted ${S.opts.startersOnly ? 'only in weeks the player started' : 'in every week the player stayed on the roster'}, through ${t.timeline.length ? esc(t.timeline[t.timeline.length - 1].season + ' week ' + t.timeline[t.timeline.length - 1].week) : 'today'}.${t.chained ? ' Some players in this trade were flipped in later trades, so this trade also counts what they were flipped for. The trail under each flipped player shows where those points came from.' : ''}${t.pending ? ' ' + esc(pendingText(t)) : ''}</p>
    ${optsBar()}
  </div></section>
  <section class="band"><div class="wrap">
    <div class="sides s${Math.min(t.sides.length, 4)}">${t.sides.map((s, k) => `<div class="side" style="--sc:${SIDE_COL[k % 4]}">
      <div class="sh">${avatar(s.rosterId)}<div><b>${esc(team(s.rosterId).name)}</b><span>${t.delta < 0.05 ? 'Even' : k === t.leader ? 'Ahead by ' + fmt(t.delta) : 'Behind by ' + fmt(Math.abs(s.delta))}</span></div><span class="tot">${fmt(s.total)}</span></div>
      <div class="assets">${s.assets.map(a => `<div class="as">${headshot(a.scoredPid, a.pos)}<span class="an">${assetLabel(a)}<span class="ap">${esc(a.pos || '')}${a.scoredPid && look.teamOf(a.scoredPid) && a.pos !== 'DEF' ? ' · ' + esc(look.teamOf(a.scoredPid)) : ''}${a.weeks ? ' · ' + plural(a.weeks, 'week') + ' counted' : a.scoredPid ? ' · no weeks on this roster' : ''}</span></span><span class="apts">${fmt(a.points)}</span></div>${trail(a, s.rosterId)}`).join('')}</div>
      ${s.chainPts > 0.05 ? `<p class="chn">${fmt(s.ownTotal)} from the players received, plus ${fmt(s.chainPts)} from what flipped players turned into.</p>` : ''}
    </div>`).join('')}</div>
  </div></section>
  <section class="band alt"><div class="wrap">
    <h2>Running total since the trade</h2>${legend}
    <div class="fig" id="cum"></div>
  </div></section>
  <section class="band"><div class="wrap two">
    <div><h2>By season</h2>${legend}<div class="bars">${seasons.length ? seasons.map(se => barsRow(esc(se), t.sides.map(s => s.bySeason[se] || 0), maxSeason)).join('') : '<p class="empty">No weeks have been played since this trade.</p>'}</div></div>
    <div><h2>By position</h2>${legend}<div class="bars">${posList.length ? posList.map(p => barsRow(esc(p), t.sides.map(s => s.byPos[p] || 0), maxPos)).join('') : '<p class="empty">No scored players in this trade yet.</p>'}</div></div>
  </div></section>
  <section class="band alt"><div class="wrap">${explainer()}</div></section>`, back);
  wireOpts();
  drawCumulative($('#cum'), t);
}

function drawCumulative(box, t) {
  if (!box) return;
  const tl = t.timeline;
  if (!tl.length) { box.classList.add('short'); box.innerHTML = '<p class="empty">No weeks have been played since this trade.</p>'; return; }
  const series = t.sides.map(s => { let run = 0; return tl.map(x => (run += (s.series[x.key] || 0))); });
  const svgNS = 'http://www.w3.org/2000/svg';
  const draw = () => {
    const W = box.clientWidth, H = box.clientHeight, m = { l: 48, r: 16, t: 16, b: 34 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const max = Math.max(1, ...series.flat());
    const step = Math.pow(10, Math.floor(Math.log10(max))) * (max / Math.pow(10, Math.floor(Math.log10(max))) > 5 ? 2 : max / Math.pow(10, Math.floor(Math.log10(max))) > 2 ? 1 : 0.5);
    const x = i => m.l + (tl.length === 1 ? iw / 2 : i / (tl.length - 1) * iw);
    const y = v => m.t + ih - v / max * ih;
    let g = '';
    for (let v = 0; v <= max + 1e-9; v += step) g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end" class="ax">${Math.round(v)}</text>`;
    // season boundaries
    let prev = null;
    tl.forEach((p, i) => {
      if (p.season !== prev) {
        g += `<line x1="${x(i)}" x2="${x(i)}" y1="${m.t}" y2="${m.t + ih}" class="sep"/><text x="${x(i) + 4}" y="${H - 10}" class="ax">${esc(p.season)}${i === 0 ? ' wk ' + p.week : ''}</text>`;
        prev = p.season;
      }
    });
    const lines = series.map((sr, k) => {
      const d = sr.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join('');
      const lx = x(sr.length - 1), ly = y(sr[sr.length - 1]);
      return `<path d="${d}" fill="none" stroke="${SIDE_COL[k % 4]}" stroke-width="3" stroke-linejoin="round"/><circle cx="${lx}" cy="${ly}" r="4.5" fill="${SIDE_COL[k % 4]}"/>`;
    }).join('');
    box.innerHTML = `<svg xmlns="${svgNS}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Running points total for each side since the trade">${g}${lines}</svg>`;
  };
  const ro = new ResizeObserver(draw); ro.observe(box);
}

/* ---------- player lookup ---------- */
const norm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
// Every player a trade touched: moved directly, or drafted with a traded pick.
function tradedPlayers() {
  const m = new Map();
  allTrades().forEach(t => t.sides.forEach(s => s.assets.forEach(a => {
    if (a.scoredPid && (a.kind === 'player' || a.kind === 'pick')) {
      if (!m.has(a.scoredPid)) m.set(a.scoredPid, []);
      m.get(a.scoredPid).push({ t, s, a });
    }
  })));
  return m;
}
function findPlayers(q, traded) {
  if (PLAYERS && PLAYERS[q]) return [q];
  const n = norm(q); if (!n) return [];
  const words = n.split(' ');
  const pool = PLAYERS ? Object.keys(PLAYERS) : [];
  const score = pid => {
    const name = norm(PLAYERS[pid][0]); if (!name) return 0;
    if (name === n) return 3;
    const nw = name.split(' ');
    if (words.every(w => nw.some(x => x.startsWith(w)))) return 2;
    return 0;
  };
  const hits = pool.map(pid => ({ pid, sc: score(pid), tr: traded.has(pid) ? 1 : 0 })).filter(x => x.sc > 0);
  // Prefer players this league actually traded, then the closest name.
  hits.sort((a, b) => b.tr - a.tr || b.sc - a.sc);
  const traded1 = hits.filter(h => h.tr);
  if (traded1.length) {
    const best = traded1.filter(h => h.sc === traded1[0].sc);
    return best.map(h => h.pid);
  }
  const exact = hits.filter(h => h.sc === 3);
  return (exact.length ? exact : hits).slice(0, 8).map(h => h.pid);
}

async function renderPlayer(q) {
  const order = ['seasons', 'trades', 'weeks', 'drafts'];
  const labels = {};
  if (!S.data.hist) {
    renderLoading('Looking back through earlier seasons…');
    try {
      await loadHistory((k, text) => {
        if (k !== 'done') labels[k] = text;
        const ix = order.indexOf(k), el = $('#steps'); if (!el) return;
        el.innerHTML = order.filter(x => labels[x]).map(x => `<li class="${order.indexOf(x) < ix || k === 'done' ? 'ok' : 'on'}">${esc(labels[x])}</li>`).join('');
      });
    } catch (e) {
      shell(`<section class="band"><div class="wrap narrow"><h2>Something went wrong</h2><p class="err">${esc(e.message || e)}</p><p><button class="btn" id="retry">Try again</button></p></div></section>`);
      $('#retry').onclick = () => route();
      return;
    }
  }
  const h = S.data.hist, L = S.data.league;
  const first = h.leagues.length ? h.leagues[0].season : L.season;
  const span = first === L.season ? L.season : `${first} to ${L.season}`;
  const back = `<a href="${leagueHref()}">All trades</a>`;
  const traded = tradedPlayers();
  const pids = findPlayers(q, traded);
  const head = (title, body) => shell(`<section class="band lhead"><div class="wrap">
    <p class="kicker"><a href="${leagueHref()}">← ${esc(L.name)}</a></p><h1>${title}</h1>${body}${playerSearch(q)}</div></section>`, back);

  if (!pids.length) { head(`No player called "${esc(q)}"`, `<p class="lede">Check the spelling, or try the last name only.</p>`); return wireSearch(); }
  if (pids.length > 1) {
    head(`Which ${esc(q)}?`, `<div class="picks">${pids.map(pid => `<a class="pk" href="${playerHref(pid)}">${headshot(pid, look.posOf(pid))}<span><b>${esc(look.nameOf(pid))}</b><span>${esc([look.posOf(pid), look.teamOf(pid)].filter(Boolean).join(' · '))}${traded.has(pid) ? ' · ' + plural(new Set(traded.get(pid).map(x => x.t.id)).size, 'trade') : ' · no trades here'}</span></span></a>`).join('')}</div>`);
    return wireSearch();
  }
  const pid = pids[0], name = look.nameOf(pid) || q;
  const rows = (traded.get(pid) || []).slice().sort((x, y) => (x.t.created || 0) - (y.t.created || 0));
  const intro = `<div class="phead">${headshot(pid, look.posOf(pid))}<span>${esc([look.posOf(pid), look.teamOf(pid)].filter(Boolean).join(' · '))}</span></div>`;
  if (!rows.length) {
    head(`${esc(name)} hasn't been traded in this league`, `${intro}<p class="lede">No trades involving ${esc(name)} in ${esc(L.name)} from ${esc(span)}.</p>`);
    return wireSearch();
  }
  const total = rows.reduce((n, r) => n + r.a.points, 0);
  const won = rows.filter(r => r.t.delta > 0.05 && r.t.sides[r.t.leader] === r.s).length;
  const lost = rows.filter(r => r.t.delta > 0.05 && r.t.sides[r.t.leader] !== r.s).length;
  const last = S.data.chain[S.data.chain.length - 1];
  const thru = last.weekList.length ? `${last.season} week ${last.weekList[last.weekList.length - 1]}` : last.season;
  const scale = Math.max(1, ...rows.flatMap(r => r.t.sides.map(s => s.total)));
  const card = (r, i) => {
    const t = r.t, s = r.s, ahead = t.delta > 0.05 && t.sides[t.leader] === s, even = t.delta <= 0.05;
    const how = r.a.kind === 'pick' ? ` with the ${esc(r.a.season)} round ${esc(r.a.round)} pick` : '';
    const verdict = even ? 'The trade is even so far.' : ahead ? `${esc(team(s.rosterId).name)} won the trade by ${fmt(t.delta)}.` : `${esc(team(s.rosterId).name)} lost the trade by ${fmt(Math.abs(s.delta))}.`;
    return `<div class="pt"><p class="ptl"><b>${esc(whenText(t))}</b> · ${esc(team(s.rosterId).name)} got ${esc(name)}${how} from ${esc(others(t, s.rosterId))}. ${r.a.weeks ? `${esc(name)} scored <b>${fmt(r.a.points)}</b> for them over ${plural(r.a.weeks, 'week')}.` : `${esc(name)} left before playing a counted week for them.`} ${verdict}</p>${widestRow(t, i, scale)}</div>`;
  };
  head(`${esc(name)}'s trades`, `${intro}<p class="lede">${plural(rows.length, 'trade')} in ${esc(L.name)} from ${esc(span)}, each scored from the week of the trade through ${esc(thru)}. The teams that traded for ${esc(name)} won ${won} and lost ${lost}${rows.length - won - lost ? `, with ${rows.length - won - lost} even` : ''}, and ${esc(name)} scored ${fmt(total)} points for them in all.</p>${optsBar()}`);
  const foot = app.querySelector('footer');
  foot.insertAdjacentHTML('beforebegin', `<section class="band sky"><div class="wrap"><div class="wlist plist">${rows.map(card).join('')}</div></div></section>
  <section class="band alt"><div class="wrap">${explainer()}<p class="note">Seasons are linked through the league's renewals. Team names are this season's, so a team that changed hands shows its current name.</p></div></section>`);
  wireOpts(); wireSearch();
}

/* ---------- router ---------- */
async function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] !== 'u' || !parts[1]) { S.route = null; return renderLogin(); }
  S.route = { user: parts[1], year: parts[2], league: parts[3], trade: parts[4] === 't' ? parts[5] : null, player: parts[4] === 'p' ? parts[5] : null };
  if (!S.route.league) return renderPicker(S.route.user, S.route.year);
  const ok = await ensureLeague(S.route);
  if (!ok) return;
  if (S.route.trade && !S.trades.some(t => String(t.id) === S.route.trade) && !S.data.hist) {
    renderLoading('Looking back through earlier seasons…');
    await loadHistory(() => {}).catch(() => null);
  }
  if (S.route.player) await renderPlayer(S.route.player);
  else if (S.route.trade) renderTrade(S.route.trade); else renderDashboard();
  if (S.lastHash !== location.hash) window.scrollTo(0, 0);
  S.lastHash = location.hash;
}
window.addEventListener('hashchange', route);
route();
}
