// Step 1: store the latest WTI & Brent prices in oil_prices.
// Main source: TradingView (FX:USOIL / FX:UKOIL) — the same prices you see on the chart and at CFD brokers.
// Backups: CNBC front-month futures; Yahoo CL=F for WTI only.
import { getSupabase, fetchTradingViewQuote, fetchCnbcBars, fetchYahooChart } from './lib/node.js';
import { SYMBOLS } from './shared/model.js';

const supabase = getSupabase();

async function getQuote(symbol, cfg) {
  try {
    const q = await fetchTradingViewQuote(cfg.quote);
    return { ...q, source: `tradingview:${cfg.quote}` };
  } catch (err) { console.warn(err.message); }

  try {
    const bars = await fetchCnbcBars(cfg.bars, '1D');
    return { price: bars.at(-1).c, change: null, source: `cnbc:${cfg.bars}` };
  } catch (err) { console.warn(err.message); }

  if (cfg.yahoo) {
    const { price } = await fetchYahooChart(cfg.yahoo, { interval: '1d', range: '5d' });
    if (Number.isFinite(price)) return { price, change: null, source: `yahoo:${cfg.yahoo}` };
  }
  throw new Error('all sources failed');
}

async function run() {
  let ok = 0;
  for (const [symbol, cfg] of Object.entries(SYMBOLS)) {
    try {
      const q = await getQuote(symbol, cfg);
      const { error } = await supabase.from('oil_prices').insert({
        symbol,
        price: Number(q.price.toFixed(2)),
        change_24h: q.change === null ? null : Number(q.change.toFixed(2)),
        source: q.source,
      });
      if (error) throw new Error(error.message);
      console.log(`${symbol}: $${q.price.toFixed(2)} (${q.change === null ? 'n/a' : (q.change >= 0 ? '+' : '') + q.change.toFixed(2)}) via ${q.source}`);
      ok++;
    } catch (err) {
      // Never write a made-up price. Skip and let the site show the last real one.
      console.error(`Price fetch failed for ${symbol}:`, err.message);
    }
  }
  if (ok === 0) process.exitCode = 1;
}

run()
  .then(() => process.exit())
  .catch(err => { console.error(err); process.exit(1); });
