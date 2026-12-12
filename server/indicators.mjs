// Pure indicator math on bars [{t,o,h,l,c,v}] (t = unix seconds).
const nyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export const barNyDate = (t) => nyFmt.format(new Date(t * 1000));
export const barUtcDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);

export function ema(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    if (prev === null) prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    else prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  let gain = 0, loss = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = Math.max(d, 0), l = Math.max(-d, 0);
    if (i <= period) {
      gain += g; loss += l;
      if (i === period) { gain /= period; loss /= period; out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss); }
    } else {
      gain = (gain * (period - 1) + g) / period;
      loss = (loss * (period - 1) + l) / period;
      out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
  }
  return out;
}

export function atr(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  let prev = null;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    if (i < period) { prev = (prev ?? 0) + tr; if (i === period - 1) prev /= period; continue; }
    prev = (prev * (period - 1) + tr) / period;
    out[i] = prev;
  }
  return out;
}

/** Split bars into sessions keyed by NY date, in order. */
export function sessions(bars, dayKey = barNyDate) {
  const map = new Map();
  for (const b of bars) {
    const d = dayKey(b.t);
    if (!map.has(d)) map.set(d, []);
    map.get(d).push(b);
  }
  return [...map.entries()].map(([date, list]) => ({ date, bars: list }));
}

export function vwapSeries(sessionBars) {
  let pv = 0, vol = 0;
  return sessionBars.map((b) => {
    const tp = (b.h + b.l + b.c) / 3;
    pv += tp * b.v; vol += b.v;
    return vol > 0 ? pv / vol : tp;
  });
}

/**
 * Snapshot of everything the engine and the dashboard need for one symbol,
 * computed from 5-minute bars (several days, regular session only).
 */
export function computeMetrics(bars5, { orBars = 3, crypto = false } = {}) {
  if (!bars5?.length) return null;
  const sess = sessions(bars5, crypto ? barUtcDate : barNyDate);
  const today = sess[sess.length - 1];
  const prev = sess.length > 1 ? sess[sess.length - 2] : null;
  const closes = bars5.map((b) => b.c);
  const e9 = ema(closes, 9), e21 = ema(closes, 21), r = rsi(closes, 14), a = atr(bars5, 14);
  const n = bars5.length - 1;
  const vw = vwapSeries(today.bars);
  const tb = today.bars;
  const last = tb[tb.length - 1];
  const or = crypto ? null : tb.length >= orBars ? {
    high: Math.max(...tb.slice(0, orBars).map((b) => b.h)),
    low: Math.min(...tb.slice(0, orBars).map((b) => b.l)),
    complete: true,
  } : tb.length ? { high: Math.max(...tb.map((b) => b.h)), low: Math.min(...tb.map((b) => b.l)), complete: false } : null;

  // Relative volume: today's cumulative volume vs the average cumulative volume
  // at the same bar index over up to 5 previous sessions.
  const idx = tb.length - 1;
  const cum = (list, i) => list.slice(0, i + 1).reduce((s, b) => s + b.v, 0);
  const priorCums = sess.slice(-6, -1).filter((s) => s.bars.length > idx).map((s) => cum(s.bars, idx));
  const avgCum = priorCums.length ? priorCums.reduce((x, y) => x + y, 0) / priorCums.length : 0;
  const rvol = avgCum > 0 ? cum(tb, idx) / avgCum : null;
  const ref24 = crypto ? bars5[bars5.length - 1 - Math.min(288, bars5.length - 1)] : null;
  const prevClose = crypto ? (bars5.length > 200 ? ref24.c : null) : prev ? prev.bars[prev.bars.length - 1].c : null;

  return {
    date: today.date,
    price: last.c,
    lastBarT: last.t,
    prevClose,
    changePct: prevClose ? ((last.c - prevClose) / prevClose) * 100 : null,
    dayHigh: Math.max(...tb.map((b) => b.h)),
    dayLow: Math.min(...tb.map((b) => b.l)),
    dayVolume: tb.reduce((s, b) => s + b.v, 0),
    prevHigh: prev ? Math.max(...prev.bars.map((b) => b.h)) : null,
    prevLow: prev ? Math.min(...prev.bars.map((b) => b.l)) : null,
    vwap: vw[vw.length - 1],
    ema9: e9[n], ema21: e21[n], rsi: r[n], atr: a[n],
    or, rvol,
    sessionBars: tb.length,
    // recent range (last 48 completed bars before this one ≈ 4h on 5-min)
    hi4h: bars5.length > 10 ? Math.max(...bars5.slice(-49, -1).map((b) => b.h)) : null,
    lo4h: bars5.length > 10 ? Math.min(...bars5.slice(-49, -1).map((b) => b.l)) : null,
    // previous-bar values to detect crosses
    prevBar: tb.length > 1 ? { c: tb[tb.length - 2].c, vwap: vw[vw.length - 2] } : null,
    lastBar: last,
  };
}

/** Chart overlays for any bar list: VWAP (resets daily), EMA9, EMA21. */
export function overlays(bars, crypto = false) {
  const closes = bars.map((b) => b.c);
  const e9 = ema(closes, 9), e21 = ema(closes, 21);
  const vwap = [];
  for (const s of sessions(bars, crypto ? barUtcDate : barNyDate)) {
    const v = vwapSeries(s.bars);
    s.bars.forEach((b, i) => vwap.push({ time: b.t, value: v[i] }));
  }
  return {
    vwap,
    ema9: bars.map((b, i) => (e9[i] == null ? null : { time: b.t, value: e9[i] })).filter(Boolean),
    ema21: bars.map((b, i) => (e21[i] == null ? null : { time: b.t, value: e21[i] })).filter(Boolean),
  };
}
