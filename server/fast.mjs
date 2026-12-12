// Fast mode: 1-minute quick-trade alerts for crypto and gold, long or short.
// Built because you asked for ~10 alerts every 30 minutes. Honest note: earlier replays on real
// Binance data showed 1-minute rules losing money after fees. Treat this as practice, not profit.
import { randomUUID } from 'node:crypto';
import { pairBase, rp, fp, isGold } from './crypto.mjs';
import { sizeScalp } from './scalp.mjs';

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
export const FAST_RR = 1.5;

/** Last 120 one-minute candles from Binance (the newest is still forming = live price). */
export async function getFastBars(symbols) {
  const out = {};
  await Promise.all(symbols.map(async (sym) => {
    try {
      const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=${pairBase(sym)}USDT&interval=1m&limit=120`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      out[sym] = (await r.json()).map((k) => ({ t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    } catch { /* skip this symbol this round */ }
  }));
  return out;
}

const ema = (v, n) => { const k = 2 / (n + 1); let e = v[0]; return v.map((x) => (e = x * k + e * (1 - k))); };
function rsi(closes, n = 7) {
  const out = new Array(closes.length).fill(50); let g = 0, l = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (i <= n) { g += Math.max(d, 0); l += Math.max(-d, 0); if (i === n) { g /= n; l /= n; out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } continue; }
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** Indicators on completed 1-minute bars. */
export function fastMetrics(bars) {
  if (bars.length < 70) return null;
  const c = bars.map((b) => b.c), n = bars.length - 1;
  const e9 = ema(c, 9), e21 = ema(c, 21), e60 = ema(c, 60), r = rsi(c, 7);
  let tr = 0; for (let i = n - 13; i <= n; i++) tr += Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
  let pv = 0, vv = 0; for (let i = n - 59; i <= n; i++) { const tp = (bars[i].h + bars[i].l + bars[i].c) / 3; pv += tp * bars[i].v; vv += bars[i].v; }
  const vavg = bars.slice(n - 20, n).reduce((s, b) => s + b.v, 0) / 20;
  return {
    n, price: c[n], t: bars[n].t, e9: e9[n], e21: e21[n], e9p: e9[n - 1], e21p: e21[n - 1], e60: e60[n], e60p: e60[n - 5],
    rsi: r[n], rsiPrev: r[n - 1], atr: tr / 14, vwap: vv > 0 ? pv / vv : c[n], rvol: vavg > 0 ? bars[n].v / vavg : 1,
    trendUp: e60[n] > e60[n - 5] && c[n] > e60[n], trendDown: e60[n] < e60[n - 5] && c[n] < e60[n],
  };
}

/**
 * Look for a 1-minute setup on the latest completed candle.
 * ctx: { settings (already gold-adjusted), equity, cash, btc (fastMetrics of BTC), holding, breaker }
 */
export function evaluateFast(symbol, bars, ctx) {
  const m = fastMetrics(bars);
  if (!m) return null;
  const b = bars, i = m.n, x = b[i], gold = isGold(symbol);
  const hi15 = Math.max(...b.slice(i - 15, i).map((y) => y.h)), lo15 = Math.min(...b.slice(i - 15, i).map((y) => y.l));
  let side = null, setup = null; const reasons = [];
  if (m.e9p <= m.e21p && m.e9 > m.e21 && x.c > m.vwap) {
    side = 'long'; setup = 'EMA 9/21 cross up';
    reasons.push({ good: true, text: `Fast EMA crossed above slow EMA, price above VWAP (${fp(m.vwap)}).` });
  } else if (m.e9p >= m.e21p && m.e9 < m.e21 && x.c < m.vwap) {
    side = 'short'; setup = 'EMA 9/21 cross down';
    reasons.push({ good: true, text: `Fast EMA crossed below slow EMA, price below VWAP (${fp(m.vwap)}).` });
  } else if (x.c > hi15 && x.c > x.o && m.rvol >= 1.3) {
    side = 'long'; setup = '15-min high breakout';
    reasons.push({ good: true, text: `Closed above the 15-minute high (${fp(hi15)}) on ${m.rvol.toFixed(1)}x volume.` });
  } else if (x.c < lo15 && x.c < x.o && m.rvol >= 1.3) {
    side = 'short'; setup = '15-min low breakdown';
    reasons.push({ good: true, text: `Closed below the 15-minute low (${fp(lo15)}) on ${m.rvol.toFixed(1)}x volume.` });
  } else if (m.rsiPrev < 22 && m.rsi >= 22 && x.c > x.o) {
    side = 'long'; setup = 'Oversold snap-back';
    reasons.push({ good: true, text: `RSI(7) bounced out of oversold (${Math.round(m.rsi)}).` });
  } else if (m.rsiPrev > 78 && m.rsi <= 78 && x.c < x.o) {
    side = 'short'; setup = 'Overbought snap-back';
    reasons.push({ good: true, text: `RSI(7) dropped out of overbought (${Math.round(m.rsi)}).` });
  }
  if (!side) return null;
  const long = side === 'long';
  // Fix (11 Dec review): every fast trade taken against the last hour's trend lost. Trade with the trend only.
  if (!(long ? m.trendUp : m.trendDown)) return null;

  // Stop beyond the last 3 candles, at least far enough that fees are a minority of the risk.
  const swing = long ? Math.min(...b.slice(i - 2, i + 1).map((y) => y.l)) - m.atr * 0.2 : Math.max(...b.slice(i - 2, i + 1).map((y) => y.h)) + m.atr * 0.2;
  const minPct = gold ? 0.0006 : 0.0025, maxPct = gold ? 0.004 : 0.01;
  let dist = Math.abs(m.price - swing);
  dist = Math.min(Math.max(dist, m.price * minPct), m.price * maxPct);
  const stop = long ? m.price - dist : m.price + dist;

  let score = 4;
  if (long ? m.trendUp : m.trendDown) { score++; reasons.push({ good: true, text: `Last hour's trend is ${long ? 'up' : 'down'} too.` }); }
  else if (long ? m.trendDown : m.trendUp) { score--; reasons.push({ good: false, text: `Against the last hour's trend (${long ? 'down' : 'up'}).` }); }
  if (m.rvol >= 2) { score++; reasons.push({ good: true, text: `Heavy volume (${m.rvol.toFixed(1)}x).` }); }
  if (!gold && ctx.btc && symbol !== 'BTC-USD') {
    if (long ? ctx.btc.trendUp : ctx.btc.trendDown) { score++; reasons.push({ good: true, text: 'Bitcoin is moving the same way.' }); }
  }
  const fee = (ctx.settings.cryptoFeePct ?? 0.1) / 100;
  reasons.push({ good: false, text: `1-minute trades are mostly noise. Fees take about ${Math.round((fee * 2 * m.price / (dist * FAST_RR)) * 100)}% of the target. Practice only.` });

  // Fix (11 Dec review): skip setups where fees eat more than 30% of the target, and anything below Strong.
  if (fee * 2 * m.price / (dist * FAST_RR) > 0.3) return null;
  if (score < 6) return null;
  const strength = score >= 6 ? 'strong' : 'medium';
  const plan = sizeScalp({ entry: m.price, stop, side, equity: ctx.equity, cash: ctx.cash, settings: { ...ctx.settings, scalpRiskPct: ctx.settings.fastRiskPct ?? 0.25, scalpHoldMin: ctx.settings.fastHoldMin ?? 0 } });
  const blockers = [];
  if (ctx.holding) blockers.push(`Already holding ${symbol.replace(/-USD$/, '')}.`);
  if (ctx.breaker?.blocked) blockers.push(ctx.breaker.reason);
  if (!plan || plan.qty <= 0) blockers.push('Size rounds to 0.');
  return {
    id: randomUUID(), ts: Date.now(), symbol, kind: 'scalp', fast: true,
    action: long ? 'BUY' : 'SHORT', strength, setup: `1-min ${setup}`, score,
    price: rp(m.price), barTime: m.t, reasons,
    matters: `1-minute ${long ? 'long' : 'short'}: aim for ${FAST_RR}x the risk. No time limit: it stays open until it hits the target or the stop.`,
    plan, blockers, tradeId: null,
    snapshot: { rvol: round(m.rvol, 1), atr: rp(m.atr), vwap: rp(m.vwap), rsi: Math.round(m.rsi), changePct: null },
    expiresAt: Date.now() + 2 * 60000,
  };
}
