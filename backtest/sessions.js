// Asia / London session strategies on NQ (5-min ETH bars from fetch-bars.js).
// Time axis: m = minutes since 18:00 ET (globex open). Asia 20:00 ET = 120, midnight = 360,
// London 02:00 ET = 480, 05:00 = 660, 08:00 = 840, 09:30 = 930.
import { readFileSync } from 'node:fs';
import { simulate, stats } from './engine.js';

const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
const pfmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' });

export function loadSessions(file, barMin = 5) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const map = new Map();
  for (const [t, o, h, l, c] of raw) {
    // trading day = ET calendar date of (t + 6h): 18:00 ET belongs to the next date
    const p = Object.fromEntries(fmt.formatToParts(new Date((t + 6 * 3600) * 1000)).map((x) => [x.type, x.value]));
    const q = Object.fromEntries(fmt.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
    const et = (Number(q.hour) % 24) * 60 + Number(q.minute);
    const m = (et - 1080 + 1440) % 1440;
    const date = `${p.year}-${p.month}-${p.day}`;
    if (!map.has(date)) map.set(date, { date, wd: p.weekday, bars: [] });
    map.get(date).bars.push({ t, o, h, l, c, min: m, end: m + barMin, et });
  }
  const list = [...map.values()].filter((d) => d.bars.length > 150 * (5 / barMin) && d.bars[0].min <= 10 && ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(d.wd));
  for (const d of list) {
    const seg = (a, b) => d.bars.filter((x) => x.min >= a && x.min < b);
    const hl = (bs) => (bs.length ? { hi: Math.max(...bs.map((x) => x.h)), lo: Math.min(...bs.map((x) => x.l)) } : null);
    d.asia = hl(seg(120, 360)); // 20:00-00:00 ET
    d.lon = hl(seg(480, 660)); // 02:00-05:00 ET
    d.asiaFull = hl(seg(0, 480));
  }
  for (let i = 0; i < list.length; i++) {
    const past = list.slice(Math.max(0, i - 10), i);
    const avg = (f) => (past.length ? past.reduce((s, x) => s + f(x), 0) / past.length : null);
    list[i].asiaAdr = avg((x) => x.asia.hi - x.asia.lo);
    list[i].lonAdr = avg((x) => x.lon.hi - x.lon.lo);
  }
  return list.filter((d) => d.asiaAdr && d.asia && d.lon);
}

export const paris = (t) => pfmt.format(new Date(t * 1000));

// cfg: { rS, rE, eS, eE, exit, fam: 'fade'|'break', rr, buf (x adr), maxRisk (x adr), minRisk (x adr), adr: 'asia'|'lon',
//        tgt: 'rr'|'opp' (fade only: opposite side of the range, capped by rr), be: {trigR, offPts}|null, cost }
export function runDay(d, cfg) {
  const adr = cfg.adr === 'lon' ? d.lonAdr : d.asiaAdr;
  const rb = d.bars.filter((b) => b.min >= cfg.rS && b.min < cfg.rE);
  if (rb.length < 2) return null;
  const hi = Math.max(...rb.map((b) => b.h)), lo = Math.min(...rb.map((b) => b.l));
  if (cfg.minRange && hi - lo < cfg.minRange * adr) return null;
  if (cfg.maxRange && hi - lo > cfg.maxRange * adr) return null;
  const bars = d.bars;
  // bias: direction of the Asia session (20:00 -> 00:00 ET open to open); signals against it are skipped
  let bias = 0;
  if (cfg.bias === 'asia') {
    const a0 = bars.find((b) => b.min >= 120), a1 = bars.find((b) => b.min >= 360);
    if (!a0 || !a1) return null;
    bias = Math.sign(a1.o - a0.o);
    if (cfg.minBias && Math.abs(a1.o - a0.o) < cfg.minBias * adr) return null;
  }
  if (cfg.fam === 'open') { // enter at the open of the first bar of the window, in the bias direction
    const i = bars.findIndex((b) => b.min >= cfg.eS);
    if (i < 1 || !bias) return null;
    const entry = bars[i].o, side = bias, risk = cfg.buf * adr, stop = entry - side * risk;
    const tr = simulate(bars, i, side, entry, stop, entry + side * cfg.rr * risk, cfg.exit, cfg.cost ?? 0.75, cfg.be || null);
    return { ...tr, d: d.date, wd: d.wd, entryT: bars[i].t, entryMin: bars[i].min, hi, lo };
  }
  let swHi = -Infinity, swLo = Infinity, brokeUp = false, brokeDn = false;
  for (let i = 0; i < bars.length - 1; i++) {
    const b = bars[i];
    if (b.min < cfg.rE) continue;
    if (b.min >= cfg.eE) break;
    swHi = Math.max(swHi, b.h); swLo = Math.min(swLo, b.l);
    if (b.h > hi) brokeUp = true;
    if (b.l < lo) brokeDn = true;
    if (b.min < cfg.eS) continue;
    let side = 0, entry = b.c, stop;
    if (cfg.fam === 'fade') {
      if (brokeUp && b.c < hi && b.c < b.o) { side = -1; stop = swHi + cfg.buf * adr; }
      else if (brokeDn && b.c > lo && b.c > b.o) { side = 1; stop = swLo - cfg.buf * adr; }
    } else {
      if (b.c > hi && b.c > b.o) { side = 1; stop = (cfg.stopAt === 'mid' ? (hi + lo) / 2 : lo) - cfg.buf * adr; }
      else if (b.c < lo && b.c < b.o) { side = -1; stop = (cfg.stopAt === 'mid' ? (hi + lo) / 2 : hi) + cfg.buf * adr; }
    }
    if (!side) continue;
    if (bias && side !== bias) continue; // against the Asia direction: keep waiting
    const risk = Math.abs(entry - stop);
    if (risk > cfg.maxRisk * adr || risk < (cfg.minRisk ?? 0) * adr) return null; // first signal only
    let target = entry + side * cfg.rr * risk;
    if (cfg.fam === 'fade' && cfg.tgt === 'opp') {
      const opp = side === 1 ? hi : lo; // other side of the range
      target = side === 1 ? Math.min(target, Math.max(opp, entry + risk)) : Math.max(target, Math.min(opp, entry - risk));
    }
    const tr = simulate(bars, i + 1, side, entry, stop, target, cfg.exit, cfg.cost ?? 0.75, cfg.be || null);
    return { ...tr, d: d.date, wd: d.wd, entryT: bars[i + 1].t, entryMin: bars[i + 1].min, hi, lo };
  }
  return null;
}

export function run(days, cfg) {
  const trades = [];
  for (const d of days) { const t = runDay(d, cfg); if (t) trades.push(t); }
  return { trades, s: stats(trades) };
}
