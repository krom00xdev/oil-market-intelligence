// Step 4: create at most ONE signal per symbol per day (UTC).
import { GoogleGenAI } from '@google/genai';
import { getSupabase, sleep, withTimeout, fetchCnbcBars } from './lib/node.js';
import { CHALLENGE, SYMBOLS, simulateEquity, utcDateStr, windowStart } from './shared/model.js';

const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
if (!geminiKey) {
  console.error('Missing GEMINI_API_KEY (or GOOGLE_API_KEY).');
  process.exit(1);
}

const supabase = getSupabase();
const ai = new GoogleGenAI({ apiKey: geminiKey });
const SIGNAL_MODELS = (process.env.GEMINI_SIGNAL_MODELS || 'gemini-3.8-flash,gemini-3.5-flash-lite')
  .split(',').map(s => s.trim()).filter(Boolean);
// Barrels per 1.00 lot at your broker (often 100 or 1000 for USOIL/UKOIL CFDs)
const LOT_SIZE_BBL = Number(process.env.LOT_SIZE_BBL || 1000);
const MAX_PRICE_AGE_HOURS = 6;
const MIN_SENTIMENT_FOR_FALLBACK = 0.15;
// Signals are made once per weekday, in the morning before Europe opens (UTC hours)
const SIGNAL_WINDOW_UTC = [4, 10];
// DRY_RUN=1: ignore the time window / existing signals and print instead of saving
const DRY_RUN = process.env.DRY_RUN === '1';

async function generateWithRetry(prompt, maxRetries = 2) {
  for (const model of SIGNAL_MODELS) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const response = await withTimeout(ai.models.generateContent({ model, contents: prompt }), 90000, `Gemini ${model}`);
        if (response?.text) return { text: response.text, model };
      } catch (err) {
        const msg = String(err?.message || err || '');
        const transient = [503, 429].includes(err?.status) || /503|429|UNAVAILABLE|high demand|timed out/.test(msg);
        console.warn(`[${model}] attempt ${attempt}/${maxRetries} failed: ${msg}`);
        if (transient && attempt < maxRetries) { await sleep(1500 * 2 ** (attempt - 1)); continue; }
        break;
      }
    }
  }
  return null;
}

// ---------- Market context (price action the model must see) ----------
// Daily bars (about 1 year) from CNBC front-month futures
async function marketContext(symbol, price) {
  const daily = await fetchCnbcBars(SYMBOLS[symbol].bars, '1M');
  const d = daily.slice(-30);
  const tr = d.slice(1).map((x, i) => Math.max(x.h - x.l, Math.abs(x.h - d[i].c), Math.abs(x.l - d[i].c)));
  const atr14 = tr.slice(-14).reduce((a, b) => a + b, 0) / 14;
  const closes = d.map(x => x.c);
  const sma = (n) => closes.slice(-n).reduce((a, b) => a + b, 0) / n;
  const last = closes.at(-1);
  const hi20 = Math.max(...d.slice(-20).map(x => x.h));
  const lo20 = Math.min(...d.slice(-20).map(x => x.l));
  return {
    price, atr14, sma5: sma(5), sma20: sma(20), hi20, lo20,
    lastClose: last,
    change1d: last - closes.at(-2),
    change5d: last - closes.at(-6),
    sinceClose: price - last,
    recent: d.slice(-7).map(x => `${new Date(x.t).toISOString().slice(5, 10)} O${x.o.toFixed(2)} H${x.h.toFixed(2)} L${x.l.toFixed(2)} C${x.c.toFixed(2)}`),
  };
}

function describeContext(symbol, c) {
  const pos = c.hi20 > c.lo20 ? ((c.price - c.lo20) / (c.hi20 - c.lo20)) * 100 : 50;
  return `${symbol}: now $${c.price.toFixed(2)} (${c.sinceClose >= 0 ? '+' : ''}${c.sinceClose.toFixed(2)} since last daily close)
  Last close ${c.lastClose.toFixed(2)} | 1-day ${c.change1d >= 0 ? '+' : ''}${c.change1d.toFixed(2)} | 5-day ${c.change5d >= 0 ? '+' : ''}${c.change5d.toFixed(2)}
  5-day avg ${c.sma5.toFixed(2)} | 20-day avg ${c.sma20.toFixed(2)} | 20-day range ${c.lo20.toFixed(2)}–${c.hi20.toFixed(2)} (now at ${pos.toFixed(0)}% of range)
  Average daily range (ATR14): $${c.atr14.toFixed(2)}
  Last 7 daily bars: ${c.recent.join(' | ')}`;
}

// ---------- Levels are set by code, sized to volatility ----------
// Backtest (Dec 2026): a fixed $0.50 stop was hit 71% of the time regardless of direction;
// 0.6×ATR stop / 1.2×ATR target (2R) was hit 21–29% and breaks even on random direction.
const SL_ATR = Number(process.env.SL_ATR || 0.6);
const TP_ATR = Number(process.env.TP_ATR || 1.2);
const MIN_CONFIDENCE = Number(process.env.MIN_CONFIDENCE || 60);

function buildLevels(action, price, atr) {
  const buy = action === 'BUY';
  const sl = SL_ATR * atr, tp = TP_ATR * atr;
  return {
    entry_price: Number(price.toFixed(2)),            // market order at the current price
    stop_loss: Number((buy ? price - sl : price + sl).toFixed(2)),
    take_profit: Number((buy ? price + tp : price - tp).toFixed(2)),
  };
}

// Rule-based backup when the AI is unavailable: only when news AND short-term trend agree.
function fallbackDecision(c, avgSentiment) {
  const trend = c.price > c.sma5 ? 1 : c.price < c.sma5 ? -1 : 0;
  const news = avgSentiment >= MIN_SENTIMENT_FOR_FALLBACK ? 1 : avgSentiment <= -MIN_SENTIMENT_FOR_FALLBACK ? -1 : 0;
  if (!trend || trend !== news) return null;
  return {
    action: trend > 0 ? 'BUY' : 'SELL',
    confidence: 60,
    reasoning: `Rule-based fallback: news sentiment ${avgSentiment.toFixed(2)} agrees with price ${trend > 0 ? 'above' : 'below'} its 5-day average.`,
  };
}

function validLevels(sig) {
  const { entry_price: e, stop_loss: sl, take_profit: tp } = sig;
  if (![e, sl, tp].every(Number.isFinite)) return false;
  return sig.action === 'BUY' ? sl < e && tp > e : sl > e && tp < e;
}

async function latestPrice(symbol) {
  const { data } = await supabase
    .from('oil_prices')
    .select('price, created_at')
    .eq('symbol', symbol)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  const ageH = (Date.now() - Date.parse(data.created_at)) / 3600000;
  return ageH <= MAX_PRICE_AGE_HOURS ? Number(data.price) : null;
}

async function run() {
  const now = new Date();
  const today = utcDateStr(now);
  const dow = now.getUTCDay();
  if (!DRY_RUN && (dow === 0 || dow === 6)) { console.log('Weekend — no signals.'); return; }
  const hour = now.getUTCHours();
  if (!DRY_RUN && (hour < SIGNAL_WINDOW_UTC[0] || hour >= SIGNAL_WINDOW_UTC[1])) {
    console.log(`Outside the signal window (${SIGNAL_WINDOW_UTC[0]}:00–${SIGNAL_WINDOW_UTC[1]}:00 UTC) — no new signals.`);
    return;
  }

  // 1. One decision per day: if anything was traded today, we're done
  const { data: existing, error: exErr } = await supabase
    .from('trade_signals').select('symbol').eq('target_date', today);
  if (exErr) { console.error('Could not check existing signals:', exErr.message); process.exit(1); }
  if (existing?.length && !DRY_RUN) { console.log(`Signals for ${today} already exist — nothing to do.`); return; }

  // 2. Live price + price-action context per symbol
  const ctx = {};
  for (const s of Object.keys(SYMBOLS)) {
    const price = await latestPrice(s);
    if (price === null) { console.warn(`${s}: no fresh price`); continue; }
    try { ctx[s] = await marketContext(s, price); }
    catch (e) { console.warn(`${s}: no market context (${e.message}) — skipped`); }
  }
  const tradable = Object.keys(ctx);
  if (tradable.length === 0) { console.warn('No prices/context — skipping signal generation.'); return; }

  // 3. News + sentiment
  const { data: news } = await supabase
    .from('oil_news').select('title, source, sentiment_score, published_at')
    .neq('sentiment_score', 0)   // ignore headlines scored as not oil-relevant
    .order('published_at', { ascending: false }).limit(40);
  const avgSentiment = news?.length
    ? news.reduce((sum, n) => sum + Number(n.sentiment_score || 0), 0) / news.length : 0;
  const headlines = (news || []).slice(0, 30)
    .map(n => `[${Number(n.sentiment_score || 0).toFixed(2)}] ${new Date(n.published_at).toISOString().slice(5, 16).replace('T', ' ')} ${n.title} (${n.source})`).join('\n');

  // 4. Current 7-day equity, from evaluated results
  const { data: recent } = await supabase
    .from('trade_signals').select('target_date, symbol, status, pnl_r')
    .gte('target_date', windowStart()).lt('target_date', today);
  const sim = simulateEquity(recent || []);
  const equity = sim.equity;

  if (DRY_RUN) console.log(tradable.map(s => describeContext(s, ctx[s])).join('\n'));

  // 5. Ask the model for DIRECTION + CONFIDENCE only (levels come from volatility)
  const prompt = `
You are a disciplined crude oil analyst. Decide today's (${today}, UTC) direction for an intraday trade
that is closed at the end of the UTC day. Stop-loss = ${SL_ATR}× and target = ${TP_ATR}× the average daily range.

PRICE ACTION
${tradable.map(s => describeContext(s, ctx[s])).join('\n\n')}

NEWS (AI sentiment score, UTC time, headline, source). Average sentiment: ${avgSentiment.toFixed(2)}
${headlines || 'No recent headlines.'}

How to think:
- Markets price news in fast. A headline only helps if the price has NOT already reacted to it.
  If price already moved strongly in the news' direction, the edge is gone (or reversal risk is higher).
- Look for agreement between fresh, material news and price action (trend, position in the 20-day range).
- Daily oil direction is close to a coin flip. Most days the honest answer is NO_TRADE.
  Only trade when you have a specific, fresh catalyst AND price action supports it.
- confidence = your probability (50–100) that price reaches the target before the stop.

Return ONLY a JSON array, no markdown, one object per symbol (${tradable.join(', ')}):
[{"symbol":"WTI","action":"BUY"|"SELL"|"NO_TRADE","confidence":number,"reasoning":"one or two sentences: the catalyst and why price has not priced it in yet"}]
`;

  const decisions = new Map();
  let modelUsed = null;
  const out = await generateWithRetry(prompt);
  if (out) {
    try {
      const parsed = JSON.parse(out.text.replace(/```json|```/g, '').trim().match(/\[[\s\S]*\]/)?.[0] || '[]');
      for (const p of parsed) {
        const sym = String(p.symbol || '').toUpperCase().includes('BRENT') ? 'BRENT' : 'WTI';
        const act = String(p.action || '').toUpperCase();
        decisions.set(sym, {
          action: act.includes('NO') ? 'NO_TRADE' : act.includes('SELL') ? 'SELL' : act.includes('BUY') ? 'BUY' : 'NO_TRADE',
          confidence: Number(p.confidence) || 0,
          reasoning: String(p.reasoning || '').slice(0, 400),
          source: 'AI',
        });
      }
      modelUsed = out.model;
    } catch (e) {
      console.warn('Could not parse model JSON — using rule-based fallback:', e.message);
    }
  }
  if (!modelUsed) {
    for (const s of tradable) {
      const f = fallbackDecision(ctx[s], avgSentiment);
      if (f) decisions.set(s, { ...f, source: 'FALLBACK' });
    }
  }

  // 6. Filter: confidence gate, then only ONE trade if WTI and Brent point the same way (they move together)
  let picks = tradable
    .map(s => ({ symbol: s, ...(decisions.get(s) || { action: 'NO_TRADE', confidence: 0, reasoning: 'no decision' }) }))
    .filter(d => {
      const ok = d.action !== 'NO_TRADE' && d.confidence >= MIN_CONFIDENCE;
      if (!ok) console.log(`${d.symbol}: no trade (${d.action}, confidence ${d.confidence}) — ${d.reasoning}`);
      return ok;
    });
  if (picks.length === 2 && picks[0].action === picks[1].action) {
    picks.sort((a, b) => b.confidence - a.confidence || (a.symbol === 'BRENT' ? -1 : 1));
    console.log(`Same direction on both — keeping only ${picks[0].symbol} (correlated risk).`);
    picks = [picks[0]];
  }

  // 7. Save
  for (const d of picks) {
    const c = ctx[d.symbol];
    const sig = { symbol: d.symbol, action: d.action, ...buildLevels(d.action, c.price, c.atr14) };
    if (!validLevels(sig)) { console.warn(`${d.symbol}: invalid levels, skipped`, sig); continue; }

    const riskDollars = equity * CHALLENGE.RISK_PER_TRADE;
    const slDist = Math.abs(sig.entry_price - sig.stop_loss);
    const barrels = Math.max(1, Math.round(riskDollars / slDist));
    const lots = (barrels / LOT_SIZE_BBL).toFixed(3);

    const row = {
      ...sig,
      target_date: today,
      status: 'ACTIVE',
      signal_source: d.source,
      reasoning: `[Confidence ${Math.round(d.confidence)}% | Size: ${barrels} bbl ≈ ${lots} lots | Risk: $${riskDollars.toFixed(2)} | Stop ${slDist.toFixed(2)} = ${SL_ATR}×ATR${modelUsed && d.source === 'AI' ? ` | ${modelUsed}` : ''}] ${d.reasoning}`.trim(),
    };
    if (DRY_RUN) { console.log('DRY RUN — would insert:', JSON.stringify(row)); continue; }
    const { error } = await supabase.from('trade_signals').insert(row);
    if (error && error.code !== '23505') console.error(`Insert failed for ${d.symbol}:`, error.message);
    else if (!error) console.log(`Inserted ${d.source} ${d.symbol} ${sig.action} @ ${sig.entry_price} (SL ${sig.stop_loss} / TP ${sig.take_profit}, conf ${d.confidence})`);
  }
  if (!picks.length) console.log('No trade today.');

  console.log(`7-day simulated equity: $${equity.toFixed(2)} (${sim.trades} closed trades)`);
}

run()
  .then(() => process.exit())
  .catch(err => { console.error('Predict error:', err); process.exit(1); });
