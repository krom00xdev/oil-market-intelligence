// Compares price sources from GitHub's servers. Run via Actions → "Check price sources".
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const get = async (url) => (await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })).json();

for (const sym of ['FX:USOIL', 'FX:UKOIL', 'NYMEX:CL1!', 'ICEEUR:BRN1!']) {
  try {
    const j = await get(`https://scanner.tradingview.com/symbol?symbol=${encodeURIComponent(sym)}&fields=close,change_abs`);
    console.log(`TradingView ${sym}: ${j.close} (${j.change_abs})`);
  } catch (e) { console.log(`TradingView ${sym}: ERR ${e.message}`); }
}
for (const sym of ['@CL.1', '@LCO.1']) {
  for (const range of ['1D', '5D', '1M']) {
    try {
      const j = await get(`https://ts-api.cnbc.com/harmony/app/charts/${range}.json?symbol=${encodeURIComponent(sym)}`);
      const bars = j?.barData?.priceBars || [];
      const t = bars.map(b => b.tradeTimeinMills);
      const step = t.length > 2 ? Math.round((t.at(-1) - t.at(-2)) / 60000) : '?';
      console.log(`CNBC ${sym} ${range}: ${bars.length} bars, step ${step} min, ${new Date(t[0]).toISOString()} → ${new Date(t.at(-1)).toISOString()}, last close ${bars.at(-1)?.close}`);
    } catch (e) { console.log(`CNBC ${sym} ${range}: ERR ${e.message}`); }
  }
}
process.exit(0);
