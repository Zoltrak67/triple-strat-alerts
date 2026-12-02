// Check: does the backtest engine (sessions.js runDay, 5-min bars) find the same Asia / London trades
// as the live runner on the same days? Usage: node live/check5.mjs
import { loadSessions, runDay } from '../sessions.js';

const ASIA = { rS: 120, rE: 150, eS: 150, eE: 210, exit: 480, fam: 'fade', rr: 3, buf: 0.15, maxRisk: 1.2, tgt: 'rr', be: { trigR: 1, offPts: 1 }, adr: 'asia' };
const LON = { rS: 480, rE: 510, eS: 510, eE: 630, exit: 840, fam: 'fade', rr: 3, buf: 0.15, maxRisk: 1.2, tgt: 'rr', bias: 'asia', be: { trigR: 1, offPts: 1 }, adr: 'lon' };
const hm = (t) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(t * 1000));

const days = loadSessions('live/nq5.json', 5);
for (const d of days.slice(-12)) {
  const a = runDay(d, ASIA), l = runDay(d, LON);
  const f = (t, name) => (t ? `${name} ${t.side === 1 ? 'achat' : 'vente'} ${hm(t.entryT)} entrée ${t.entry.toFixed(2)} → ${t.why} ${t.r.toFixed(2)}R` : `${name} pas de trade`);
  console.log(d.date, '|', f(a, 'Asie'), '|', f(l, 'Londres'));
}
