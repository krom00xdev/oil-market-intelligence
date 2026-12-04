// Step 4: create at most ONE signal per symbol per day (UTC).
import { GoogleGenAI } from '@google/genai';
import { getSupabase, sleep } from './lib/node.js';
import { CHALLENGE, SYMBOLS, simulateEquity, utcDateStr, windowStart } from './shared/model.js';

const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
// Optional: Claude (Anthropic API). If this key is set, Claude is tried first and Gemini is the backup.
const anthropicKey = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
if (!geminiKey && !anthropicKey) {
  console.error('Missing GEMINI_API_KEY or ANTHROPIC_API_KEY.');
  process.exit(1);
}

const supabase = getSupabase();
const ai = geminiKey ? new GoogleGenAI({ apiKey: geminiKey }) : null;
const SIGNAL_MODELS = (process.env.GEMINI_SIGNAL_MODELS || 'gemini-3.8-flash')
  .split(',').map(s => s.trim()).filter(Boolean);
// Barrels per 1.00 lot at your broker (often 100 or 1000 for USOIL/UKOIL CFDs)
const LOT_SIZE_BBL = Number(process.env.LOT_SIZE_BBL || 1000);
const MAX_PRICE_AGE_HOURS = 6;
const MIN_SENTIMENT_FOR_FALLBACK = 0.08;

async function generateWithClaude(prompt, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: ANTHROPIC_MODEL,
          max_tokens: 1024,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = body?.error?.message || `HTTP ${res.status}`;
        console.warn(`[${ANTHROPIC_MODEL}] attempt ${attempt}/${maxRetries} failed: ${msg}`);
        if ([429, 500, 502, 503, 529].includes(res.status) && attempt < maxRetries) {
          await sleep(2000 * 2 ** (attempt - 1));
          continue;
        }
        return null;
      }
      const text = (body.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
      if (text) return { text, model: ANTHROPIC_MODEL };
    } catch (err) {
      console.warn(`[${ANTHROPIC_MODEL}] attempt ${attempt}/${maxRetries} error: ${err.message}`);
      if (attempt < maxRetries) await sleep(2000 * 2 ** (attempt - 1));
    }
  }
  return null;
}

async function generateWithRetry(prompt, maxRetries = 3) {
  if (anthropicKey) {
    const out = await generateWithClaude(prompt);
    if (out) return out;
    console.warn('Claude unavailable — trying Gemini.');
  }
  if (!ai) return null;
  for (const model of SIGNAL_MODELS) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const response = await ai.models.generateContent({ model, contents: prompt });
        if (response?.text) return { text: response.text, model };
      } catch (err) {
        const msg = String(err?.message || err || '');
        const transient = [503, 429].includes(err?.status) || /503|429|UNAVAILABLE|high demand/.test(msg);
        console.warn(`[${model}] attempt ${attempt}/${maxRetries} failed: ${msg}`);
        if (transient && attempt < maxRetries) { await sleep(1500 * 2 ** (attempt - 1)); continue; }
        break;
      }
    }
  }
  return null;
}

// Rule-based backup. Only trades when sentiment is clearly one-sided; otherwise no trade.
function buildFallbackSignal(symbol, price, avgSentiment) {
  if (Math.abs(avgSentiment) < MIN_SENTIMENT_FOR_FALLBACK) return null;
  const buy = avgSentiment > 0;
  const entry = price + (buy ? 0.12 : -0.12);
  return {
    symbol,
    action: buy ? 'BUY' : 'SELL',
    entry_price: entry,
    stop_loss: entry + (buy ? -0.45 : 0.45),
    take_profit: entry + (buy ? 1.05 : -1.05),
    reasoning: `Rule-based fallback: rolling news sentiment ${avgSentiment.toFixed(2)}.`,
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
  if (dow === 0 || dow === 6) { console.log('Weekend — no signals.'); return; }

  // 1. Which symbols already have today's signal?
  const { data: existing, error: exErr } = await supabase
    .from('trade_signals').select('symbol').eq('target_date', today);
  if (exErr) { console.error('Could not check existing signals:', exErr.message); process.exit(1); }
  const done = new Set((existing || []).map(s => String(s.symbol).toUpperCase()));
  const todo = Object.keys(SYMBOLS).filter(s => !done.has(s));
  if (todo.length === 0) { console.log(`Signals for ${today} already exist — nothing to do.`); return; }

  // 2. Real prices only (no hardcoded fallback)
  const prices = {};
  for (const s of todo) prices[s] = await latestPrice(s);
  const tradable = todo.filter(s => prices[s] !== null);
  if (tradable.length === 0) { console.warn('No fresh prices — skipping signal generation.'); return; }

  // 3. News + sentiment
  const { data: news } = await supabase
    .from('oil_news').select('title, source, sentiment_score')
    .neq('sentiment_score', 0)   // ignore headlines scored as not oil-relevant
    .order('published_at', { ascending: false }).limit(25);
  const avgSentiment = news?.length
    ? news.reduce((sum, n) => sum + Number(n.sentiment_score || 0), 0) / news.length : 0;
  const headlines = (news || []).slice(0, 12)
    .map(n => `[${Number(n.sentiment_score || 0).toFixed(2)}] ${n.title} (${n.source})`).join('\n');

  // 4. Current 7-day equity, from evaluated results
  const { data: recent } = await supabase
    .from('trade_signals').select('target_date, symbol, status, pnl_r')
    .gte('target_date', windowStart()).lt('target_date', today);
  const sim = simulateEquity(recent || []);
  const equity = sim.equity;

  // 5. Ask the model
  const priceLines = tradable.map(s => `${s} front-month: $${prices[s].toFixed(2)}`).join('\n');
  const prompt = `
You are a disciplined intraday crude oil analyst. Produce today's (${today}, UTC) trade plan.
${priceLines}
Rolling sentiment of last 25 oil-relevant headlines: ${avgSentiment.toFixed(2)} (-1 bearish … +1 bullish)

Latest headlines (score in brackets):
${headlines || 'No recent headlines.'}

For each of these symbols: ${tradable.join(', ')}
- Decide BUY, SELL, or NO_TRADE. Choose NO_TRADE when the evidence is mixed or weak. Do not force a trade.
- WTI and Brent are highly correlated; only give opposite directions if you have a specific spread reason.
- entry_price within $0.05–$0.20 of the current price; stop_loss $0.40–$0.60 from entry; take_profit $0.90–$1.30 from entry.
Return ONLY a JSON array, no markdown:
[{"symbol":"WTI","action":"BUY"|"SELL"|"NO_TRADE","entry_price":number,"stop_loss":number,"take_profit":number,"reasoning":"one sentence naming the catalyst"}]
`;

  let fromAI = new Map();
  let modelUsed = null;
  const out = await generateWithRetry(prompt);
  if (out) {
    try {
      const parsed = JSON.parse(out.text.replace(/```json|```/g, '').trim().match(/\[[\s\S]*\]/)?.[0] || '[]');
      for (const p of parsed) {
        const sym = String(p.symbol || '').toUpperCase().includes('BRENT') ? 'BRENT' : 'WTI';
        fromAI.set(sym, p);
      }
      modelUsed = out.model;
    } catch (e) {
      console.warn('Could not parse model JSON — using rule-based fallback:', e.message);
    }
  }

  // 6. Save
  for (const symbol of tradable) {
    let raw = fromAI.get(symbol);
    let source = modelUsed ? `AI` : 'FALLBACK';

    if (raw && String(raw.action).toUpperCase().includes('NO')) {
      console.log(`${symbol}: model chose NO_TRADE — ${raw.reasoning || ''}`);
      continue;
    }
    if (!raw) {
      raw = buildFallbackSignal(symbol, prices[symbol], avgSentiment);
      source = 'FALLBACK';
      if (!raw) { console.log(`${symbol}: sentiment too weak for fallback — no trade.`); continue; }
    }

    const sig = {
      symbol,
      action: String(raw.action).toUpperCase().includes('SELL') ? 'SELL' : 'BUY',
      entry_price: Number(Number(raw.entry_price).toFixed(2)),
      stop_loss: Number(Number(raw.stop_loss).toFixed(2)),
      take_profit: Number(Number(raw.take_profit).toFixed(2)),
    };
    if (!validLevels(sig)) { console.warn(`${symbol}: invalid levels from ${source}, skipped`, raw); continue; }

    const riskDollars = equity * CHALLENGE.RISK_PER_TRADE;
    const slDist = Math.abs(sig.entry_price - sig.stop_loss);
    const barrels = Math.max(1, Math.round(riskDollars / slDist));
    const lots = (barrels / LOT_SIZE_BBL).toFixed(2);

    const { error } = await supabase.from('trade_signals').insert({
      ...sig,
      target_date: today,
      status: 'ACTIVE',
      signal_source: source,
      reasoning: `[Size: ${barrels} bbl ≈ ${lots} lots | Risk: $${riskDollars.toFixed(2)}${modelUsed && source === 'AI' ? ` | ${modelUsed}` : ''}] ${raw.reasoning || ''}`.trim(),
    });
    // A unique-index violation (code 23505) just means another run got there first.
    if (error && error.code !== '23505') console.error(`Insert failed for ${symbol}:`, error.message);
    else if (!error) console.log(`Inserted ${source} ${symbol} ${sig.action} @ ${sig.entry_price} (SL ${sig.stop_loss} / TP ${sig.take_profit})`);
  }

  console.log(`7-day simulated equity: $${equity.toFixed(2)} (${sim.trades} closed trades)`);
}

run().catch(err => { console.error('Predict error:', err); process.exit(1); });
