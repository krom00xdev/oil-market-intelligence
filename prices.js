// Step 1: store the latest WTI & Brent prices in oil_prices.
// Source: Yahoo Finance front-month futures (CL=F, BZ=F). No API key needed.
import { getSupabase, fetchYahooChart } from './lib/node.js';
import { SYMBOLS } from './shared/model.js';

const supabase = getSupabase();

async function run() {
  let ok = 0;
  for (const [symbol, cfg] of Object.entries(SYMBOLS)) {
    try {
      const { price, bars } = await fetchYahooChart(cfg.yahoo, { interval: '1d', range: '5d' });
      const last = Number.isFinite(price) ? price : bars.at(-1)?.c;
      if (!Number.isFinite(last)) throw new Error('No price in response');

      // Previous daily close = the bar before the current session
      const prevBar = bars.length >= 2 ? bars.at(-2) : null;
      const change = prevBar ? last - prevBar.c : null;

      const { error } = await supabase.from('oil_prices').insert({
        symbol,
        price: Number(last.toFixed(2)),
        change_24h: change === null ? null : Number(change.toFixed(2)),
        source: `yahoo:${cfg.yahoo}`,
      });
      if (error) throw new Error(error.message);
      console.log(`${symbol}: $${last.toFixed(2)} (${change >= 0 ? '+' : ''}${change?.toFixed(2)})`);
      ok++;
    } catch (err) {
      // Never write a made-up price. Skip and let the site show the last real one.
      console.error(`Price fetch failed for ${symbol}:`, err.message);
    }
  }
  if (ok === 0) {
    console.error('No prices stored this run.');
    process.exitCode = 1;
  }
}

run()
  .then(() => process.exit())
  .catch(err => { console.error(err); process.exit(1); });
