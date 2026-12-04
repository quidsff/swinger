/* Swinger core: pure functions that turn Sleeper league data into trade deltas.
   No network or DOM here, so it can be tested in Node. */
var STDCore = (function () {
  'use strict';

  function num(x) { return typeof x === 'number' && isFinite(x) ? x : 0; }
  function r1(x) { return Math.round(x * 10) / 10; }
  function wkKey(season, week) { return season + '-' + (week < 10 ? '0' : '') + week; }

  // Which rosters were part of the trade, and what each one received.
  function tradeSides(tx) {
    var ids = [];
    function add(x) { if (x != null && ids.indexOf(x) < 0) ids.push(x); }
    (tx.roster_ids || []).forEach(add);
    Object.keys(tx.adds || {}).forEach(function (k) { add(tx.adds[k]); });
    (tx.draft_picks || []).forEach(function (p) { add(p.owner_id); add(p.previous_owner_id); });
    (tx.waiver_budget || []).forEach(function (b) { add(b.sender); add(b.receiver); });
    ids.sort(function (a, b) { return a - b; });
    var sides = ids.map(function (rid) { return { rosterId: rid, assets: [] }; });
    var by = {};
    sides.forEach(function (s) { by[s.rosterId] = s; });
    Object.keys(tx.adds || {}).forEach(function (pid) {
      var rid = tx.adds[pid];
      if (by[rid]) by[rid].assets.push({ kind: 'player', pid: pid, from: (tx.drops || {})[pid] });
    });
    (tx.draft_picks || []).forEach(function (p) {
      if (by[p.owner_id]) by[p.owner_id].assets.push({
        kind: 'pick', season: String(p.season), round: p.round, origRoster: p.roster_id, from: p.previous_owner_id
      });
    });
    (tx.waiver_budget || []).forEach(function (b) {
      if (by[b.receiver]) by[b.receiver].assets.push({ kind: 'faab', amount: b.amount, from: b.sender });
    });
    return sides;
  }

  // Find the player taken with a traded pick.
  // chain entries carry drafts: [{draft, picks}]
  function resolvePick(asset, chain) {
    var entry = null;
    for (var i = 0; i < chain.length; i++) if (String(chain[i].season) === asset.season) entry = chain[i];
    if (!entry || !entry.drafts) return null;
    // Auction drafts have no pick slots, so a traded pick can only be used in a snake or linear draft.
    var cands = entry.drafts.filter(function (d) {
      return d.draft && String(d.draft.season) === asset.season && d.draft.slot_to_roster_id && d.draft.type !== 'auction' &&
        (!d.draft.settings || !d.draft.settings.rounds || d.draft.settings.rounds >= asset.round);
    });
    // Completed drafts first, then the most recent (a rookie draft comes after a startup draft).
    cands.sort(function (a, b) {
      var ca = a.draft.status === 'complete' ? 1 : 0, cb = b.draft.status === 'complete' ? 1 : 0;
      return cb - ca || num(b.draft.start_time) - num(a.draft.start_time);
    });
    for (var c = 0; c < cands.length; c++) {
      var d = cands[c], s2r = d.draft.slot_to_roster_id, slot = null;
      Object.keys(s2r).forEach(function (s) { if (s2r[s] === asset.origRoster) slot = +s; });
      if (slot == null) continue;
      var pk = (d.picks || []).filter(function (p) { return p.round === asset.round && p.draft_slot === slot; })[0];
      if (pk && pk.player_id) {
        var md = pk.metadata || {};
        return {
          pid: String(pk.player_id), pickNo: pk.pick_no, pickedBy: pk.roster_id,
          name: ((md.first_name || '') + ' ' + (md.last_name || '')).trim(), pos: md.position || ''
        };
      }
      return { pending: true, draftStatus: d.draft.status };
    }
    return null;
  }

  function after(season, week, start) {
    return +season > +start.season || (+season === +start.season && week >= start.week);
  }

  // Points a player scored while on a roster, from a starting week onward.
  function scorePlayer(pid, rosterId, start, chain, opts) {
    var total = 0, weeks = 0, starts = 0, series = {};
    chain.forEach(function (e) {
      e.weekList.forEach(function (w) {
        if (!after(e.season, w, start)) return;
        if (!opts.playoffs && e.playoffStart && w >= e.playoffStart) return;
        var m = e.matchups[w] && e.matchups[w][rosterId];
        if (!m || !m.players || m.players.indexOf(pid) < 0) return;
        var isStarter = (m.starters || []).indexOf(pid) >= 0;
        if (opts.startersOnly && !isStarter) return;
        var pts = num(m.players_points && m.players_points[pid]);
        total += pts; weeks++; if (isStarter) starts++;
        series[wkKey(e.season, w)] = (series[wkKey(e.season, w)] || 0) + pts;
      });
    });
    return { total: total, weeks: weeks, starts: starts, series: series };
  }

  // The ordered list of counted weeks after the trade (x axis of the running total).
  function timeline(start, chain, opts) {
    var out = [];
    chain.forEach(function (e) {
      e.weekList.forEach(function (w) {
        if (!after(e.season, w, start)) return;
        if (!opts.playoffs && e.playoffStart && w >= e.playoffStart) return;
        out.push({ key: wkKey(e.season, w), season: e.season, week: w });
      });
    });
    return out;
  }

  // posOf(pid) -> position string; nameOf(pid) -> display name
  function computeTrade(tx, chain, look, opts) {
    var base = chain[0];
    var start = { season: base.season, week: Math.max(1, tx.leg || 1) };
    var sides = tradeSides(tx);
    sides.forEach(function (side) {
      side.total = 0; side.bySeason = {}; side.byPos = {}; side.series = {};
      side.assets.forEach(function (a) {
        a.points = 0; a.weeks = 0; a.starts = 0; a.series = {}; a.chainPts = 0; a.flip = null;
        var pid = null, aStart = start;
        if (a.kind === 'player') {
          pid = a.pid;
        } else if (a.kind === 'pick') {
          var res = resolvePick(a, chain);
          a.resolved = res;
          if (res && res.pid) {
            pid = res.pid;
            var ps = { season: a.season, week: 1 };
            aStart = after(ps.season, ps.week, start) ? ps : start;
          }
        }
        if (pid) {
          a.scoredPid = pid;
          a.pos = look.posOf(pid) || (a.resolved && a.resolved.pos) || 'OTHER';
          a.name = look.nameOf(pid) || (a.resolved && a.resolved.name) || ('Player ' + pid);
          var sc = scorePlayer(pid, side.rosterId, aStart, chain, opts);
          a.points = sc.total; a.weeks = sc.weeks; a.starts = sc.starts; a.series = sc.series;
          side.total += sc.total;
          side.byPos[a.pos] = (side.byPos[a.pos] || 0) + sc.total;
          Object.keys(sc.series).forEach(function (k) {
            side.series[k] = (side.series[k] || 0) + sc.series[k];
            var season = k.split('-')[0];
            side.bySeason[season] = (side.bySeason[season] || 0) + sc.series[k];
          });
        } else if (a.kind === 'pick') {
          a.pos = 'PICK';
        } else {
          a.pos = 'FAAB';
        }
      });
    });
    sides.forEach(function (s) { s.ownTotal = s.total; s.chainPts = 0; });
    var t = {
      id: tx.transaction_id, leg: tx.leg, created: tx.status_updated || tx.created,
      season: base.season, start: start, sides: sides, tx: tx,
      timeline: timeline(start, chain, opts)
    };
    t.pending = sides.some(function (s) {
      return s.assets.some(function (a) { return a.kind === 'pick' && !(a.resolved && a.resolved.pid); });
    });
    finalize(t);
    sides.forEach(function (s) { s.ownDelta = s.delta; });
    t.ownDelta = t.delta;
    return t;
  }

  // Totals, swing, leader and each side's own delta, from the sides' current totals.
  function finalize(t) {
    var sides = t.sides;
    var totals = sides.map(function (s) { return s.total; });
    var max = totals.length ? Math.max.apply(null, totals) : 0;
    var min = totals.length ? Math.min.apply(null, totals) : 0;
    t.leader = totals.indexOf(max);
    t.delta = max - min;
    t.combined = totals.reduce(function (a, b) { return a + b; }, 0);
    // Each side's delta: what it got minus the best of what the other sides got (2-team: simply A minus B).
    sides.forEach(function (s, i) {
      var others = totals.filter(function (_, j) { return j !== i; });
      s.delta = others.length ? s.total - Math.max.apply(null, others) : s.total;
    });
  }

  // What a roster sent away in a trade: player ids and picks.
  function sentBy(tx, rid) {
    var players = Object.keys(tx.drops || {}).filter(function (pid) { return tx.drops[pid] === rid && (tx.adds || {})[pid] != null; });
    var picks = (tx.draft_picks || []).filter(function (p) { return p.previous_owner_id === rid && p.owner_id !== rid; });
    return { players: players, picks: picks, count: players.length + picks.length };
  }
  function samePick(p, a) { return String(p.season) === a.season && p.round === a.round && p.roster_id === a.origRoster; }

  // Trade chains. When a team trades away something it got in a trade (a flip), the earlier trade is also
  // credited with what came back, from the flip onward. If the flipped piece went out with other players or
  // picks, the return is split evenly among everything that team sent. The chain follows further flips, and
  // stops when a player is cut or no later trade in the season moves it. trades must be in time order.
  function applyChains(trades) {
    for (var i = trades.length - 1; i >= 0; i--) {
      var t = trades[i];
      t.sides.forEach(function (side) {
        side.assets.forEach(function (a) {
          a.byPosAll = {};
          if (a.points) a.byPosAll[a.pos] = a.points;
          a.seriesAll = Object.assign({}, a.series);
          var j = findFlip(trades, i, side.rosterId, a);
          if (j < 0) return;
          var t2 = trades[j], s2 = t2.sides.filter(function (x) { return x.rosterId === side.rosterId; })[0];
          if (!s2) return;
          var sent = sentBy(t2.tx, side.rosterId), share = sent.count ? 1 / sent.count : 1;
          a.flip = { trade: t2, share: share, sentCount: sent.count, got: s2.assets, points: share * s2.total };
          a.chainPts = a.flip.points;
          Object.keys(s2.byPos).forEach(function (p) { a.byPosAll[p] = (a.byPosAll[p] || 0) + share * s2.byPos[p]; });
          Object.keys(s2.series).forEach(function (k) { a.seriesAll[k] = (a.seriesAll[k] || 0) + share * s2.series[k]; });
        });
        side.chainPts = 0; side.byPos = {}; side.series = {}; side.bySeason = {};
        side.assets.forEach(function (a) {
          side.chainPts += a.chainPts;
          Object.keys(a.byPosAll).forEach(function (p) { side.byPos[p] = (side.byPos[p] || 0) + a.byPosAll[p]; });
          Object.keys(a.seriesAll).forEach(function (k) {
            side.series[k] = (side.series[k] || 0) + a.seriesAll[k];
            var season = k.split('-')[0];
            side.bySeason[season] = (side.bySeason[season] || 0) + a.seriesAll[k];
          });
        });
        side.total = side.ownTotal + side.chainPts;
      });
      t.chained = t.sides.some(function (s) { return s.chainPts !== 0 || s.assets.some(function (a) { return a.flip; }); });
      finalize(t);
    }
    return trades;
  }

  // The first later trade in which this roster sent the asset away.
  function findFlip(trades, i, rid, a) {
    for (var j = i + 1; j < trades.length; j++) {
      var tx = trades[j].tx;
      if (a.kind === 'pick' && (tx.draft_picks || []).some(function (p) { return p.previous_owner_id === rid && p.owner_id !== rid && samePick(p, a); })) return j;
      if (a.scoredPid && (tx.drops || {})[a.scoredPid] === rid && (tx.adds || {})[a.scoredPid] != null && (tx.adds || {})[a.scoredPid] !== rid) return j;
    }
    return -1;
  }

  function rank(trades) {
    var widest = trades.slice().sort(function (a, b) { return b.delta - a.delta; }).slice(0, 5);
    var closest = trades.filter(function (t) {
      return t.combined > 0 && t.sides.every(function (s) { return s.total > 0; });
    }).sort(function (a, b) { return a.delta - b.delta; }).slice(0, 5);
    return { widest: widest, closest: closest };
  }


  // Per-team trade record for the season: net points gained or given up across every trade it made.
  function swingers(trades) {
    var by = {};
    trades.forEach(function (t) {
      t.sides.forEach(function (s) {
        var r = by[s.rosterId] || (by[s.rosterId] = { rosterId: s.rosterId, trades: 0, won: 0, lost: 0, even: 0, net: 0, best: null, worst: null });
        // Chained points are left out here: they are already counted in the later trade that produced them.
        var d = s.ownDelta != null ? s.ownDelta : s.delta;
        r.trades++; r.net += d;
        if (d > 0.05) r.won++; else if (d < -0.05) r.lost++; else r.even++;
        if (!r.best || d > r.best.delta) r.best = { delta: d, trade: t };
        if (!r.worst || d < r.worst.delta) r.worst = { delta: d, trade: t };
      });
    });
    return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b.net - a.net; });
  }

  // Turn a week's matchup array into {rosterId: entry}; report whether anything was scored.
  function indexWeek(arr) {
    var map = {}, any = false;
    (arr || []).forEach(function (m) {
      map[m.roster_id] = m;
      if (num(m.points) !== 0) any = true;
      else if (m.players_points) Object.keys(m.players_points).forEach(function (k) { if (m.players_points[k]) any = true; });
    });
    return { map: map, any: any };
  }

  return {
    tradeSides: tradeSides, resolvePick: resolvePick, scorePlayer: scorePlayer,
    computeTrade: computeTrade, applyChains: applyChains, sentBy: sentBy, rank: rank, swingers: swingers, indexWeek: indexWeek, r1: r1, wkKey: wkKey
  };
})();
if (typeof module !== 'undefined') module.exports = STDCore;
