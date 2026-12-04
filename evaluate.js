// Step 3: close finished signals using real hourly prices and save the result.
// A signal is evaluated once its target day (UTC) is over.
import { getSupabase, fetchYahooChart, fetchCnbcBars } from './lib/node.js';
import { SYMBOLS, evaluateSignal, normalizeSymbol, utcDateStr } from './shared/model.js';

const supabase = getSupabase();
const MAX_AGE_DAYS = 9; // CNBC 5D range = 5-minute bars for about the last 10 days

async function run() {
  const today = utcDateStr();
  const { data: open, error } = await supabase
    .from('trade_signals')
    .select('*')
    .eq('status', 'ACTIVE')
    .lt('target_date', today)
    .order('target_date', { ascending: true });

  if (error) { console.error('Could not load open signals:', error.message); process.exit(1); }
  if (!open?.length) { console.log('No signals to evaluate.'); return; }

  // Download intraday bars once per symbol: CNBC 5-minute bars, Yahoo hourly as WTI backup
  const barsBySymbol = {};
  for (const [symbol, cfg] of Object.entries(SYMBOLS)) {
    try {
      barsBySymbol[symbol] = await fetchCnbcBars(cfg.bars, '5D');
      console.log(`${symbol}: ${barsBySymbol[symbol].length} five-minute bars from CNBC`);
    } catch (err) {
      console.warn(`CNBC bars failed for ${symbol}:`, err.message);
      if (cfg.yahoo) {
        try { barsBySymbol[symbol] = (await fetchYahooChart(cfg.yahoo, { interval: '1h', range: '1mo' })).bars; }
        catch (e) { console.error(`Yahoo bars failed for ${symbol}:`, e.message); }
      }
    }
  }

  const cutoff = utcDateStr(new Date(Date.now() - MAX_AGE_DAYS * 86400000));

  for (const sig of open) {
    const symbol = normalizeSymbol(sig.symbol);
    const allBars = symbol ? barsBySymbol[symbol] : null;
    if (!allBars) continue; // try again next run

    const dayStart = Date.parse(`${sig.target_date}T00:00:00Z`);
    const dayEnd = dayStart + 86400000;
    const createdMs = sig.created_at ? Date.parse(sig.created_at) : dayStart;
    // Only bars that START after the signal was published (no look-back fills)
    const bars = allBars.filter(b => b.t >= dayStart && b.t < dayEnd && b.t >= createdMs);

    let result = evaluateSignal(sig, bars);
    if (result.status === 'NO_DATA') {
      // Bars don't reach back that far yet (or the day had no trading): wait while recent
      const coversDay = allBars[0]?.t <= dayStart;
      const anyLater = allBars.some(b => b.t >= dayEnd);
      if (String(sig.target_date) >= cutoff && (!coversDay || !anyLater)) continue;
    }

    const { error: upErr } = await supabase
      .from('trade_signals')
      .update({
        status: result.status,
        filled_at: result.filledAt ? new Date(result.filledAt).toISOString() : null,
        exit_price: result.exitPrice === null ? null : Number(Number(result.exitPrice).toFixed(2)),
        pnl_r: Number(result.pnlR.toFixed(3)),
        closed_at: new Date().toISOString(),
        outcome_note: result.note,
      })
      .eq('id', sig.id);

    if (upErr) console.error(`Update failed for signal ${sig.id}:`, upErr.message);
    else console.log(`${sig.target_date} ${symbol} ${sig.action} → ${result.status} (${result.pnlR.toFixed(2)}R) ${result.note}`);
  }
}

run()
  .then(() => process.exit())
  .catch(err => { console.error(err); process.exit(1); });
