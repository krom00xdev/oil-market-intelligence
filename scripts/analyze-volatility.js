// How noisy is oil vs. our stop/target distances? Uses ~1 year of CNBC daily bars + ~10 days of 5-min bars.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const bars = async (sym, range) => {
  const j = await (await fetch(`https://ts-api.cnbc.com/harmony/app/charts/${range}.json?symbol=${encodeURIComponent(sym)}`, { headers: { 'User-Agent': UA } })).json();
  return j.barData.priceBars.map(b => ({ t: +b.tradeTimeinMills, o: +b.open, h: +b.high, l: +b.low, c: +b.close })).filter(b => b.h > 0).sort((a, b) => a.t - b.t);
};
const med = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (n, d) => (100 * n / d).toFixed(0) + '%';

// Simulate a trade on 5-min bars: market entry at bar i open, conservative SL-first.
function sim(b, i, dir, sl, tp, spread = 0.05) {
  const e = b[i].o; const day = new Date(b[i].t).toISOString().slice(0, 10);
  for (let k = i; k < b.length && new Date(b[k].t).toISOString().slice(0, 10) === day; k++) {
    const hitSL = dir > 0 ? b[k].l <= e - sl : b[k].h >= e + sl;
    const hitTP = dir > 0 ? b[k].h >= e + tp : b[k].l <= e - tp;
    if (hitSL) return (-sl - spread) / sl;
    if (hitTP) return (tp - spread) / sl;
    var last = b[k].c;
  }
  return (dir * (last - e) - spread) / sl;
}

for (const [name, sym] of [['WTI', '@CL.1'], ['BRENT', '@LCO.1']]) {
  const d = await bars(sym, '1Y').catch(() => bars(sym, '1M'));
  const ranges = d.map(x => x.h - x.l);
  const trs = d.slice(1).map((x, i) => Math.max(x.h - x.l, Math.abs(x.h - d[i].c), Math.abs(x.l - d[i].c)));
  const atr14 = trs.slice(-14).reduce((a, b) => a + b, 0) / 14;
  const both05 = d.filter(x => x.h - x.o >= 0.5 && x.o - x.l >= 0.5).length;
  // momentum check: does yesterday's direction predict today's?
  let same = 0, n = 0;
  for (let i = 2; i < d.length; i++) { const y = Math.sign(d[i - 1].c - d[i - 2].c), t = Math.sign(d[i].c - d[i - 1].c); if (y && t) { n++; if (y === t) same++; } }
  console.log(`\n=== ${name} daily (${d.length} days) ===`);
  console.log(`median daily range $${med(ranges).toFixed(2)} | ATR14 now $${atr14.toFixed(2)} | days moving >=$0.50 BOTH ways from open: ${pct(both05, d.length)} | yesterday's direction repeats: ${pct(same, n)}`);

  // 5-min bars: random-direction trades at 06:00 UTC each weekday, compare stop settings
  const m = await bars(sym, '5D');
  const starts = []; let lastDay = '';
  m.forEach((b, i) => { const dt = new Date(b.t); const day = dt.toISOString().slice(0, 10);
    if (dt.getUTCHours() >= 6 && day !== lastDay && dt.getUTCDay() % 6) { starts.push(i); lastDay = day; } });
  for (const [label, sl, tp] of [['current fixed  SL $0.50 / TP $1.10', 0.5, 1.1], ['ATR-based SL 0.5×ATR / TP 0.75×ATR', 0.5 * atr14, 0.75 * atr14], ['ATR-based SL 0.6×ATR / TP 1.2×ATR', 0.6 * atr14, 1.2 * atr14]]) {
    const res = []; for (const i of starts) for (const dir of [1, -1]) res.push(sim(m, i, dir, sl, tp));
    const stops = res.filter(r => r <= -1).length;
    console.log(`${label.padEnd(38)} (SL $${sl.toFixed(2)}) → both directions over ${starts.length} days: stopped out ${pct(stops, res.length)}, avg ${(res.reduce((a, b) => a + b, 0) / res.length).toFixed(2)}R`);
  }
}
process.exit(0);
