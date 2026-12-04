// Node-only helpers for the GitHub Actions scripts.
import { createClient } from '@supabase/supabase-js';

export function getSupabase() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  // Writes must use the service_role key. The public (anon) key is read-only after setup.sql.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
  if (!url || !key) {
    console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Add them under GitHub → Settings → Secrets → Actions.');
    process.exit(1);
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Reject if a promise takes longer than `ms` (stops hanging network/AI calls)
export function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const UA = 'Mozilla/5.0 (compatible; OilMarketIntelligence/2.0)';

/**
 * Fetch a Yahoo Finance chart. Free, no API key (unofficial endpoint).
 * Returns { price, previousClose, bars: [{t,o,h,l,c}] }.
 */
export async function fetchYahooChart(ticker, { interval = '1h', range = '1mo' } = {}) {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr;
  for (const host of hosts) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}`;
        const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const r = json?.chart?.result?.[0];
        if (!r) throw new Error(json?.chart?.error?.description || 'Empty chart result');
        const ts = r.timestamp || [];
        const q = r.indicators?.quote?.[0] || {};
        const bars = ts
          .map((t, i) => ({ t: t * 1000, o: q.open?.[i], h: q.high?.[i], l: q.low?.[i], c: q.close?.[i] }))
          .filter(b => [b.o, b.h, b.l, b.c].every(Number.isFinite));
        return {
          price: Number(r.meta?.regularMarketPrice),
          previousClose: Number(r.meta?.previousClose), // only reliable with range=1d; may be NaN
          bars,
        };
      } catch (err) {
        lastErr = err;
        await sleep(1000 * attempt);
      }
    }
  }
  throw new Error(`Yahoo ${ticker} failed: ${lastErr?.message || lastErr}`);
}
