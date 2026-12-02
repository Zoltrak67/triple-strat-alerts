// Backtest engine for NY AM open strategies on NQ (3-min RTH bars from fetch-bars.js).
// Bars: [time(unix s, bar open), open, high, low, close, volume]
import { readFileSync } from 'node:fs';

const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
});

export function loadDays(file, barMin = 3) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const days = new Map();
  for (const [t, o, h, l, c, v] of raw) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
    const date = `${p.year}-${p.month}-${p.day}`;
    const min = (Number(p.hour) % 24) * 60 + Number(p.minute); // minutes since midnight NY
    if (!days.has(date)) days.set(date, { date, wd: p.weekday, bars: [] });
    days.get(date).bars.push({ t, o, h, l, c, v, min, end: min + barMin });
  }
  const all = [...days.values()];
  // overnight session (18:00 ET the day before -> 9:30 ET) high/low, when extended-hours bars exist
  for (let i = 0; i < all.length; i++) {
    all[i].eve = i > 0 ? all[i - 1].bars.filter((b) => b.min >= 1080) : []; // 18:00+ of the previous calendar day
    const on = all[i].eve.concat(all[i].bars.filter((b) => b.min < 570));
    all[i].onHi = on.length ? Math.max(...on.map((b) => b.h)) : null;
    all[i].onLo = on.length ? Math.min(...on.map((b) => b.l)) : null;
  }
  // Paris - New York offset in hours (6 most of the year, 5 when only one side changed DST)
  const pfmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hour12: false });
  for (const d of all) {
    const b = d.bars.find((x) => x.min === 570);
    if (!b) continue;
    const [ph, pm] = pfmt.format(new Date(b.t * 1000)).split(':').map(Number);
    d.parisOffset = ((ph % 24) * 60 + pm - 570) / 60;
  }
  const list = all.filter((d) => d.bars.some((b) => b.min === 570)); // must have the 9:30 bar
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    const rth = d.bars.filter((b) => b.min >= 570 && b.min < 960);
    d.rthHigh = Math.max(...rth.map((b) => b.h));
    d.rthLow = Math.min(...rth.map((b) => b.l));
    d.close = rth.at(-1).c;
    d.open = d.bars.find((b) => b.min === 570).o;
    d.range = d.rthHigh - d.rthLow;
    d.prev = i > 0 ? list[i - 1] : null;
  }
  // 10-day average RTH range (ADR) known before the open
  for (let i = 0; i < list.length; i++) {
    const past = list.slice(Math.max(0, i - 10), i);
    list[i].adr = past.length ? past.reduce((s, d) => s + d.range, 0) / past.length : null;
  }
  return list.filter((d) => d.prev && d.adr);
}

// Simulate one trade from bar index i (entry known at the END of bar i-1 or a limit price).
// Conservative: if stop and target inside the same bar, the stop wins.
// be (optional): { trigR | trigPts, offPts } -> once price has moved trigR x risk (or trigPts points) in favour,
// the stop moves to entry + offPts from the NEXT bar. A bar that reaches the trigger and the original stop
// counts as a stop (conservative).
export function simulate(bars, startIdx, side, entry, stop, target, exitMin, cost, be) {
  const risk = Math.abs(entry - stop);
  const origStop = stop;
  const trig = be ? entry + side * (be.trigPts ?? be.trigR * risk) : null;
  let beOn = false, beBar = null;
  let mfe = 0; // best open profit in points before the exit (worst case for a trailing drawdown)
  let mae = 0; // worst open loss in points, capped at the stop
  for (let k = startIdx; k < bars.length; k++) {
    const b = bars[k];
    if (b.min >= exitMin) return done(b.o, 'time', b);
    const fav = Math.min(side === 1 ? b.h - entry : entry - b.l, (target - entry) * side);
    mfe = Math.max(mfe, fav);
    mae = Math.max(mae, Math.min(side === 1 ? entry - b.l : b.h - entry, (entry - stop) * side > 0 ? (entry - stop) * side : 0));
    if (side === 1) {
      if (b.l <= stop) return done(Math.min(stop, b.o), beOn ? 'be' : 'stop', b);
      if (b.h >= target) return done(target, 'target', b);
    } else {
      if (b.h >= stop) return done(Math.max(stop, b.o), beOn ? 'be' : 'stop', b);
      if (b.l <= target) return done(target, 'target', b);
    }
    if (be && !beOn && (side === 1 ? b.h >= trig : b.l <= trig)) { beOn = true; beBar = b.min; stop = entry + side * (be.offPts || 0); }
  }
  return done(bars.at(-1).c, 'eod', bars.at(-1));
  function done(px, why, b) {
    const pts = (px - entry) * side - cost;
    return { side, entry, stop: origStop, finalStop: stop, target, exit: px, why, pts, r: pts / risk, risk, exitMin: b.min, beMin: beBar,
      mfeR: mfe / risk, maeR: Math.max(mae, -Math.min(0, pts)) / risk };
  }
}

export function stats(trades) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const wins = trades.filter((t) => t.pts > 0);
  const gp = wins.reduce((s, t) => s + t.pts, 0);
  const gl = -trades.filter((t) => t.pts <= 0).reduce((s, t) => s + t.pts, 0);
  const totalR = trades.reduce((s, t) => s + t.r, 0);
  let eq = 0, peak = 0, mdd = 0, eqR = 0, peakR = 0, mddR = 0, streak = 0, maxStreak = 0;
  for (const t of trades) {
    eq += t.pts; peak = Math.max(peak, eq); mdd = Math.max(mdd, peak - eq);
    eqR += t.r; peakR = Math.max(peakR, eqR); mddR = Math.max(mddR, peakR - eqR);
    streak = t.pts <= 0 ? streak + 1 : 0; maxStreak = Math.max(maxStreak, streak);
  }
  return {
    n, winRate: wins.length / n, pf: gl ? gp / gl : Infinity, totalPts: eq, avgPts: eq / n,
    totalR, expR: totalR / n, maxDDpts: mdd, maxDDR: mddR, maxLossStreak: maxStreak,
    avgRisk: trades.reduce((s, t) => s + t.risk, 0) / n,
  };
}
