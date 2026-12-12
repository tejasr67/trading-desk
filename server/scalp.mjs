// Quick-trade engine (crypto, long AND short) on 15-minute candles, checked every 10 seconds.
// Why 15-minute and not 1-minute: replays on real Binance data showed every 1-minute rule losing,
// because a 1-minute stop is smaller than the 0.2% round-trip fee. These two rules were the only
// ones that held up on unseen data, and even they are roughly break-even after fees: practice, not profit.
import { randomUUID } from 'node:crypto';
import { base, pairBase, rp, fp, floorQty } from './crypto.mjs';
import { fixedLossStop } from './signals.mjs';

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
export const SCALP_RR = 1.5;
export const SCALP_TF = 900; // seconds per candle
const MIN_STOP_FEES = 3;     // stop must be at least 3x the round-trip fee away

/** Last 300 fifteen-minute candles from Binance (the newest one is still forming = live price). */
export async function getScalpBars(symbols) {
  const out = {};
  await Promise.all(symbols.map(async (sym) => {
    try {
      const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=${pairBase(sym)}USDT&interval=15m&limit=300`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      out[sym] = (await r.json()).map((k) => ({ t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    } catch { /* skip this coin this round */ }
  }));
  return out;
}

const ema = (v, n) => { const k = 2 / (n + 1); let e = v[0]; return v.map((x) => (e = x * k + e * (1 - k))); };

/** Indicators on completed 15-minute bars (same maths as the replay that tested them). */
export function scalpMetrics(bars) {
  if (bars.length < 130) return null;
  const c = bars.map((b) => b.c);
  const tr = bars.map((b, i) => (i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)) : b.h - b.l));
  const atrA = ema(tr, 14), e9 = ema(c, 9), tf = ema(c, 45), ts = ema(c, 105);
  const vwapA = []; let pv = 0, vv = 0, day = -1;
  bars.forEach((x, i) => { const d = Math.floor(x.t / 86400); if (d !== day) { day = d; pv = 0; vv = 0; } pv += ((x.h + x.l + x.c) / 3) * x.v; vv += x.v; vwapA[i] = vv ? pv / vv : x.c; });
  const n = bars.length - 1;
  const vavg = bars.slice(-31, -1).reduce((s, b) => s + b.v, 0) / 30;
  return {
    bars, n, price: c[n], t: bars[n].t, atr: atrA[n], ema9: e9[n],
    trendUp: tf[n] > ts[n], trendDown: tf[n] < ts[n],
    vwap: vwapA[n], vwapPrev: vwapA[n - 1], rvol: vavg > 0 ? bars[n].v / vavg : 0, vavgAt: (i) => bars.slice(Math.max(0, i - 30), i).reduce((s, b) => s + b.v, 0) / Math.min(30, i),
  };
}

/** Size a scalp: risk scalpRiskPct of equity, capped by max position and cash. Fees included in risk. */
export function sizeScalp({ entry, stop, side, equity, cash, settings }) {
  // Minimum stop distance in dollars (gold and BTC: $10), so normal wiggles don't stop you out.
  const minD = settings.minStopUsd || 0;
  const widened = minD > 0 && Math.abs(entry - stop) < minD;
  if (widened) stop = side === 'short' ? entry + minD : entry - minD;
  const perUnit = Math.abs(entry - stop);
  if (!(perUnit > 0)) return null;
  const fee = (settings.cryptoFeePct ?? 0.1) / 100;
  const perUnitAll = perUnit + entry * fee * 2; // what one unit really risks once fees are paid
  const riskUsd = (equity * (settings.scalpRiskPct ?? 0.5)) / 100;
  let qty = floorQty(riskUsd / perUnitAll, true);
  const maxByPos = floorQty((equity * settings.maxPositionPct) / 100 / entry, true);
  const maxByCash = floorQty(cash / entry, true);
  const capped = qty > Math.min(maxByPos, maxByCash);
  qty = Math.max(0, Math.min(qty, maxByPos, maxByCash));
  const dir = side === 'short' ? -1 : 1;
  const chartStop = stop;
  let dist = perUnit, fixed = false;
  const fd = fixedLossStop({ entry, qty, side, fee, usd: settings.fixedLossUsd });
  if (fd) { dist = fd; stop = entry - dir * fd; fixed = true; }
  const target = entry + dir * dist * SCALP_RR;
  const feesUsd = (entry + target) * qty * fee;
  return {
    side, entry: rp(entry), stop: rp(stop), target: rp(target), qty, rr: SCALP_RR, chartStop: rp(chartStop), fixedLoss: fixed,
    riskUsd: round(qty * dist + fee * qty * (2 * entry - dir * dist)), rewardUsd: round(qty * dist * SCALP_RR - feesUsd), feesUsd: round(feesUsd),
    positionUsd: round(qty * entry), holdMin: settings.scalpHoldMin ?? 0, capped,
    note: [fixed ? `Stop set so a loss costs $${settings.fixedLossUsd}.` : null, !fixed && widened ? `Stop widened to the $${minD} minimum.` : null, !fixed && capped ? `Size capped at ${settings.maxPositionPct}% of the account, so risk is below ${settings.scalpRiskPct}%.` : null].filter(Boolean).join(' ') || null,
  };
}

/**
 * Look for a quick trade on the latest completed 15-minute candle.
 * ctx: { settings, equity, cash, btc (BTC scalpMetrics), holding, breaker }
 */
export function evaluateScalp(symbol, bars, ctx) {
  const m = scalpMetrics(bars);
  if (!m) return null;
  const b = bars, i = m.n, x = b[i], p = b[i - 1], a = m.atr;
  const fee = (ctx.settings.cryptoFeePct ?? 0.1) / 100;
  let side = null, setup = null, stop = null; const reasons = [];

  // A) VWAP reclaim / reject: price crosses today's VWAP on 1.5x volume, with the bigger trend.
  if (p.c < m.vwapPrev && x.c > m.vwap && x.c > x.o && m.rvol >= 1.5 && m.trendUp) {
    side = 'long'; setup = 'VWAP reclaim ↑'; stop = Math.min(x.l, p.l) - a * 0.3;
    reasons.push({ good: true, text: `Closed back above today's VWAP (${fp(m.vwap)}) on ${m.rvol.toFixed(1)}x volume, in an uptrend.` });
  } else if (p.c > m.vwapPrev && x.c < m.vwap && x.c < x.o && m.rvol >= 1.5 && m.trendDown) {
    side = 'short'; setup = 'VWAP rejection ↓'; stop = Math.max(x.h, p.h) + a * 0.3;
    reasons.push({ good: true, text: `Fell back below today's VWAP (${fp(m.vwap)}) on ${m.rvol.toFixed(1)}x volume, in a downtrend.` });
  } else {
    // B) Breakout retest: broke the 7.5-hour range 2-6 candles ago, came back to test it, now resumes.
    for (let back = 2; back <= 6 && !side; back++) {
      const j = i - back; if (j < 31) break;
      const hi = Math.max(...b.slice(j - 30, j).map((y) => y.h)), lo = Math.min(...b.slice(j - 30, j).map((y) => y.l));
      const seg = b.slice(j + 1, i + 1); const va = m.vavgAt(j);
      if (b[j].c > hi && b[j].v > va * 1.5 && Math.min(...seg.map((y) => y.l)) <= hi + a * 0.3 && Math.min(...seg.map((y) => y.c)) > hi - a * 0.3 && x.c > x.o && x.c > p.h && m.trendUp) {
        side = 'long'; setup = 'Breakout retest ↑'; stop = Math.min(...seg.map((y) => y.l)) - a * 0.3;
        reasons.push({ good: true, text: `Broke above ${fp(hi)} ${back * 15} min ago, pulled back to test it, and is pushing up again.` });
      } else if (b[j].c < lo && b[j].v > va * 1.5 && Math.max(...seg.map((y) => y.h)) >= lo - a * 0.3 && Math.max(...seg.map((y) => y.c)) < lo + a * 0.3 && x.c < x.o && x.c < p.l && m.trendDown) {
        side = 'short'; setup = 'Breakdown retest ↓'; stop = Math.max(...seg.map((y) => y.h)) + a * 0.3;
        reasons.push({ good: true, text: `Broke below ${fp(lo)} ${back * 15} min ago, bounced to test it, and is falling again.` });
      }
    }
  }
  if (!side) return null;
  const long = side === 'long';
  const risk = Math.abs(m.price - stop);
  if (!(risk > 0) || risk < a * 0.4) return null;
  if (risk / m.price < fee * 2 * MIN_STOP_FEES) return null; // fees would eat the trade

  let score = 4;
  reasons.push({ good: true, text: `Bigger trend (${long ? 'up' : 'down'}) agrees.` });
  if (symbol !== 'BTC-USD' && ctx.btc) {
    const btcWith = long ? ctx.btc.trendUp : ctx.btc.trendDown;
    if (btcWith) { score += 2; reasons.push({ good: true, text: 'Bitcoin is trending the same way.' }); }
    else reasons.push({ good: false, text: 'Bitcoin is not trending the same way.' });
  } else if (symbol === 'BTC-USD') score += 2;
  if (m.rvol >= 2.5) { score++; reasons.push({ good: true, text: `Heavy volume (${m.rvol.toFixed(1)}x).` }); }
  reasons.push({ good: false, text: `Fees take about ${Math.round((fee * 2 * m.price / (risk * SCALP_RR)) * 100)}% of the target. In testing this setup was roughly break-even after fees: practise with it, don't expect profit.` });

  const strength = score >= 6 ? 'strong' : 'medium';
  const plan = sizeScalp({ entry: m.price, stop, side, equity: ctx.equity, cash: ctx.cash, settings: ctx.settings });
  const blockers = [];
  if (ctx.holding) blockers.push(`Already holding ${symbol.replace(/-USD$/, '')}.`);
  if (ctx.breaker?.blocked) blockers.push(ctx.breaker.reason);
  if (!plan || plan.qty <= 0) blockers.push('Size rounds to 0.');
  const hold = plan?.holdMin ?? 90;
  return {
    id: randomUUID(), ts: Date.now(), symbol, kind: 'scalp',
    action: long ? 'BUY' : 'SHORT', strength, setup, score,
    price: rp(m.price), barTime: m.t, reasons,
    matters: long
      ? `Quick long: aim for ${SCALP_RR}x the risk. ${hold ? `Closes automatically after ${hold} minutes.` : 'No time limit: stays open until target or stop.'}`
      : `Quick short: you profit if the price falls. Aim for ${SCALP_RR}x the risk. ${hold ? `Closes automatically after ${hold} minutes.` : 'No time limit: stays open until target or stop.'}`,
    plan, blockers, tradeId: null,
    snapshot: { rvol: round(m.rvol, 1), atr: rp(a), vwap: rp(m.vwap), rsi: null, changePct: null },
    expiresAt: Date.now() + 3 * 60000,
  };
}
