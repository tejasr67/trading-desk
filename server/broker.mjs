// Paper broker. 'local' = built-in simulator (fills at the last price, checks stop/target
// every price update). 'alpaca' = Alpaca paper account with a bracket order (stop + target).
import { randomUUID } from 'node:crypto';
import * as store from './db.mjs';
import { alpaca } from './market.mjs';
import { hasAlpaca } from './config.mjs';
import { sessionStartMs } from './clock.mjs';
import { isCrypto, isGold, utcDayStart } from './crypto.mjs';

/** 'stocks', 'crypto' or 'gold': each has its own paper money, daily stats and risk counters. */
export const marketOf = (symbol) => (isGold(symbol) ? 'gold' : isCrypto(symbol) ? 'crypto' : 'stocks');
export const startOf = (settings, mkt) => (mkt === 'gold' ? (settings.goldAccountSize ?? 1000) : mkt === 'crypto' ? settings.cryptoAccountSize : settings.accountSize);
const inMkt = (mkt) => (t) => marketOf(t.symbol) === mkt;
export const dayStart = (mkt) => (mkt === 'crypto' || mkt === 'gold' ? utcDayStart() : sessionStartMs());

export function localAccount(settings, prices, mkt = 'stocks') {
  const trades = store.allTrades(5000).filter(inMkt(mkt));
  const realized = trades.filter((t) => t.status === 'closed' && t.broker === 'local').reduce((s, t) => s + t.pnl, 0);
  const open = trades.filter((t) => t.status === 'open' && t.broker === 'local');
  // Longs and shorts both lock entry value as collateral; a short gains when price falls.
  const invested = open.reduce((s, t) => s + t.entry * t.qty, 0);
  const entryFees = open.reduce((s, t) => s + t.entry * t.qty * (t.fee_rate || 0), 0);
  const marketValue = open.reduce((s, t) => s + t.entry * t.qty + store.grossPnl(t, prices[t.symbol] ?? t.entry), 0);
  const startSize = startOf(settings, mkt);
  const cash = startSize + realized - invested - entryFees;
  const equity = cash + marketValue;
  const today = dayStart(mkt);
  const realizedToday = trades.filter((t) => t.status === 'closed' && t.closed_at >= today).reduce((s, t) => s + t.pnl, 0);
  const unrealized = marketValue - invested - entryFees;
  return { broker: 'local', equity, cash, realized, realizedToday, unrealized, dayPnl: realizedToday + unrealized, start: startSize, market: mkt };
}

export async function alpacaAccount() {
  const a = await alpaca('GET', '/v2/account');
  const equity = Number(a.equity), last = Number(a.last_equity);
  return { broker: 'alpaca', equity, cash: Number(a.cash), buyingPower: Number(a.buying_power), dayPnl: equity - last, realizedToday: null, unrealized: null, start: last, status: a.status };
}

/** Open a long position from an approved plan. */
export async function buy({ symbol, qty, entry, stop, target, signalId, settings, side = 'long', kind = null, maxUntil = null }) {
  const id = randomUUID();
  const extra = { side, kind, max_until: maxUntil, fee_rate: isGold(symbol) ? (settings.goldFeePct ?? 0.02) / 100 : isCrypto(symbol) ? (settings.cryptoFeePct ?? 0.1) / 100 : 0 };
  if (settings.broker === 'alpaca' && !isCrypto(symbol) && side === 'long') {
    if (!hasAlpaca()) throw new Error('Alpaca keys not set, switch broker to Local in Settings or add keys to .env');
    const o = await alpaca('POST', '/v2/orders', {
      symbol, qty: String(qty), side: 'buy', type: 'market', time_in_force: 'day', order_class: 'bracket',
      take_profit: { limit_price: target.toFixed(2) }, stop_loss: { stop_price: stop.toFixed(2) }, client_order_id: id,
    });
    store.openTrade({ id, symbol, qty, entry, stop, target, opened_at: Date.now(), signal_id: signalId, broker: 'alpaca', ...extra, fee_rate: 0 });
    return { id, orderId: o.id, broker: 'alpaca' };
  }
  store.openTrade({ id, symbol, qty, entry, stop, target, opened_at: Date.now(), signal_id: signalId, broker: 'local', ...extra });
  return { id, broker: 'local' };
}

export async function sell(trade, price, reason) {
  if (trade.broker === 'alpaca' && hasAlpaca()) {
    // Closing the position also cancels the bracket legs.
    await alpaca('DELETE', `/v2/positions/${encodeURIComponent(trade.symbol)}`).catch((e) => { if (!/404/.test(e.message)) throw e; });
  }
  return store.closeTrade(trade.id, price, reason);
}

const TIME_STOP = false;

/** For local trades: auto-exit when price touches stop or target. Returns closed trades. */
export function checkBrackets(prices) {
  const closed = [];
  for (const t of store.openTrades()) {
    if (t.broker !== 'local') continue;
    const p = prices[t.symbol];
    if (p == null) continue;
    const short = t.side === 'short';
    const rr = t.kind === 'scalp' ? '1.5R' : '2R';
    if (short ? p >= t.stop : p <= t.stop) closed.push(store.closeTrade(t.id, t.stop, 'Stop loss hit'));
    else if (short ? p <= t.target : p >= t.target) closed.push(store.closeTrade(t.id, t.target, `Target hit (${rr})`));
    // No time stop any more (your choice): a trade stays open until it hits its stop or its target.
    else if (TIME_STOP && t.max_until && Date.now() >= t.max_until) closed.push(store.closeTrade(t.id, p, 'Time stop: scalp held its max minutes'));
  }
  return closed.filter(Boolean);
}

/** Circuit breaker: block new buys after the daily loss limit or a losing streak. */
export function breakerState(settings, account, mkt = 'stocks', kind = 'swing') {
  const today = dayStart(mkt);
  const closed = store.tradesClosedSince(today).filter(inMkt(mkt));
  // Scalps and normal trades have separate daily trade counts; losses and streaks count across both.
  const opened = store.tradesOpenedSince(today).filter(inMkt(mkt)).filter((t) => (kind === 'scalp') === (t.kind === 'scalp'));
  // Quick trades: own daily count (higher in Fast mode) and own losing streak (scalp trades only), so a bad
  // morning of normal trades doesn't silence them. The daily loss limit still covers everything.
  if (kind === 'scalp') settings = { ...settings, maxTradesPerDay: settings.fastMode ? Math.max(settings.scalpMaxPerDay ?? 10, settings.fastMaxPerDay ?? 40) : (settings.scalpMaxPerDay ?? 10), maxLosingStreak: settings.scalpMaxLosingStreak ?? 5 };
  const streakOf = kind === 'scalp' ? closed.filter((t) => t.kind === 'scalp') : closed;
  let streak = 0;
  for (let i = streakOf.length - 1; i >= 0 && streakOf[i].pnl < 0; i--) streak++;
  const lossPct = account ? (-(account.realizedToday ?? account.dayPnl) / (account.start || startOf(settings, mkt))) * 100 : 0;
  if (settings.paused) return { blocked: true, reason: 'Trading paused by you.' , streak, lossPct, tradesToday: opened.length };
  if (lossPct >= settings.dailyLossLimitPct) return { blocked: true, reason: `Daily loss limit reached (−${lossPct.toFixed(1)}% ≥ ${settings.dailyLossLimitPct}%). Done for today.`, streak, lossPct, tradesToday: opened.length };
  if (streak >= settings.maxLosingStreak) return { blocked: true, reason: `${streak} losses in a row today. Step away and review.`, streak, lossPct, tradesToday: opened.length };
  if (opened.length >= settings.maxTradesPerDay) return { blocked: true, reason: `Max ${settings.maxTradesPerDay} trades a day reached.`, streak, lossPct, tradesToday: opened.length };
  return { blocked: false, reason: null, streak, lossPct, tradesToday: opened.length };
}
