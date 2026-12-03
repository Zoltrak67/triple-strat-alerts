// Live runner for the three strategies: Asia fade, London fade, Strat Claude 2.
// Reads the bars saved by live/fetch.py, decides what is new since the last run, and posts to Discord
// with the same layout as the earlier ClaudoBot messages (mention, flags, one chart image per trade).
// Usage (from backtest/):
//   node live/run.js                              dry-run: prints the messages and writes the charts, posts nothing
//   node live/run.js --post                       posts new alerts to the Discord webhook (env DISCORD_WEBHOOK)
//   node live/run.js --now=2026-12-01T01:50:00Z   replay as if it were that instant (never saves state)
// Already-sent alerts are kept in live/state.json so each one is posted once.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runDay } from '../sessions.js';
import { simulate } from '../engine.js';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const POST = !!args.post;
const NOW = args.now ? Date.parse(args.now) / 1000 : Date.now() / 1000;
const RISK_USD = 500;
const MENTION = process.env.DISCORD_MENTION ? `<@${process.env.DISCORD_MENTION}>` : '';
const WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const STATE_FILE = 'live/state.json';
const DISCLAIMER = '_Pas un conseil en investissement._';

// same parameters as engine.js / sessions.js (time axis: minutes since 18:00 ET)
const ASIA = { name: 'Asie', flag: '🇯🇵', rS: 120, rE: 150, eS: 150, eE: 210, exit: 480, fam: 'fade', rr: 3, buf: 0.15, maxRisk: 1.2, be: { trigR: 1, offPts: 1 }, adr: 'asia' };
const LON = { name: 'Londres', flag: '🇬🇧', rS: 480, rE: 510, eS: 510, eE: 630, exit: 840, fam: 'fade', rr: 3, buf: 0.15, maxRisk: 1.2, bias: 'asia', be: { trigR: 1, offPts: 1 }, adr: 'lon' };

const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
const parts = (t) => Object.fromEntries(etFmt.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
const parisParts = (t) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
const hm = (t) => { const p = parisParts(t); return `${p.hour}h${p.minute}`; };
const hmNY = (t) => { const p = parts(t); return `${p.hour}h${p.minute}`; };
const usd = (x) => (x < 0 ? '−' : '+') + Math.round(Math.abs(x)).toLocaleString('fr-FR').replace(/ | /g, ' ') + ' $';
const px = (x) => x.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/ | /g, ' ');
const contracts = (riskPts) => Math.max(0, Math.floor(RISK_USD / (riskPts * 2)));
const rng = (bars, a, b) => { const s = bars.filter((x) => x.min >= a && x.min < b); return s.length ? { hi: Math.max(...s.map((x) => x.h)), lo: Math.min(...s.map((x) => x.l)) } : null; };
// alerts about a signal older than 30 min are catch-ups: say so, so nobody enters late by mistake
const late = (t) => (NOW - t > 1800 ? '📋 **Rattrapage** (signal déjà passé, ne pas entrer maintenant) · ' : '');
const rr = (x) => (x >= 0 ? '+' : '') + x.toFixed(2).replace('.', ',');
const sideWord = (s) => (s === 1 ? '🔺 **Achat**' : '🔻 **Vente**');

// ---------- NQ 15-min bars, grouped by trading day (18:00 ET belongs to the next date) ----------
// Asia and London are defined on 5-minute candles (6 candles for each 30-min range), so we group 5-min bars.
function groupBars(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const map = new Map();
  for (const [t, o, h, l, c] of raw) {
    const p = parts(t + 6 * 3600), q = parts(t);
    const m = ((Number(q.hour) % 24) * 60 + Number(q.minute) - 1080 + 1440) % 1440;
    const date = `${p.year}-${p.month}-${p.day}`;
    if (!map.has(date)) map.set(date, { date, wd: p.weekday, bars: [] });
    map.get(date).bars.push({ t, o, h, l, c, min: m });
  }
  const days = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  // ADR of the 10 previous complete days, same rule as sessions.js
  const complete = days.filter((d) => d.bars.length > 150 && d.bars[0].min <= 10 && WEEK.includes(d.wd));
  for (const d of days) {
    const prev = complete.filter((x) => x.date < d.date).slice(-10);
    const avg = (f) => { const v = prev.map(f).filter(Boolean); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
    d.asiaAdr = avg((x) => { const r = rng(x.bars, 120, 360); return r && r.hi - r.lo; });
    d.lonAdr = avg((x) => { const r = rng(x.bars, 480, 660); return r && r.hi - r.lo; });
  }
  return days;
}

// ---------- Asia / London: status on the bars already closed ----------
function sessionStatus(day, cfg, nowT) {
  const adr = cfg.adr === 'lon' ? day.lonAdr : day.asiaAdr;
  if (!adr) return { status: 'none' };
  const closed = day.bars.filter((b) => b.t + 300 <= nowT);
  const last = closed.at(-1);
  if (!last || last.min < cfg.rE) return { status: 'wait' };
  const rb = rng(closed, cfg.rS, cfg.rE);
  if (!rb) return { status: 'wait' };
  const { hi, lo } = rb;
  let bias = 0;
  if (cfg.bias === 'asia') {
    const a0 = closed.find((b) => b.min >= 120), a1 = closed.find((b) => b.min >= 360);
    if (!a0 || !a1) return { status: 'wait' };
    bias = Math.sign(a1.o - a0.o);
  }
  let swHi = -Infinity, swLo = Infinity, brokeUp = false, brokeDn = false;
  for (const b of closed) {
    if (b.min < cfg.rE) continue;
    if (b.min >= cfg.eE) break;
    swHi = Math.max(swHi, b.h); swLo = Math.min(swLo, b.l);
    if (b.h > hi) brokeUp = true;
    if (b.l < lo) brokeDn = true;
    if (b.min < cfg.eS) continue;
    let side = 0, stop;
    if (brokeUp && b.c < hi && b.c < b.o) { side = -1; stop = swHi + cfg.buf * adr; }
    else if (brokeDn && b.c > lo && b.c > b.o) { side = 1; stop = swLo - cfg.buf * adr; }
    if (!side || (bias && side !== bias)) continue;
    const risk = Math.abs(b.c - stop);
    if (risk > cfg.maxRisk * adr) return { status: 'none' };
    return { status: 'signal', t: b.t, side, entry: b.c, stop, target: b.c + side * cfg.rr * risk, risk, hi, lo, adr };
  }
  if (last.min < cfg.eE) {
    const near = 0.15 * adr;
    if (last.h >= hi - near || last.l <= lo + near) {
      return { status: 'approach', t: last.t, side: last.h >= hi - near ? -1 : 1, hi, lo };
    }
  }
  return { status: 'wait' };
}

// ---------- Strat Claude 2 (2-min bars, same rules as live/sim-day.js) ----------
function strat2Status(nowT) {
  const bars = JSON.parse(readFileSync('live/nq3.json', 'utf8').replace(/^﻿/, '')).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
  const byDay = new Map();
  for (const b of bars) {
    const p = parts(b.t), key = `${p.year}-${p.month}-${p.day}`;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push({ ...b, min: (Number(p.hour) % 24) * 60 + Number(p.minute), wd: p.weekday });
  }
  const keys = [...byDay.keys()].sort();
  const rth = (k) => byDay.get(k).filter((b) => b.min >= 570 && b.min < 960);
  const info = keys.map((k) => { const r = rth(k); if (!r.length) return null; return { k, wd: byDay.get(k)[0].wd, hi: Math.max(...r.map((b) => b.h)), lo: Math.min(...r.map((b) => b.l)), open: r[0].o, close: r.at(-1).c }; }).filter(Boolean);
  const todayKey = (() => { const p = parts(nowT + 6 * 3600); return `${p.year}-${p.month}-${p.day}`; })();
  const today = info.find((x) => x.k === todayKey);
  if (!today || !WEEK.includes(today.wd) || today.wd === 'Mon') return { status: 'none' };
  const prevDays = info.filter((x) => x.k < todayKey);
  const adr10 = prevDays.slice(-10).reduce((s, x) => s + (x.hi - x.lo), 0) / Math.max(1, prevDays.slice(-10).length);
  const adr20 = prevDays.slice(-20).reduce((s, x) => s + (x.hi - x.lo), 0) / Math.max(1, prevDays.slice(-20).length);
  const gap = today.open - prevDays.at(-1).close;
  if (adr10 >= 1.1 * adr20) return { status: 'none' };
  const dayBars = byDay.get(todayKey).filter((b) => b.t + 180 <= nowT);
  // first 6 minutes = the two first 3-min candles (09h30 and 09h33 NY); the decision is at the close of the second one (09h36)
  const first6 = dayBars.filter((b) => b.min >= 570 && b.min < 576);
  if (first6.length < 2 || !dayBars.some((b) => b.min >= 576)) return { status: 'wait' };
  const r6 = { hi: Math.max(...first6.map((b) => b.h)), lo: Math.min(...first6.map((b) => b.l)) };
  const mom = first6.at(-1).c - today.open;
  const big = Math.abs(gap) >= 0.25 * adr10;
  const gapDir = gap >= 0 ? 1 : -1;
  if (Math.abs(mom) < 0.05 * adr10) return { status: 'none' };
  if (big) return { status: 'none' };
  const side = Math.sign(mom);
  const entry = first6.at(-1).c, stop = (r6.hi + r6.lo) / 2, risk = Math.abs(entry - stop);
  if (risk > 0.3 * adr10 || risk < 3) return { status: 'none' };
  return { status: 'signal', t: first6.at(-1).t + 180, side, entry, stop, target: entry + side * 3 * risk, risk, dayBars, first6 };
}

// ---------- chart images ----------
function renderChart(key, spec) {
  mkdirSync('live/charts', { recursive: true });
  const safe = key.replace(/[^A-Za-z0-9_-]/g, '_');
  const specPath = `live/charts/${safe}.json`, png = `live/charts/${safe}.png`;
  writeFileSync(specPath, JSON.stringify(spec));
  execFileSync('python', ['live/chart.py', specPath, png], { stdio: 'pipe' });
  return { path: png, name: `${safe}.png` };
}
const toBars = (bs) => bs.map((b) => [b.t, b.o, b.h, b.l, b.c]);

// ---------- Discord state ----------
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, '')) : { sent: {} };
const outbox = [];
function queue(key, text, charts = []) {
  if (state.sent[key]) return;
  state.sent[key] = true;
  const prefix = args.test ? `🧪 **TEST · rejeu du 1er décembre, aucun vrai trade** — ` : '';
  outbox.push({ key, text: prefix + text, files: charts.map((c, i) => renderChart(`${key}-${i}`, c)) });
}

// ---------- main ----------
const days = groupBars('live/nq5.json');
const todayKey = (() => { const p = parts(NOW + 6 * 3600); return `${p.year}-${p.month}-${p.day}`; })();
const today = days.find((d) => d.date === todayKey);

if (today) {
  for (const cfg of [ASIA, LON]) {
    const s = sessionStatus(today, cfg, NOW);
    console.log(`[${cfg.name}] statut: ${s.status} · bougies du jour: ${today.bars.length} · ADR: ${cfg.adr === 'lon' ? today.lonAdr : today.asiaAdr}`);
    const sideTxt = s.side === -1 ? 'bord haut' : 'bord bas';
    if (s.status === 'approach') {
      const hint = s.side === -1 ? 'un rejet sous le haut ferait entrer en **vente**' : 'un rejet au-dessus du bas ferait entrer en **achat**';
      queue(`${todayKey}-${cfg.name}-approach-${s.t}`,
        `${MENTION} ${late(s.t)}⚠️ **Trade qui approche** · ${cfg.flag} ${cfg.name} (fade)\n⏳ Range ${cfg.name === 'Asie' ? '20h00–20h30' : '02h00–02h30'} NY tracé : haut ${px(s.hi)}, bas ${px(s.lo)}.\n👀 Le prix touche le ${sideTxt} du range. Surveiller : ${hint}.\n${DISCLAIMER}`);
    }
    if (s.status === 'signal') {
      const c = contracts(s.risk);
      const entryBar = today.bars.find((b) => b.t === s.t);
      const barsWin = today.bars.filter((b) => b.min >= cfg.rS - 60 && b.min <= cfg.exit && b.t + 900 <= NOW);
      const chart = {
        title: `${cfg.name} · ${s.side === 1 ? 'achat' : 'vente'} à ${hm(s.t + 300)} Paris`,
        subtitle: `${c} MNQ · ${RISK_USD} $ de risque · bougies 5 min`,
        bars: toBars(barsWin),
        xmin: today.bars[0].t + (cfg.rS - 60 - today.bars[0].min) * 60,
        lines: [[s.hi, 'haut range', '#9ba1b0', ':'], [s.lo, 'bas range', '#9ba1b0', ':'], [s.entry, 'entrée', '#e8eaf2', '-'], [s.stop, 'stop', '#ef7c68', '--'], [s.target, 'objectif 3R', '#5fcf8f', '--']],
        arrows: [[s.t, s.side]],
      };
      queue(`${todayKey}-${cfg.name}-signal-${s.t}`,
        `${MENTION} ${late(s.t)}🚨 **Rentre maintenant** · ${cfg.flag} ${cfg.name} (fade)\n${sideWord(s.side)} à ${hm(s.t + 300)} Paris (signal à ${hm(s.t)}, entrée à la bougie suivante) · entrée ≈ ${px(s.entry)}\n🛑 Stop ${px(s.stop)} · 🎯 Objectif ${px(s.target)} (3R) · ${c} MNQ pour ${RISK_USD} $ de risque\n${DISCLAIMER}`, [chart]);
    }
  }
}

const s2 = strat2Status(NOW);
if (s2.status === 'signal') {
  const c = contracts(s2.risk);
  const chart = {
    title: `Strat Claude 2 · ${s2.side === 1 ? 'achat' : 'vente'} à ${hm(s2.t)} Paris`,
    subtitle: `${c} MNQ · ${RISK_USD} $ de risque · bougies 3 min`,
    bars: toBars(s2.dayBars.filter((b) => b.min >= 570 && b.min <= 660)),
    lines: [[s2.entry, 'entrée', '#e8eaf2', '-'], [s2.stop, 'stop', '#ef7c68', '--'], [s2.target, 'objectif 3R', '#5fcf8f', '--']],
    arrows: [[s2.t, s2.side]],
  };
  queue(`${todayKey}-Strat2-signal-${s2.t}`,
    `${MENTION} ${late(s2.t)}🚨 **Rentre maintenant** · 🇺🇸 Strat Claude 2\n${sideWord(s2.side)} à ${hm(s2.t)} Paris · entrée ≈ ${px(s2.entry)}\n🛑 Stop ${px(s2.stop)} · 🎯 Objectif ${px(s2.target)} (3R) · ${c} MNQ pour ${RISK_USD} $ de risque\n${DISCLAIMER}`, [chart]);
}

// ---------- daily recap: once per day, after 22h15 Paris, for the trading day that is ending ----------
const pp = parisParts(NOW);
const ppH = Number(pp.hour) % 24;
const afterRecap = ppH > 22 || (ppH === 22 && Number(pp.minute) >= 15);
if (afterRecap && today) {
  const lines = [], charts = [];
  let total = 0;
  for (const cfg of [ASIA, LON]) {
    const t = runDay(today, cfg);
    if (!t) { lines.push(`${cfg.flag} **${cfg.name}** : pas de trade`); continue; }
    const c = contracts(t.risk), pnl = t.r * c * 2 * t.risk;
    total += pnl;
    const res = t.why === 'target' ? 'objectif atteint' : t.why === 'stop' ? 'stop' : t.why === 'be' ? 'break-even' : 'sortie à l’heure';
    lines.push(`${cfg.flag} **${cfg.name}** : ${t.side === 1 ? 'achat' : 'vente'} ${hm(t.entryT)} Paris · ${c} MNQ · ${res} → **${usd(pnl)}** (${rr(t.r)} R)`);
    const win = today.bars.filter((b) => b.min >= cfg.rS - 60 && b.min <= cfg.exit);
    charts.push({
      title: `${cfg.name} · ${t.side === 1 ? 'achat' : 'vente'} ${hm(t.entryT)} Paris · ${usd(pnl)}`,
      subtitle: `${c} MNQ · ${RISK_USD} $ de risque · ${res}`,
      bars: toBars(win),
      lines: [[t.hi, 'haut range', '#9ba1b0', ':'], [t.lo, 'bas range', '#9ba1b0', ':'], [t.entry, 'entrée', '#e8eaf2', '-'], [t.stop, 'stop', '#ef7c68', '--'], [t.target, 'objectif', '#5fcf8f', '--']],
      arrows: [[t.entryT, t.side]],
    });
  }
  if (s2.status === 'signal') {
    const c = contracts(s2.risk);
    const tr = simulate(s2.dayBars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, min: b.min, end: b.min + 3 })), s2.dayBars.findIndex((b) => b.min >= 576), s2.side, s2.entry, s2.stop, s2.target, 975, 0.75, { trigR: 0, offPts: 2, trigPts: 20 });
    const pnl = tr.r * c * 2 * s2.risk;
    total += pnl;
    const res = tr.why === 'target' ? 'objectif atteint' : tr.why === 'stop' ? 'stop' : tr.why === 'be' ? 'break-even' : 'sortie à l’heure';
    lines.push(`🇺🇸 **Strat Claude 2** : ${s2.side === 1 ? 'achat' : 'vente'} ${hm(s2.t)} Paris · ${c} MNQ · ${res} → **${usd(pnl)}** (${rr(tr.r)} R)`);
    charts.push({
      title: `Strat Claude 2 · ${s2.side === 1 ? 'achat' : 'vente'} ${hm(s2.t)} Paris · ${usd(pnl)}`,
      subtitle: `${c} MNQ · ${RISK_USD} $ de risque · ${res} · bougies 3 min`,
      bars: toBars(s2.dayBars.filter((b) => b.min >= 570 && b.min <= 975)),
      lines: [[s2.entry, 'entrée', '#e8eaf2', '-'], [s2.stop, 'stop', '#ef7c68', '--'], [s2.target, 'objectif', '#5fcf8f', '--']],
      arrows: [[s2.t, s2.side]],
    });
  } else lines.push('🇺🇸 **Strat Claude 2** : pas de trade');
  queue(`${todayKey}-recap`,
    `${MENTION} 📊 **Récap Triple Strat · ${todayKey}**\n${lines.join('\n')}\n💰 **Total : ${usd(total)}** · 500 $ de risque par trade\n${DISCLAIMER}`, charts);
}

// ---------- output and posting ----------
console.log(`${POST ? 'POST' : 'DRY-RUN'} · maintenant ${new Date(NOW * 1000).toISOString()} · ${outbox.length} message(s)`);
for (const m of outbox) console.log(`---\n${m.text}\nimages: ${m.files.map((f) => f.path).join(', ') || 'aucune'}`);
if (!outbox.length) console.log('Rien de nouveau.');

if (POST && outbox.length) {
  const hook = process.env.DISCORD_WEBHOOK;
  if (!hook) throw new Error('DISCORD_WEBHOOK manquant');
  for (const m of outbox) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify({ content: m.text }));
    m.files.forEach((f, i) => form.append(`files[${i}]`, new Blob([readFileSync(f.path)], { type: 'image/png' }), f.name));
    const r = await fetch(hook, { method: 'POST', body: form });
    if (!r.ok) { console.error('échec envoi', r.status); delete state.sent[m.key]; }
  }
}
if (!args.now) writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
