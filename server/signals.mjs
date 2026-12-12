// Rule-based, explainable signal engine for intraday US stocks (long-only + exits).
// Every signal carries: what (action), how sure (strength from a confluence score),
// why (reasons, each marked supporting or against), why it matters, and a sized plan.
import { randomUUID } from 'node:crypto';
import { rp, fp, floorQty } from './crypto.mjs';

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
export const strengthOf = (score) => (score >= 6 ? 'strong' : score >= 4 ? 'medium' : 'weak');

/**
 * Fixed-dollar stop: keep the size, move the stop so a stop-out loses exactly `usd` (fees included).
 * Long loss = qty*d + fee*qty*(2*entry - d)  ->  d = (usd/qty - 2*fee*entry) / (1 - fee). Short is symmetric.
 */
export function fixedLossStop({ entry, qty, side = 'long', fee = 0, usd }) {
  if (!(usd > 0) || !(qty > 0)) return null;
  const s = side === 'short' ? -1 : 1;
  const d = (usd / qty - 2 * fee * entry) / (1 - s * fee);
  if (!(d > 0) || d >= entry * 0.5) return null; // nonsense distance: keep the chart stop
  return d;
}

export function sizePlan({ entry, stop, equity, cash, settings, crypto = false }) {
  // Minimum stop distance in dollars (gold and BTC: $10), so normal wiggles don't stop you out.
  const minD = settings.minStopUsd || 0;
  const widened = minD > 0 && entry - stop < minD && entry - stop > 0;
  if (widened) stop = entry - minD;
  const perShare = entry - stop;
  if (!(perShare > 0)) return null;
  const riskUsd = (equity * settings.riskPct) / 100;
  let qty = floorQty(riskUsd / perShare, crypto);
  const maxByPos = floorQty((equity * settings.maxPositionPct) / 100 / entry, crypto);
  const maxByCash = floorQty(cash / entry, crypto);
  const capped = qty > Math.min(maxByPos, maxByCash);
  qty = Math.max(0, Math.min(qty, maxByPos, maxByCash));
  const chartStop = stop;
  let dist = perShare, fixed = false;
  const fee = crypto ? (settings.cryptoFeePct ?? 0.1) / 100 : 0;
  const fd = fixedLossStop({ entry, qty, fee, usd: settings.fixedLossUsd });
  if (fd) { dist = fd; stop = entry - fd; fixed = true; }
  const target = entry + dist * 2;
  return {
    entry: rp(entry), stop: rp(stop), target: rp(target), qty, chartStop: rp(chartStop), fixedLoss: fixed,
    riskUsd: round(qty * dist + fee * qty * (2 * entry - dist)), rewardUsd: round(qty * dist * 2), positionUsd: round(qty * entry),
    rr: 2, capped,
    note: [fixed ? `Stop set so a loss costs $${settings.fixedLossUsd}.` : null, !fixed && widened ? `Stop widened to the $${minD} minimum.` : null, !fixed && capped ? `Size capped at ${settings.maxPositionPct}% of the account (or available cash), so risk is below ${settings.riskPct}%.` : null].filter(Boolean).join(' ') || null,
  };
}

const fmtVol = (r) => `${r.toFixed(1)}x`;

/**
 * Evaluate one symbol on its latest completed 5-minute bar.
 * ctx: { m (metrics), spy (metrics), market, settings, equity, cash, position, breaker,
 *        news24 (news items), earningsSoon (earnings row|null), fired (Map) }
 */
export function evaluate(symbol, ctx) {
  const { m, spy, market, settings, position, breaker } = ctx;
  const crypto = Boolean(ctx.crypto);
  const benchSym = crypto ? 'BTC-USD' : 'SPY';
  const benchName = crypto ? 'Bitcoin (BTC)' : 'Overall market (SPY)';
  const out = [];
  if (!m || !m.atr || market.state !== 'open') return out;
  const sinceOpen = market.minutesSinceOpen ?? 0;
  const toClose = market.minutesToClose ?? 0;
  const key = (setup) => `${m.date}:${symbol}:${setup}`;
  const firedRecently = (setup, mins) => {
    const t = ctx.fired.get(key(setup));
    return t && Date.now() - t < mins * 60000;
  };
  const mark = (setup) => ctx.fired.set(key(setup), Date.now());

  // ---------- Exits for open positions ----------
  if (position) {
    if (!crypto && toClose <= 15 && !firedRecently('close-bell', 999)) {
      mark('close-bell');
      out.push(signal(symbol, 'SELL', 'strong', 'Close before the bell', m, 10, [
        { text: `Only ${toClose} min until the US close (${market.earlyClose ? '1:00 pm ET early close' : '4:00 pm ET'}).`, good: true },
        { text: 'Day-trading rule: no positions held overnight.', good: true },
      ], 'Holding overnight exposes you to gaps you cannot control, which is a different (riskier) strategy than day trading.', null, position));
    }
    const lostVwap = m.prevBar && m.prevBar.c >= m.prevBar.vwap && m.price < m.vwap;
    if (lostVwap && !firedRecently('lost-vwap', 30)) {
      let score = 4; const reasons = [{ text: `Price closed back below VWAP (${fp(m.vwap)}), the day's average price buyers paid.`, good: true }];
      if (m.ema9 < m.ema21) { score += 1; reasons.push({ text: 'Short-term trend (EMA 9) is now below EMA 21.', good: true }); }
      if (m.rvol && m.rvol >= 1.5) { score += 1; reasons.push({ text: `Selling on heavy volume (${fmtVol(m.rvol)} normal).`, good: true }); }
      if (m.price > position.entry) reasons.push({ text: `You are still in profit (+$${round((m.price - position.entry) * position.qty)}). Exiting locks it in.`, good: true });
      mark('lost-vwap');
      out.push(signal(symbol, 'SELL', strengthOf(score), 'Lost VWAP', m, score, reasons,
        'When price falls below VWAP, the average buyer today is now losing money, so the buyers who were supporting the move often give up.', null, position));
    }
    return out; // one position per symbol: no new buy signals while holding it
  }

  // ---------- New long entries ----------
  if (crypto ? (m.sessionBars ?? 0) < 6 : (!m.or?.complete || sinceOpen < 15 || toClose < 30)) return out;

  const setups = [];
  const brokeOr = !crypto && m.prevBar && m.prevBar.c <= m.or.high && m.price > m.or.high;
  const broke4h = crypto && m.hi4h != null && m.prevBar && m.prevBar.c <= m.hi4h && m.price > m.hi4h;
  if (broke4h && !firedRecently('brk4h', 120)) setups.push({
    id: 'brk4h', name: '4-hour breakout',
    lead: `Closed above the 4-hour high (${fp(m.hi4h)}), the top of the recent range.`,
    matters: 'Crypto trades 24/7 and trends in bursts. A close above the recent range on rising volume often starts the next leg; if it falls back inside the range, the breakout failed.',
  });
  if (brokeOr && !firedRecently('orb', 9999)) setups.push({
    id: 'orb', name: 'Opening range breakout',
    lead: `Broke above the opening range high (${fp(m.or.high)}), the top of the first 15 minutes.`,
    matters: 'The first 15 minutes show where buyers and sellers agree. A close above that range on strong volume often means buyers are in control for the next leg up.',
  });
  const nearVwap = m.lastBar.l <= m.vwap * 1.002 && m.lastBar.l >= m.vwap * 0.995;
  const bounce = nearVwap && m.price > m.vwap && m.lastBar.c > m.lastBar.o && m.ema9 > m.ema21;
  if (bounce && (crypto || sinceOpen >= 30) && !firedRecently('vwap-bounce', 45)) setups.push({
    id: 'vwap-bounce', name: 'VWAP pullback bounce',
    lead: `Pulled back to VWAP (${fp(m.vwap)}) and bounced with a green candle in an uptrend.`,
    matters: 'In an uptrend, dips to VWAP are where bigger buyers often add. A bounce there gives a clear, tight stop just below VWAP.',
  });

  for (const s of setups) {
    let score = 2;
    const reasons = [{ text: s.lead, good: true }];
    if (m.rvol != null) {
      if (m.rvol >= 2.5) { score += 2; reasons.push({ text: `Volume is ${fmtVol(m.rvol)} normal for this time of day. Real interest.`, good: true }); }
      else if (m.rvol >= 1.5) { score += 1; reasons.push({ text: `Volume is ${fmtVol(m.rvol)} normal for this time of day.`, good: true }); }
      else if (m.rvol < 0.8) { score -= 1; reasons.push({ text: `Volume is light (${fmtVol(m.rvol)} normal). Breakouts on low volume fail more often.`, good: false }); }
    }
    if (s.id === 'orb' || s.id === 'brk4h') {
      if (m.price > m.vwap) { score += 1; reasons.push({ text: 'Trading above VWAP.', good: true }); }
      else { score -= 1; reasons.push({ text: 'Still below VWAP.', good: false }); }
    }
    if (m.ema9 > m.ema21) { score += 1; reasons.push({ text: 'Short-term trend is up (EMA 9 above EMA 21).', good: true }); }
    if (m.rsi != null) {
      if (m.rsi > 75) { score -= 1; reasons.push({ text: `RSI ${m.rsi.toFixed(0)}: overextended, chasing here is risky.`, good: false }); }
      else if (m.rsi >= 50) { score += 1; reasons.push({ text: `RSI ${m.rsi.toFixed(0)}: momentum is positive but not stretched.`, good: true }); }
    }
    if (spy && symbol !== benchSym) {
      if (spy.price > spy.vwap) { score += 1; reasons.push({ text: `${benchName} is above its VWAP: tailwind.`, good: true }); }
      else { score -= 1; reasons.push({ text: `${benchName} is below its VWAP: headwind.`, good: false }); }
    }
    if (crypto && ctx.fearGreed?.value != null) {
      const v = ctx.fearGreed.value;
      if (v >= 80) { score -= 1; reasons.push({ text: `Fear & Greed ${v} (Extreme Greed): crowded, late buyers often get trapped.`, good: false }); }
      else if (v <= 20) reasons.push({ text: `Fear & Greed ${v} (Extreme Fear): moves are jumpy both ways. Keep size small.`, good: false });
    }
    const pos = ctx.news24.filter((n) => n.tone === 'positive').length;
    const neg = ctx.news24.filter((n) => n.tone === 'negative').length;
    if (pos > neg) { score += 1; reasons.push({ text: `Positive news in the last 24h: "${ctx.news24.find((n) => n.tone === 'positive').headline.slice(0, 90)}"`, good: true }); }
    else if (neg > pos) { score -= 1; reasons.push({ text: `Negative news in the last 24h: "${ctx.news24.find((n) => n.tone === 'negative').headline.slice(0, 90)}"`, good: false }); }
    if (ctx.earningsSoon) { score -= 1; reasons.push({ text: `Earnings ${ctx.earningsSoon.when}. Price can jump either way on the report.`, good: false }); }

    // Stop: below the nearer of VWAP / opening-range midpoint, kept between 0.75 and 2 ATR away.
    const orMid = m.or ? (m.or.high + m.or.low) / 2 : m.vwap;
    const anchor = s.id === 'vwap-bounce' || s.id === 'brk4h' ? m.vwap : Math.max(m.vwap, orMid);
    const dist = Math.min(Math.max(m.price - (anchor - 0.1 * m.atr), 0.75 * m.atr), 2 * m.atr);
    const plan = sizePlan({ entry: m.price, stop: m.price - dist, equity: ctx.equity, cash: ctx.cash, settings, crypto });

    const blockers = [];
    if (breaker?.blocked) blockers.push(breaker.reason);
    if (plan && (crypto ? plan.qty <= 0 : plan.qty < 1)) blockers.push('Position size rounds to 0 at your risk setting.');
    let strength = strengthOf(score);
    if (blockers.length && strength !== 'weak') { reasons.push(...blockers.map((b) => ({ text: `Blocked: ${b}`, good: false }))); strength = 'weak'; }

    ctx.fired.set(key(s.id), Date.now());
    out.push(signal(symbol, 'BUY', strength, s.name, m, score, reasons, s.matters, plan, null, blockers));
  }

  // ---------- Big mover heads-up (informational) ----------
  const moveMin = crypto ? 5 : 3;
  if (m.changePct != null && Math.abs(m.changePct) >= moveMin && (m.rvol ?? 0) >= (crypto ? 1.5 : 2) && !firedRecently('mover', 9999)) {
    mark('mover');
    const up = m.changePct > 0;
    out.push(signal(symbol, 'WATCH', 'medium', up ? 'Big mover up' : 'Big mover down', m, 4, [
      { text: `${up ? 'Up' : 'Down'} ${Math.abs(m.changePct).toFixed(1)}% ${crypto ? 'in 24h' : 'today'} on ${fmtVol(m.rvol)} normal volume.`, good: true },
      { text: up ? 'Wait for a pullback or a clean setup. Do not chase a vertical move.' : 'Falling stocks can keep falling. Wait for it to reclaim VWAP before thinking long.', good: false },
    ], 'Unusual volume plus a big move means news or big money is involved, and those stocks offer the best day-trading setups.', null));
  }
  return out;
}

function signal(symbol, action, strength, setup, m, score, reasons, matters, plan, position = null, blockers = []) {
  return {
    id: randomUUID(), ts: Date.now(), symbol, action, strength, setup, score,
    price: rp(m.price), barTime: m.lastBarT, reasons, matters, plan, blockers,
    tradeId: position?.id ?? null,
    snapshot: { vwap: rp(m.vwap), rsi: m.rsi ? round(m.rsi, 0) : null, rvol: m.rvol ? round(m.rvol, 1) : null, atr: rp(m.atr), changePct: m.changePct != null ? round(m.changePct) : null },
    expiresAt: Date.now() + 15 * 60000,
  };
}

// ---------- News tone (keyword-based, transparent) ----------
const POS = /\b(beat|beats|tops|surge|soar|jumps?|rall(y|ies)|upgrade[sd]?|raises?|record|wins?|approv(al|ed|es)|partnership|buyback|outperform|bullish|strong demand|guidance (raised|above)|inflows?|all-time high|adoption|etf approv\w*)\b/i;
const NEG = /\b(miss(es)?|plunge|sinks?|falls?|drops?|tumbles?|downgrade[sd]?|cuts?|lawsuit|sued|probe|investigation|recall|halt(ed)?|fraud|layoffs?|warns?|bearish|underperform|delay(s|ed)?|guidance (cut|below)|sec charges|hack(ed|s)?|exploit(ed)?|liquidat\w*|outflows?|crash(es|ed)?|ban(s|ned)?|depeg\w*|rug ?pull)\b/i;
export function newsTone(text) {
  const p = POS.test(text), n = NEG.test(text);
  return p && !n ? 'positive' : n && !p ? 'negative' : 'neutral';
}
