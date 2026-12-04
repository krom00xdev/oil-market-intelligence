// Compares price sources from GitHub's servers. Run via Actions → "Check price sources".
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const get = async (url, opts = {}) => {
  const res = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  return { status: res.status, text };
};
const show = (label, v) => console.log(`${label.padEnd(45)} ${typeof v === 'string' ? v : JSON.stringify(v)}`.slice(0, 400));

// 1. TradingView scanner (same feed as the chart on the page)
for (const sym of ['TVC:USOIL', 'TVC:UKOIL', 'NYMEX:CL1!', 'ICEEUR:BRN1!', 'FX:USOIL', 'FX:UKOIL']) {
  try {
    const r = await get(`https://scanner.tradingview.com/symbol?symbol=${encodeURIComponent(sym)}&fields=close,change,change_abs,high,low,open,description,update_mode`);
    show(`TV scanner ${sym}`, `${r.status} ${r.text}`);
  } catch (e) { show(`TV scanner ${sym}`, 'ERR ' + e.message); }
}
// TradingView scanner POST (multi-symbol)
try {
  const r = await get('https://scanner.tradingview.com/global/scan', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ symbols: { tickers: ['TVC:USOIL', 'TVC:UKOIL'] }, columns: ['close', 'change', 'change_abs', 'description'] }),
  });
  show('TV scanner POST global/scan', `${r.status} ${r.text}`);
} catch (e) { show('TV scanner POST', 'ERR ' + e.message); }

// 2. Yahoo futures
for (const t of ['CL=F', 'BZ=F']) {
  try {
    const r = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?interval=60m&range=5d`);
    const j = JSON.parse(r.text).chart.result[0];
    const c = j.indicators.quote[0].close.filter(Number.isFinite);
    const v = j.indicators.quote[0].volume.filter(Number.isFinite);
    show(`Yahoo ${t}`, `price ${j.meta.regularMarketPrice} | ${j.meta.longName} | bars ${c.length} | avg vol ${Math.round(v.reduce((a, b) => a + b, 0) / v.length)}`);
  } catch (e) { show(`Yahoo ${t}`, 'ERR ' + e.message); }
}

// 3. Stooq
for (const [label, url] of [
  ['Stooq quote cb.f (Brent)', 'https://stooq.com/q/l/?s=cb.f&f=sd2t2ohlcv&h&e=csv'],
  ['Stooq quote cl.f (WTI)', 'https://stooq.com/q/l/?s=cl.f&f=sd2t2ohlcv&h&e=csv'],
  ['Stooq hourly cb.f', 'https://stooq.com/q/d/l/?s=cb.f&i=60'],
  ['Stooq daily cb.f', 'https://stooq.com/q/d/l/?s=cb.f&i=d'],
]) {
  try { const r = await get(url); show(label, `${r.status} ${r.text.replace(/\s+/g, ' ').slice(0, 250)}`); }
  catch (e) { show(label, 'ERR ' + e.message); }
}

// 4. CNBC quote API (BRN=, @LCO.1, @CL.1)
try {
  const r = await get('https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=@LCO.1|@CL.1&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json');
  show('CNBC quote @LCO.1|@CL.1', `${r.status} ${r.text.slice(0, 350)}`);
} catch (e) { show('CNBC quote', 'ERR ' + e.message); }
try {
  const r = await get('https://ts-api.cnbc.com/harmony/app/charts/1D.json?symbol=@LCO.1');
  show('CNBC chart @LCO.1 1D', `${r.status} ${r.text.slice(0, 300)}`);
} catch (e) { show('CNBC chart', 'ERR ' + e.message); }

process.exit(0);
