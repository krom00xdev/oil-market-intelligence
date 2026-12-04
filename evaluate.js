// Step 3: close finished signals using real hourly prices and save the result.
// A signal is evaluated once its target day (UTC) is over.
import { getSupabase, fetchYahooChart } from './lib/node.js';
import { SYMBOLS, evaluateSignal, normalizeSymbol, utcDateStr } from './shared/model.js';

const supabase = getSupabase();
const MAX_AGE_DAYS = 25; // hourly history available from Yahoo with range=1mo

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

  // Download hourly bars once per symbol
  const barsBySymbol = {};
  for (const [symbol, cfg] of Object.entries(SYMBOLS)) {
    try {
      barsBySymbol[symbol] = (await fetchYahooChart(cfg.yahoo, { interval: '1h', range: '1mo' })).bars;
    } catch (err) {
      console.error(`Hourly data failed for ${symbol}:`, err.message);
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
    // Only hourly bars that START after the signal was published (no look-back fills)
    const bars = allBars.filter(b => b.t >= dayStart && b.t < dayEnd && b.t >= createdMs);

    let result = evaluateSignal(sig, bars);
    if (result.status === 'NO_DATA' && String(sig.target_date) >= cutoff) {
      // Weekend/holiday or data not out yet — leave ACTIVE only if recent and day had no trading
      const anyLater = allBars.some(b => b.t >= dayEnd);
      if (!anyLater) continue;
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
