// Pure functions shared by the website (browser) and the GitHub Actions scripts (Node).
// No imports here, so the same file works in both places.

export const CHALLENGE = {
  START_CAPITAL: 1000,
  TARGET_CAPITAL: 1100,
  RISK_PER_TRADE: 0.01,   // 1% per signal; WTI + Brent together = 2% per day
  WINDOW_DAYS: 7,
  SPREAD: 0.05,           // assumed round-trip cost in $/bbl
};

// quote: live price (TradingView, matches the chart and CFD brokers)
// bars:  intraday history used to grade trades (CNBC front-month futures, 5-minute bars)
// yahoo: backup only (Yahoo's BZ=F is a thin NYMEX contract with bad jumps, so no Yahoo backup for Brent)
export const SYMBOLS = {
  WTI:   { quote: 'FX:USOIL', bars: '@CL.1',  yahoo: 'CL=F', tv: 'TVC:USOIL', label: 'WTI Crude' },
  BRENT: { quote: 'FX:UKOIL', bars: '@LCO.1', yahoo: null,   tv: 'TVC:UKOIL', label: 'Brent Crude' },
};

export const CLOSED_STATUSES = ['SUCCESSFUL', 'UNSUCCESSFUL'];

export function normalizeSymbol(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (['BRENT', 'BZ=F', 'UKOIL'].includes(s)) return 'BRENT';
  if (['WTI', 'CL=F', 'USOIL'].includes(s)) return 'WTI';
  return null;
}

export function utcDateStr(d = new Date()) {
  return new Date(d).toISOString().slice(0, 10);
}

/**
 * Evaluate one signal against intraday OHLC bars (5-minute from CNBC, or hourly).
 * bars: [{ t: ms, o, h, l, c }] sorted ascending, covering the signal's target day (UTC).
 * Rules (conservative):
 *  - The order fills only if a bar trades through entry_price.
 *  - After fill, a bar touching both SL and TP counts as a stop-loss.
 *  - If neither is hit by the end of the day, the trade closes at the last close.
 *  - The spread is subtracted from every filled trade.
 * Returns { status, filledAt, exitPrice, pnlR, note }.
 */
export function evaluateSignal(sig, bars, spread = CHALLENGE.SPREAD) {
  const entry = Number(sig.entry_price);
  const sl = Number(sig.stop_loss);
  const tp = Number(sig.take_profit);
  const isBuy = String(sig.action).toUpperCase().includes('BUY');
  const risk = Math.abs(entry - sl);

  if (![entry, sl, tp].every(Number.isFinite) || risk === 0) {
    return { status: 'INVALID', filledAt: null, exitPrice: null, pnlR: 0, note: 'Invalid price levels' };
  }
  // Levels on the wrong side of entry make the trade meaningless
  if (isBuy ? !(sl < entry && tp > entry) : !(sl > entry && tp < entry)) {
    return { status: 'INVALID', filledAt: null, exitPrice: null, pnlR: 0, note: 'SL/TP on wrong side of entry' };
  }
  if (!bars || bars.length === 0) {
    return { status: 'NO_DATA', filledAt: null, exitPrice: null, pnlR: 0, note: 'No price data for that day' };
  }

  const toR = (exit) => ((isBuy ? exit - entry : entry - exit) - spread) / risk;

  // Small tolerance: entry comes from the CFD quote, bars are futures (a few cents apart)
  const tol = Math.max(0.10, risk * 0.05);
  let fillIdx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].l - tol <= entry && bars[i].h + tol >= entry) { fillIdx = i; break; }
  }
  if (fillIdx === -1) {
    return { status: 'NOT_FILLED', filledAt: null, exitPrice: null, pnlR: 0, note: 'Entry price never reached' };
  }

  for (let i = fillIdx; i < bars.length; i++) {
    const b = bars[i];
    const hitSL = isBuy ? b.l <= sl : b.h >= sl;
    const hitTP = isBuy ? b.h >= tp : b.l <= tp;
    if (hitSL) {
      return { status: 'UNSUCCESSFUL', filledAt: bars[fillIdx].t, exitPrice: sl, pnlR: toR(sl),
               note: hitTP ? 'SL and TP in same hour — counted as loss' : 'Stop-loss hit' };
    }
    if (hitTP) {
      return { status: 'SUCCESSFUL', filledAt: bars[fillIdx].t, exitPrice: tp, pnlR: toR(tp), note: 'Take-profit hit' };
    }
  }

  const exit = bars[bars.length - 1].c;
  const pnlR = toR(exit);
  return { status: pnlR > 0 ? 'SUCCESSFUL' : 'UNSUCCESSFUL', filledAt: bars[fillIdx].t, exitPrice: exit, pnlR,
           note: 'Closed at end of day' };
}

/**
 * Compounding equity simulation over closed signals (chronological).
 * Each signal risks RISK_PER_TRADE of current equity; result = risk × pnl_r.
 */
export function simulateEquity(signals, opts = {}) {
  const { start = CHALLENGE.START_CAPITAL, risk = CHALLENGE.RISK_PER_TRADE } = opts;
  const closed = signals
    .filter(s => CLOSED_STATUSES.includes(s.status) && s.pnl_r !== null && s.pnl_r !== undefined)
    .sort((a, b) => String(a.target_date).localeCompare(String(b.target_date)) ||
                    String(a.symbol).localeCompare(String(b.symbol)));

  let equity = start, peak = start, maxDD = 0, wins = 0, sumR = 0;
  const curve = [{ date: null, equity: start }];
  for (const s of closed) {
    const r = Number(s.pnl_r);
    equity += equity * risk * r;
    sumR += r;
    if (r > 0) wins++;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
    curve.push({ date: s.target_date, equity });
  }
  return {
    equity, trades: closed.length, wins,
    winRate: closed.length ? wins / closed.length : 0,
    avgR: closed.length ? sumR / closed.length : 0,
    maxDrawdown: maxDD, curve,
  };
}

export function windowStart(days = CHALLENGE.WINDOW_DAYS, now = new Date()) {
  return utcDateStr(new Date(now.getTime() - days * 86400000));
}
