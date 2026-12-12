// Trading Desk server: data loops, signal engine, paper broker, Telegram, API + live stream.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { PORT, ROOT, hasAlpaca, hasTelegram, env } from './config.mjs';
import * as store from './db.mjs';
import { marketStatus, sessionStartMs, nyDate } from './clock.mjs';
import { getBars, checkSymbol, dataSource, alpaca, TIMEFRAMES } from './market.mjs';
import { computeMetrics, overlays, barNyDate, barUtcDate } from './indicators.mjs';
import { evaluate, sizePlan, fixedLossStop } from './signals.mjs';
import { getScalpBars, evaluateScalp, scalpMetrics, sizeScalp } from './scalp.mjs';
import { getFastBars, evaluateFast, fastMetrics } from './fast.mjs';
import { fetchNews, fetchEarnings, fetchGoldNews } from './news.mjs';
import { analyzeSymbol, analyzeMarket, analyzeCryptoMarket } from './analysis.mjs';
import { isCrypto, isGold, isCoin, GOLD, GOLD_WORDS, dsym, fp, fq, rp, floorQty, KNOWN, fetchCryptoNews, fearGreed, cryptoSource, utcDayStart } from './crypto.mjs';
import * as broker from './broker.mjs';
import * as tg from './telegram.mjs';
import { guard, startTunnel, phoneLink } from './remote.mjs';

const S = {
  bars5: {}, metrics: {}, prices: {}, earnings: [], earningsNote: null, fired: new Map(),
  lastEval: {}, warm: new Set(), account: null, breaker: null, lastMarketRun: 0, lastNewsRun: 0,
  newsWarm: false, errors: {}, sentBriefs: new Set(), newsAlertAt: new Map(),
  // crypto desk
  cAccount: null, cBreaker: null, lastCryptoRun: 0, lastCryptoNewsRun: 0, cNewsWarm: false, fearGreed: null, moveAlertAt: new Map(),
  bars1: {}, lastScalpRun: 0, scalpWarm: new Set(), scalpEval: {}, scalpCool: new Map(),
  // gold desk (XAU/USD via Binance PAXG)
  gAccount: null, gBreaker: null, lastGoldNewsRun: 0, gNewsWarm: false,
  // fast mode (1-minute alerts)
  lastFastRun: 0, fastWarm: new Set(), fastEval: {}, fastCool: new Map(), fastSent: [],
};
const acctOf = (sym) => ({ gold: S.gAccount, crypto: S.cAccount, stocks: S.account })[broker.marketOf(sym)];
const brkOf = (sym) => ({ gold: S.gBreaker, crypto: S.cBreaker, stocks: S.breaker })[broker.marketOf(sym)];
const unit = (sym) => (isGold(sym) ? 'oz' : isCrypto(sym) ? dsym(sym) : 'sh');
const cryptoSyms = () => settings().cryptoWatchlist;
const goldSyms = () => settings().goldWatchlist?.length ? settings().goldWatchlist : [GOLD];
/** Badge after a symbol: 🥇 gold, 🪙 coin, nothing for stocks. */
const badge = (sym) => (isGold(sym) ? ' 🥇' : isCrypto(sym) ? ' 🪙' : '');
/** Gold is one market, not a basket of stocks: let a position use the whole gold account (still risk-sized). */
const MIN_STOP_DEFAULT = { 'XAU-USD': 10, 'BTC-USD': 10 };
const stFor = (sym, st = settings()) => {
  const minStopUsd = ({ ...MIN_STOP_DEFAULT, ...(st.minStopUsd || {}) })[sym] || 0;
  return isGold(sym) ? { ...st, maxPositionPct: Math.max(st.maxPositionPct, 100), cryptoFeePct: st.goldFeePct ?? 0.02, minStopUsd } : { ...st, minStopUsd };
};
const MODE_NAME = { stocks: '🇺🇸 US Stocks', crypto: '🪙 Crypto', gold: '🥇 Gold (XAU/USD)' };
const listOf = (mode) => (mode === 'gold' ? goldSyms() : mode === 'crypto' ? cryptoSyms() : settings().watchlist);
/** Gold spot trades Sun 22:00 – Fri 21:00 UTC (+ daily 1h break); PAXG keeps trading, thinly, outside that. */
function goldSpotOpen(ms = Date.now()) {
  const d = new Date(ms); const day = d.getUTCDay(), h = d.getUTCHours();
  if (day === 6) return false;
  if (day === 5 && h >= 21) return false;
  if (day === 0 && h < 22) return false;
  return h !== 21; // daily maintenance break ~21:00–22:00 UTC
}
const clients = new Set();
const uae = (ms = Date.now()) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit' }).format(ms);
const money = (x) => `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const settings = () => store.getSettings();
const symbols = () => [...new Set(['SPY', ...settings().watchlist])];

function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
function event(kind, message, symbol = null, data = null) {
  const e = store.addEvent(kind, message, symbol, data);
  broadcast('event', e);
  return e;
}

// ---------------- account & risk ----------------
async function refreshAccount() {
  const st = settings();
  if (st.broker === 'alpaca' && hasAlpaca()) {
    try { S.account = await broker.alpacaAccount(); } catch (e) { S.errors.account = e.message; S.account = broker.localAccount(st, S.prices); }
  } else S.account = broker.localAccount(st, S.prices);
  S.breaker = broker.breakerState(st, S.account);
  S.cAccount = broker.localAccount(st, S.prices, 'crypto');
  S.cBreaker = broker.breakerState(st, S.cAccount, 'crypto');
  S.gAccount = broker.localAccount(st, S.prices, 'gold');
  S.gBreaker = broker.breakerState(st, S.gAccount, 'gold');
  return S.account;
}

// Alpaca bracket legs fill on Alpaca's side; mirror closed positions into our journal.
async function syncAlpacaTrades() {
  const open = store.openTrades().filter((t) => t.broker === 'alpaca');
  if (!open.length || !hasAlpaca()) return;
  try {
    const positions = await alpaca('GET', '/v2/positions');
    const held = new Set(positions.map((p) => p.symbol));
    for (const t of open) {
      if (held.has(t.symbol) || Date.now() - t.opened_at < 60000) continue;
      const orders = await alpaca('GET', `/v2/orders?status=closed&symbols=${t.symbol}&limit=20&nested=true&direction=desc`);
      const fill = orders.flatMap((o) => [o, ...(o.legs || [])]).find((o) => o.side === 'sell' && o.status === 'filled');
      const price = fill ? Number(fill.filled_avg_price) : S.prices[t.symbol] ?? t.entry;
      const closed = store.closeTrade(t.id, price, fill?.type === 'limit' ? 'Target hit (2R)' : fill?.type === 'stop' ? 'Stop loss hit' : 'Closed at Alpaca');
      if (closed) onTradeClosed(closed);
    }
  } catch (e) { S.errors.alpacaSync = e.message; }
}

function onTradeClosed(t, quiet = false) {
  const win = t.pnl >= 0;
  event('trade', `${win ? 'WIN' : 'LOSS'} ${dsym(t.symbol)}: ${t.reason} at $${fp(t.exit)}, ${money(t.pnl)}`, t.symbol, t);
  if (!quiet) notify(`${win ? '✅' : '🔻'} <b>${dsym(t.symbol)} closed</b>: ${tg.esc(t.reason)}\nExit $${fp(t.exit)} · P&amp;L <b>${money(t.pnl)}</b> (${fq(t.qty)} ${unit(t.symbol)})`);
}

function notify(html, buttons) {
  const chat = settings().telegramChatId;
  if (!chat) return;
  tg.send(chat, html, buttons).catch((e) => { S.errors.telegram = e.message; });
}

// ---------------- signals ----------------
function signalHtml(sig) {
  if (sig.kind === 'scalp') return scalpHtml(sig);
  const dot = sig.action === 'BUY' ? '🟢' : sig.action === 'SELL' ? '🔴' : '🟠';
  const lines = [
    `${dot} <b>${sig.strength.toUpperCase()} ${sig.action}</b> · <b>${dsym(sig.symbol)}</b> $${fp(sig.price)}${badge(sig.symbol)}`,
    `<i>${tg.esc(sig.setup)}</i> · ${uae(sig.ts)} UAE · score ${sig.score}`,
    '', '<b>Why</b>',
    ...sig.reasons.map((r) => `${r.good ? '✅' : '⚠️'} ${tg.esc(r.text)}`),
    '', `<b>Why it matters</b>\n${tg.esc(sig.matters)}`,
  ];
  if (sig.plan) {
    const p = sig.plan;
    lines.push('', `<b>Paper plan</b>\nBuy ${fq(p.qty)} ${unit(sig.symbol)} ≈ ${money(p.positionUsd)}\nStop $${fp(p.stop)} · Target $${fp(p.target)} (2R)\nRisk ${money(p.riskUsd)} to make ${money(p.rewardUsd)}`);
    if (p.note) lines.push(`<i>${tg.esc(p.note)}</i>`);
  }
  lines.push('', '<i>Educational signal, not financial advice. Expires in 15 min.</i>');
  return lines.join('\n');
}

/** Short, phone-first alert for 1-minute scalps. */
function scalpHtml(sig) {
  const p = sig.plan; const short = sig.action === 'SHORT'; const name = dsym(sig.symbol);
  const lines = [
    `⚡${short ? '🔻' : '🟢'} <b>QUICK ${short ? 'SHORT' : 'LONG'}</b> (${sig.strength}) · <b>${name}</b> $${fp(sig.price)}`,
    `<i>${tg.esc(sig.setup)}</i> · ${uae(sig.ts)} UAE · score ${sig.score}`, '',
    ...sig.reasons.slice(0, 5).map((r) => `${r.good ? '✅' : '⚠️'} ${tg.esc(r.text)}`),
  ];
  if (p) {
    lines.push('', `<b>Plan</b>: ${short ? 'short' : 'buy'} ${fq(p.qty)} ${name} ≈ ${money(p.positionUsd)}`,
      `Stop $${fp(p.stop)} · Target $${fp(p.target)} (${p.rr}R)`,
      `Risk ${money(p.riskUsd)} → make ${money(p.rewardUsd)} after ${money(p.feesUsd)} fees · ${p.holdMin ? `auto-exit in ${p.holdMin} min` : 'runs until target or stop'}`);
    if (short) lines.push('<i>Short = you profit if the price falls.</i>');
  }
  if (sig.blockers?.length) lines.push('', ...sig.blockers.map((b) => `⛔ ${tg.esc(b)}`));
  lines.push('', sig.fast ? '<i>⚡ Fast mode · 1-min candles. Tap within 2 minutes or it expires. Fake money, practice only.</i>' : '<i>15-min candles. Tap within 3 minutes or it expires. Fake money.</i>');
  return lines.join('\n');
}

function publishSignal(sig) {
  store.saveSignal(sig);
  broadcast('signal', { ...sig, status: 'new' });
  event('signal', `${sig.strength.toUpperCase()} ${sig.kind === 'scalp' ? 'SCALP ' : ''}${sig.action} ${dsym(sig.symbol)} · ${sig.setup} @ $${fp(sig.price)}`, sig.symbol, { id: sig.id });
  const st = settings();
  if (sig.kind === 'scalp') {
    const levels = st.scalpAlertLevel === 'medium' ? ['strong', 'medium'] : ['strong'];
    if (!levels.includes(sig.strength) || sig.blockers?.length) return;
    if (st.scalpAuto && sig.strength === 'strong') {
      approveSignal(sig.id, 'auto-scalp')
        .then((msg) => notify(`🤖 <b>Auto-scalp taken</b>\n${tg.esc(msg)}\n\n${scalpHtml(sig).split('\n').slice(0, 8).join('\n')}`, [[{ text: `Close ${dsym(sig.symbol)} now`, callback_data: `close:${store.openTrades().find((t) => t.symbol === sig.symbol)?.id ?? 'x'}` }]]))
        .catch((e) => event('system', `Auto-scalp skipped ${dsym(sig.symbol)}: ${e.message}`, sig.symbol));
      return;
    }
    const short = sig.action === 'SHORT';
    notify(scalpHtml(sig), [[{ text: `${short ? '🔻 Paper short' : '🟢 Paper long'} ${fq(sig.plan.qty)} ${dsym(sig.symbol)}`, callback_data: `buy:${sig.id}` }, { text: 'Skip', callback_data: `skip:${sig.id}` }]]);
    return;
  }
  if (sig.strength === 'weak' || !st.telegramLevels.includes(sig.strength)) return;
  let buttons;
  if (sig.action === 'BUY' && sig.plan?.qty > 0) buttons = [[{ text: `Paper buy ${fq(sig.plan.qty)} ${dsym(sig.symbol)}`, callback_data: `buy:${sig.id}` }, { text: 'Skip', callback_data: `skip:${sig.id}` }]];
  if (sig.action === 'SELL' && sig.tradeId) buttons = [[{ text: `Close ${dsym(sig.symbol)} now`, callback_data: `close:${sig.tradeId}` }, { text: 'Keep', callback_data: `skip:${sig.id}` }]];
  notify(signalHtml(sig), buttons);
}

async function approveSignal(id, via = 'dashboard') {
  const sig = store.getSignal(id);
  if (!sig) throw new Error('Signal not found');
  if (sig.status !== 'new') throw new Error(`Signal already ${sig.status}`);
  if (Date.now() > sig.expiresAt) { store.setSignalStatus(id, 'expired'); throw new Error(`Signal expired (older than ${sig.kind === 'scalp' ? '3' : '15'} min). Wait for a fresh setup.`); }
  if (sig.kind === 'scalp') return approveScalp(sig, via);
  if (sig.action !== 'BUY' || !sig.plan) throw new Error('Only BUY signals can be paper-traded');
  const st = settings();
  await refreshAccount();
  const crypto = isCrypto(sig.symbol);
  const acct = acctOf(sig.symbol), brk = brkOf(sig.symbol);
  if (brk.blocked) throw new Error(brk.reason);
  if (store.openTrades().some((t) => t.symbol === sig.symbol)) throw new Error(`Already holding ${dsym(sig.symbol)}`);
  const price = S.prices[sig.symbol] ?? sig.price;
  if (price <= sig.plan.stop) throw new Error(`Price ($${fp(price)}) is already at or below the stop. Setup failed.`);
  const plan = sizePlan({ entry: price, stop: sig.plan.chartStop ?? sig.plan.stop, equity: acct.equity, cash: acct.cash, settings: stFor(sig.symbol, st), crypto });
  if (!plan || plan.qty <= 0) throw new Error('Size rounds to 0');
  const r = await broker.buy({ symbol: sig.symbol, qty: plan.qty, entry: plan.entry, stop: plan.stop, target: plan.target, signalId: id, settings: st });
  store.setSignalStatus(id, 'taken');
  broadcast('signal-status', { id, status: 'taken' });
  const msg = `Paper BUY ${fq(plan.qty)} ${dsym(sig.symbol)} @ $${fp(plan.entry)} · stop $${fp(plan.stop)} · target $${fp(plan.target)} (${r.broker}, via ${via})`;
  event('order', msg, sig.symbol, { tradeId: r.id });
  await afterTradeChange();
  return msg;
}

async function approveScalp(sig, via) {
  const st = settings();
  if (st.scalpMode === false) throw new Error('Scalping is off. Type "scalp on" to turn it on.');
  await refreshAccount();
  const acct = acctOf(sig.symbol);
  const brk = broker.breakerState(st, acct, broker.marketOf(sig.symbol), 'scalp');
  if (brk.blocked) throw new Error(brk.reason);
  if (store.openTrades().some((t) => t.symbol === sig.symbol)) throw new Error(`Already holding ${dsym(sig.symbol)}`);
  const side = sig.plan.side; const short = side === 'short';
  // Fix (11 Dec review): coins move together. 4 longs opened in the same minute all lost together. One crypto bet per direction.
  if (!isGold(sig.symbol)) {
    const same = store.openTrades().find((t) => isCrypto(t.symbol) && !isGold(t.symbol) && (t.side || 'long') === side);
    if (same) throw new Error(`Already ${short ? 'short' : 'long'} ${dsym(same.symbol)}. Coins move together, so this would double the same bet. Skipped.`);
  }
  const price = S.prices[sig.symbol] ?? sig.price;
  if (short ? price >= sig.plan.stop : price <= sig.plan.stop) throw new Error(`Price ($${fp(price)}) already hit the stop. Scalp failed, nothing bought.`);
  const done = (short ? sig.price - price : price - sig.price) / Math.abs(sig.plan.target - sig.price);
  if (done > 0.5) throw new Error(`Missed it: price already moved ${Math.round(done * 100)}% of the way to the target. Don't chase.`);
  const sst = sig.fast ? { ...stFor(sig.symbol, st), scalpRiskPct: st.fastRiskPct ?? 0.25, scalpHoldMin: st.fastHoldMin ?? 0 } : stFor(sig.symbol, st);
  const plan = sizeScalp({ entry: price, stop: sig.plan.chartStop ?? sig.plan.stop, side, equity: acct.equity, cash: acct.cash, settings: sst });
  if (!plan || plan.qty <= 0) throw new Error('Size rounds to 0');
  const r = await broker.buy({ symbol: sig.symbol, qty: plan.qty, entry: plan.entry, stop: plan.stop, target: plan.target, signalId: sig.id, settings: st, side, kind: 'scalp', maxUntil: plan.holdMin ? Date.now() + plan.holdMin * 60000 : null });
  store.setSignalStatus(sig.id, 'taken');
  broadcast('signal-status', { id: sig.id, status: 'taken' });
  const msg = `Paper ${short ? 'SHORT' : 'LONG'} scalp ${fq(plan.qty)} ${dsym(sig.symbol)} @ $${fp(plan.entry)} · stop $${fp(plan.stop)} · target $${fp(plan.target)} · ${plan.holdMin ? `auto-exit in ${plan.holdMin} min` : 'runs until target or stop'} (via ${via})`;
  event('order', msg, sig.symbol, { tradeId: r.id });
  await afterTradeChange();
  return msg;
}

/** Manual short from Telegram: "short BTC", "short 0.5 SOL", "short ETH stop 1500". Crypto only. */
async function manualShort({ symbol, qty, stop }) {
  if (!isCrypto(symbol)) return 'Shorting is for crypto and gold only on this desk (US stock shorts need a margin account). Try <code>short BTC</code> or <code>short gold</code>.';
  const st = settings();
  await refreshAccount();
  const acct = acctOf(symbol);
  const brk = broker.breakerState(st, acct, broker.marketOf(symbol), 'scalp');
  if (brk.blocked) return `⛔ ${tg.esc(brk.reason)}`;
  if (store.openTrades().some((t) => t.symbol === symbol)) return `You already hold ${dsym(symbol)}. Close it first.`;
  const bars = S.bars1[symbol] ?? (await getScalpBars([symbol]))[symbol];
  const s = bars && scalpMetrics(bars);
  if (!s) return `No 1-minute data for ${dsym(symbol)}.`;
  const price = s.price;
  const stp = stop ?? rp(price + s.atr * 1.5);
  if (stp <= price) return `For a short the stop must be ABOVE the price ($${fp(price)}).`;
  let plan = sizeScalp({ entry: price, stop: stp, side: 'short', equity: acct.equity, cash: acct.cash, settings: stFor(symbol, st) });
  if (plan && qty) plan = { ...plan, qty: Math.min(floorQty(qty, true), floorQty(acct.cash / price, true)) };
  if (!plan?.qty) return 'Size rounds to 0.';
  const r = await broker.buy({ symbol, qty: plan.qty, entry: plan.entry, stop: plan.stop, target: plan.target, settings: st, side: 'short', kind: 'scalp', maxUntil: plan.holdMin ? Date.now() + plan.holdMin * 60000 : null });
  const msg = `Paper SHORT ${fq(plan.qty)} ${dsym(symbol)} @ $${fp(plan.entry)} · stop $${fp(plan.stop)} · target $${fp(plan.target)} · ${plan.holdMin ? `auto-exit in ${plan.holdMin} min` : 'runs until target or stop'}`;
  event('order', msg, symbol, { tradeId: r.id });
  await afterTradeChange();
  return { html: `🔻 <b>${tg.esc(msg)}</b>\nYou make money if ${dsym(symbol)} falls. Max risk ≈ ${money(plan.riskUsd)} incl. fees.`, buttons: [[{ text: `Close ${dsym(symbol)} now`, callback_data: `close:${r.id}` }]] };
}

function scalpStats() {
  const st = settings(); const since = utcDayStart();
  const today = store.allTrades(1000).filter((t) => t.kind === 'scalp' && t.opened_at >= since);
  const closed = today.filter((t) => t.status === 'closed');
  const wins = closed.filter((t) => t.pnl > 0).length;
  const pnl = closed.reduce((s, t) => s + t.pnl, 0);
  const fee = closed.reduce((s, t) => s + store.fees(t, t.exit), 0);
  const open = today.filter((t) => t.status === 'open');
  return [
    `⚡ <b>Quick trades today</b> (since 4:00 UAE)`,
    `Mode: ${st.scalpMode === false ? 'OFF' : 'ON'} · fast (1-min) ${st.fastMode ? `ON, ≤${st.fastPer30 ?? 10}/30 min` : 'off'} · auto ${st.scalpAuto ? 'ON 🤖' : 'off'} · alerts: ${st.scalpAlertLevel === 'medium' ? 'strong + medium' : 'strong only'}`,
    `Trades: ${today.length}/${st.scalpMaxPerDay ?? 10} · closed ${closed.length} · won ${wins}${closed.length ? ` (${Math.round((wins / closed.length) * 100)}%)` : ''}`,
    `P&amp;L after fees: <b>${money(pnl)}</b> · fees paid ${money(fee)}`,
    ...open.map((t) => { const p = S.prices[t.symbol] ?? t.entry; return `• open ${t.side === 'short' ? 'SHORT' : 'LONG'} ${fq(t.qty)} ${dsym(t.symbol)} @ $${fp(t.entry)} → $${fp(p)} · ${money(store.netPnl(t, p))} · ${Math.max(0, Math.round((t.max_until - Date.now()) / 60000))} min left`; }),
    ...closed.slice(0, 6).map((t) => `${t.pnl >= 0 ? '✅' : '🔻'} ${t.side === 'short' ? 'S' : 'L'} ${dsym(t.symbol)} ${money(t.pnl)} · ${tg.esc(t.reason)}`),
  ].join('\n');
}

async function skipSignal(id) {
  const sig = store.getSignal(id);
  if (!sig) throw new Error('Signal not found');
  if (sig.status === 'new') { store.setSignalStatus(id, 'skipped'); broadcast('signal-status', { id, status: 'skipped' }); }
  event('signal', `Skipped ${sig.action} ${dsym(sig.symbol)} (${sig.setup})`, sig.symbol);
  return `Skipped ${dsym(sig.symbol)}`;
}

async function closeTradeById(id, reason = 'Closed manually', quiet = false) {
  const t = store.openTrades().find((x) => x.id === id);
  if (!t) throw new Error('Position not open');
  const price = S.prices[t.symbol] ?? t.entry;
  const closed = await broker.sell(t, price, reason);
  if (closed) onTradeClosed(closed, quiet);
  await afterTradeChange();
  const pnl = closed?.pnl ?? 0;
  if (t.side === 'short') return `Closed short ${fq(t.qty)} ${dsym(t.symbol)} at $${fp(price)} (shorted at $${fp(t.entry)}): ${pnl >= 0 ? 'profit' : 'loss'} ${money(pnl)} after fees`;
  return `Sold ${fq(t.qty)} ${dsym(t.symbol)} at $${fp(price)} (bought $${fp(t.entry)}): ${pnl >= 0 ? 'profit' : 'loss'} ${money(pnl)}`;
}

async function afterTradeChange() {
  await refreshAccount();
  broadcast('trades', { trades: store.allTrades(200), account: S.account, breaker: S.breaker, cryptoAccount: S.cAccount, cryptoBreaker: S.cBreaker, goldAccount: S.gAccount, goldBreaker: S.gBreaker });
}

// ---------------- loops ----------------
async function marketLoop() {
  const st = settings();
  const syms = symbols();
  const status = marketStatus();
  try {
    const got = await getBars(syms, '5m');
    Object.assign(S.bars5, got);
    S.errors.market = Object.keys(got).length ? null : 'No price data returned';
  } catch (e) { S.errors.market = e.message; }

  const nowSec = Date.now() / 1000;
  for (const sym of syms) {
    const bars = S.bars5[sym];
    if (!bars?.length) continue;
    S.metrics[sym] = computeMetrics(bars);
    S.prices[sym] = S.metrics[sym]?.price;
  }

  // Local bracket orders (stop / target)
  for (const t of broker.checkBrackets(S.prices)) onTradeClosed(t);
  await syncAlpacaTrades();
  await refreshAccount();

  // Evaluate signals on newly completed bars
  const spyDone = S.bars5.SPY?.filter((b) => b.t + 300 <= nowSec);
  const spy = spyDone?.length ? computeMetrics(spyDone) : null;
  const open = store.openTrades();
  const today = nyDate();
  for (const sym of st.watchlist) {
    const done = S.bars5[sym]?.filter((b) => b.t + 300 <= nowSec);
    if (!done?.length) continue;
    const lastT = done[done.length - 1].t;
    if (!S.warm.has(sym)) { S.warm.add(sym); S.lastEval[sym] = lastT; continue; } // never alert on stale bars at startup
    if (lastT <= (S.lastEval[sym] ?? 0)) continue;
    S.lastEval[sym] = lastT;
    const m = computeMetrics(done);
    if (m.date !== today) continue;
    const earn = S.earnings.find((e) => e.symbol === sym && (e.date === today || e.date === nextDay(today)));
    const sigs = evaluate(sym, {
      m, spy, market: status, settings: st, equity: S.account.equity, cash: S.account.cash,
      position: open.find((t) => t.symbol === sym) || null, breaker: S.breaker,
      news24: store.newsSince(sym, Date.now() - 86400000),
      earningsSoon: earn ? { when: earn.date === today ? 'today' : 'tomorrow' } : null, fired: S.fired,
    });
    sigs.forEach(publishSignal);
  }

  // Expire stale signals
  for (const s of store.recentSignals(50)) {
    if (s.status === 'new' && Date.now() > s.expiresAt) { store.setSignalStatus(s.id, 'expired'); broadcast('signal-status', { id: s.id, status: 'expired' }); }
  }

  S.lastMarketRun = Date.now();
  broadcast('market', marketPayload());
  scheduledMessages(status);
}

const nextDay = (d) => new Date(Date.parse(`${d}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);

async function newsLoop() {
  const st = settings();
  try {
    const items = await fetchNews(symbols());
    const held = new Set(store.openTrades().map((t) => t.symbol));
    const fresh = [];
    for (const n of items) if (store.upsertNews(n)) fresh.push(n);
    if (S.newsWarm) {
      for (const n of fresh.sort((a, b) => a.ts - b.ts)) {
        broadcast('news', n);
        if (Date.now() - n.ts > 3 * 3600000) continue; // old story newly indexed
        const heldSym = n.symbols.find((s) => held.has(s));
        if (heldSym && n.tone === 'negative') {
          const t = store.openTrades().find((x) => x.symbol === heldSym);
          publishSignal({
            id: crypto.randomUUID(), ts: Date.now(), symbol: heldSym, action: 'SELL', strength: 'strong', setup: 'Negative news on your position', score: 7,
            price: S.prices[heldSym] ?? t.entry, barTime: null, reasons: [{ text: `"${n.headline}" (${n.source})`, good: true }, { text: 'You hold this stock right now.', good: true }],
            matters: 'Bad news can trigger fast selling. Protect your capital first and re-enter later if the setup returns.', plan: null, blockers: [], tradeId: t.id, snapshot: {}, expiresAt: Date.now() + 15 * 60000,
          });
        } else if (st.newsAlerts && n.tone !== 'neutral') {
          const sym = n.symbols[0];
          const last = S.newsAlertAt.get(sym) || 0;
          if (Date.now() - last < 30 * 60000) continue;
          S.newsAlertAt.set(sym, Date.now());
          store.markNewsAlerted(n.id);
          event('news', `${n.tone === 'positive' ? 'Positive' : 'Negative'} news ${n.symbols.join(', ')}: ${n.headline}`, sym, { id: n.id });
          notify(`📰 <b>${n.symbols.join(', ')}</b> · ${n.tone === 'positive' ? 'positive' : 'negative'} news\n${tg.esc(n.headline)}\n<i>${tg.esc(n.source)}</i> · <a href="${tg.esc(n.url)}">read</a>\n\n<i>Why it matters: news moves price, but wait for a chart setup to confirm before acting.</i>`);
        }
      }
    }
    S.newsWarm = true;
    S.errors.news = null;
  } catch (e) { S.errors.news = e.message; }
  S.lastNewsRun = Date.now();
}

async function earningsLoop() {
  const from = nyDate();
  const to = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const r = await fetchEarnings(from, to).catch((e) => ({ rows: [], note: e.message }));
  S.earnings = r.rows; S.earningsNote = r.note;
  broadcast('earnings', { rows: S.earnings, note: S.earningsNote });
}

// ---------------- crypto loops (24/7) ----------------
async function cryptoLoop() {
  const st = settings();
  const syms = [...new Set(['BTC-USD', ...st.cryptoWatchlist, ...goldSyms()])];
  try {
    const got = await getBars(syms, '5m');
    Object.assign(S.bars5, got);
    S.errors.crypto = Object.keys(got).length ? null : 'No crypto data returned';
  } catch (e) { S.errors.crypto = e.message; }
  S.fearGreed = await fearGreed();
  const nowSec = Date.now() / 1000;
  for (const sym of syms) {
    const bars = S.bars5[sym];
    if (!bars?.length) continue;
    S.metrics[sym] = computeMetrics(bars, { crypto: true });
    S.prices[sym] = S.metrics[sym]?.price;
  }
  for (const t of broker.checkBrackets(S.prices)) onTradeClosed(t);
  await refreshAccount();

  const btcDone = S.bars5['BTC-USD']?.filter((b) => b.t + 300 <= nowSec);
  const btc = btcDone?.length ? computeMetrics(btcDone, { crypto: true }) : null;
  const open = store.openTrades();
  for (const sym of [...st.cryptoWatchlist, ...goldSyms()]) {
    const all = S.bars5[sym];
    const done = all?.filter((b) => b.t + 300 <= nowSec);
    if (!done?.length) continue;
    const lastT = done[done.length - 1].t;
    if (!S.warm.has(sym)) { S.warm.add(sym); S.lastEval[sym] = lastT; continue; }
    if (lastT <= (S.lastEval[sym] ?? 0)) continue;
    S.lastEval[sym] = lastT;
    const m = computeMetrics(done, { crypto: true });
    const gold = isGold(sym); const acct = acctOf(sym);
    const sigs = evaluate(sym, {
      m, spy: gold ? null : btc, market: { state: 'open' }, settings: stFor(sym, st), equity: acct.equity, cash: acct.cash,
      position: open.find((t) => t.symbol === sym) || null, breaker: brkOf(sym), crypto: true, fearGreed: gold ? null : S.fearGreed,
      news24: store.newsSince(sym, Date.now() - 86400000), earningsSoon: null, fired: S.fired,
    });
    sigs.forEach(publishSignal);
    moveAlert(sym, done);
  }
  S.lastCryptoRun = Date.now();
  broadcast('market', marketPayload());
}

/** Quick-trade scan (every 10 s, 15-minute candles): live prices, stop/target/time exits, new scalp setups. */
async function scalpLoop() {
  const st = settings();
  S.lastScalpRun = Date.now();
  if (st.scalpMode === false || !S.cAccount) return;
  const syms = [...new Set(['BTC-USD', ...st.cryptoWatchlist, ...goldSyms()])];
  const got = await getScalpBars(syms);
  if (!Object.keys(got).length) { S.errors.scalp = 'No 1-minute data from Binance'; return; }
  S.errors.scalp = null;
  Object.assign(S.bars1, got);
  for (const sym of syms) { const b = got[sym]; if (b?.length) S.prices[sym] = b[b.length - 1].c; }
  const closedNow = broker.checkBrackets(S.prices);
  for (const t of closedNow) onTradeClosed(t);
  if (closedNow.length) await afterTradeChange();

  const nowSec = Date.now() / 1000;
  const doneOf = (sym) => got[sym]?.filter((b) => b.t + 900 <= nowSec);
  const btcDone = doneOf('BTC-USD');
  const btc = btcDone?.length ? scalpMetrics(btcDone) : null;
  const open = store.openTrades();
  const brkFor = { crypto: broker.breakerState(st, S.cAccount, 'crypto', 'scalp'), gold: broker.breakerState(st, S.gAccount, 'gold', 'scalp') };
  for (const sym of [...st.cryptoWatchlist, ...goldSyms()]) {
    const done = doneOf(sym);
    if (!done?.length) continue;
    const lastT = done[done.length - 1].t;
    if (!S.scalpWarm.has(sym)) { S.scalpWarm.add(sym); S.scalpEval[sym] = lastT; continue; }
    if (lastT <= (S.scalpEval[sym] ?? 0)) continue;
    S.scalpEval[sym] = lastT;
    if (Date.now() - (S.scalpCool.get(sym) || 0) < 75 * 60000) continue; // 5 candles
    const sig = evaluateScalp(sym, done, {
      settings: stFor(sym, st), equity: acctOf(sym).equity, cash: acctOf(sym).cash, m5: S.metrics[sym], btc: isGold(sym) ? null : btc,
      holding: open.some((t) => t.symbol === sym), breaker: brkFor[broker.marketOf(sym)],
    });
    if (!sig) continue;
    S.scalpCool.set(sym, Date.now());
    publishSignal(sig);
  }
}

/** Fast mode: every 10 s, check each coin + gold for a newly closed 1-minute candle. At most fastPer30 alerts per 30 min. */
async function fastLoop() {
  const st = settings();
  S.lastFastRun = Date.now();
  if (!st.fastMode || st.scalpMode === false || !S.cAccount || !S.gAccount) return;
  const syms = [...new Set(['BTC-USD', ...st.cryptoWatchlist, ...goldSyms()])];
  const got = await getFastBars(syms);
  if (!Object.keys(got).length) { S.errors.fast = 'No 1-minute data from Binance'; return; }
  S.errors.fast = null;
  for (const sym of syms) { const b = got[sym]; if (b?.length) S.prices[sym] = b[b.length - 1].c; }
  const closedNow = broker.checkBrackets(S.prices);
  for (const t of closedNow) onTradeClosed(t);
  if (closedNow.length) await afterTradeChange();

  const nowSec = Date.now() / 1000;
  const doneOf = (sym) => got[sym]?.filter((b) => b.t + 60 <= nowSec);
  const btcDone = doneOf('BTC-USD');
  const btc = btcDone?.length ? fastMetrics(btcDone) : null;
  const open = store.openTrades();
  const brkFor = { crypto: broker.breakerState(st, S.cAccount, 'crypto', 'scalp'), gold: broker.breakerState(st, S.gAccount, 'gold', 'scalp') };
  const found = [];
  for (const sym of [...st.cryptoWatchlist, ...goldSyms()]) {
    const done = doneOf(sym);
    if (!done?.length) continue;
    const lastT = done[done.length - 1].t;
    if (!S.fastWarm.has(sym)) { S.fastWarm.add(sym); S.fastEval[sym] = lastT; continue; }
    if (lastT <= (S.fastEval[sym] ?? 0)) continue;
    S.fastEval[sym] = lastT;
    if (Date.now() - (S.fastCool.get(sym) || 0) < (st.fastCooldownMin ?? 4) * 60000) continue;
    const sig = evaluateFast(sym, done, {
      settings: stFor(sym, st), equity: acctOf(sym).equity, cash: acctOf(sym).cash, btc: isGold(sym) ? null : btc,
      holding: open.some((t) => t.symbol === sym), breaker: brkFor[broker.marketOf(sym)],
    });
    if (sig) found.push(sig);
  }
  // Best setups first; respect the 30-minute alert budget.
  S.fastSent = S.fastSent.filter((t) => Date.now() - t < 30 * 60000);
  const sidesSent = new Set(); // one coin alert per direction per round (they move together)
  for (const sig of found.sort((a, b) => b.score - a.score)) {
    if (!isGold(sig.symbol)) { const k = sig.action; if (sidesSent.has(k)) continue; sidesSent.add(k); }
    const sendable = !sig.blockers?.length;
    if (sendable && S.fastSent.length >= (st.fastPer30 ?? 10)) continue;
    S.fastCool.set(sig.symbol, Date.now());
    if (sendable) S.fastSent.push(Date.now());
    publishSignal(sig);
  }
}

/** Fast move (30 min) on a coin → alert with the headlines most likely behind it. */
function moveAlert(sym, bars) {
  if (bars.length < 8) return;
  const now = bars[bars.length - 1].c, then = bars[bars.length - 7].c;
  const chg = ((now - then) / then) * 100;
  const limit = isGold(sym) ? 0.8 : ['BTC-USD', 'ETH-USD'].includes(sym) ? 2 : 3;
  if (Math.abs(chg) < limit) return;
  if (Date.now() - (S.moveAlertAt.get(sym) || 0) < 60 * 60000) return;
  S.moveAlertAt.set(sym, Date.now());
  const why = store.recentNews(400).filter((n) => Date.now() - n.ts < 3 * 3600000 && (n.symbols.includes(sym) || (!isGold(sym) && n.symbols.includes('CRYPTO'))))
    .sort((a, b) => (b.symbols.includes(sym) - a.symbols.includes(sym)) || (b.ts - a.ts)).slice(0, 3);
  const up = chg > 0;
  const name = dsym(sym);
  event('move', `${name} ${up ? 'jumped' : 'dropped'} ${Math.abs(chg).toFixed(1)}% in 30 min (now $${fp(now)})`, sym, { chg });
  const held = store.openTrades().find((t) => t.symbol === sym);
  notify([
    `${up ? '🚀' : '⚡'} <b>${name} ${up ? '+' : '−'}${Math.abs(chg).toFixed(1)}% in 30 min</b> · now $${fp(now)}`,
    '', why.length ? `<b>Likely why</b> (latest ${isGold(sym) ? 'gold' : 'crypto'} news)` : '<b>Likely why</b>: no matching headline yet. Moves often come before the news, or from big traders and liquidations.',
    ...why.map((n) => `${toneDot(n.tone)} <a href="${tg.esc(n.url)}">${tg.esc(n.headline.slice(0, 120))}</a> <i>${tg.esc(n.source)}</i>`),
    '', held ? `⚠️ You hold ${fq(held.qty)} ${name} (entry $${fp(held.entry)}, stop $${fp(held.stop)}).` : `<i>Don't chase it. Fast moves often snap back. Wait for a setup.</i>`,
  ].join('\n'), held ? [[{ text: `Sell ${name} now`, callback_data: `close:${held.id}` }]] : [[{ text: `Analyze ${name}`, callback_data: `an:${sym}` }]]);
}

async function cryptoNewsLoop() {
  const st = settings();
  try {
    const { items, error } = await fetchCryptoNews(st.cryptoWatchlist);
    const fresh = [];
    for (const n of items) if (store.upsertNews(n)) fresh.push(n);
    if (S.cNewsWarm) {
      const open = store.openTrades();
      for (const n of fresh.sort((a, b) => a.ts - b.ts)) {
        broadcast('news', n);
        if (Date.now() - n.ts > 3 * 3600000) continue;
        const held = open.find((t) => n.symbols.includes(t.symbol));
        if (held && n.tone === 'negative') {
          publishSignal({
            id: crypto.randomUUID(), ts: Date.now(), symbol: held.symbol, action: 'SELL', strength: 'strong', setup: 'Negative news on your position', score: 7,
            price: S.prices[held.symbol] ?? held.entry, barTime: null, reasons: [{ text: `"${n.headline}" (${n.source})`, good: true }, { text: 'You hold this coin right now.', good: true }],
            matters: 'Crypto reacts to bad news within minutes. Protect your capital first and re-enter later if the setup returns.', plan: null, blockers: [], tradeId: held.id, snapshot: {}, expiresAt: Date.now() + 15 * 60000,
          });
        } else if (st.newsAlerts && n.tone !== 'neutral' && !n.symbols.includes('CRYPTO')) {
          const sym = n.symbols[0];
          if (Date.now() - (S.newsAlertAt.get(sym) || 0) < 30 * 60000) continue;
          S.newsAlertAt.set(sym, Date.now());
          store.markNewsAlerted(n.id);
          const m = S.metrics[sym];
          event('news', `${n.tone === 'positive' ? 'Positive' : 'Negative'} news ${n.symbols.map(dsym).join(', ')}: ${n.headline}`, sym, { id: n.id });
          notify(`🪙📰 <b>${n.symbols.map(dsym).join(', ')}</b> · ${n.tone} news${m ? ` · now $${fp(m.price)} (${m.changePct >= 0 ? '+' : ''}${m.changePct?.toFixed(1)}% 24h)` : ''}\n${tg.esc(n.headline)}\n<i>${tg.esc(n.source)}</i> · <a href="${tg.esc(n.url)}">read</a>\n\n<i>Crypto often moves before the headline. Check the chart before acting.</i>`,
            [[{ text: `Analyze ${dsym(sym)}`, callback_data: `an:${sym}` }]]);
        }
      }
    }
    S.cNewsWarm = true;
    S.errors.cryptoNews = error;
  } catch (e) { S.errors.cryptoNews = e.message; }
  S.lastCryptoNewsRun = Date.now();
}

/** Gold headlines (Yahoo GC=F + GLD): sell alert if you hold gold and news turns negative, else a news ping. */
async function goldNewsLoop() {
  const st = settings();
  try {
    const { items, error } = await fetchGoldNews();
    const fresh = [];
    for (const n of items) if (store.upsertNews(n)) fresh.push(n);
    if (S.gNewsWarm) {
      const held = store.openTrades().find((t) => t.symbol === GOLD);
      for (const n of fresh.sort((a, b) => a.ts - b.ts)) {
        broadcast('news', n);
        if (Date.now() - n.ts > 3 * 3600000 || n.tone === 'neutral') continue;
        const bad = held && (held.side === 'short' ? n.tone === 'positive' : n.tone === 'negative');
        if (bad) {
          publishSignal({
            id: crypto.randomUUID(), ts: Date.now(), symbol: GOLD, action: 'SELL', strength: 'strong', setup: `${n.tone === 'negative' ? 'Negative' : 'Positive'} gold news against your position`, score: 7,
            price: S.prices[GOLD] ?? held.entry, barTime: null, reasons: [{ text: `"${n.headline}" (${n.source})`, good: true }, { text: `You hold a gold ${held.side === 'short' ? 'short' : 'long'} right now.`, good: true }],
            matters: 'Gold can move $20–40 in minutes on big news. Protect your capital first.', plan: null, blockers: [], tradeId: held.id, snapshot: {}, expiresAt: Date.now() + 15 * 60000,
          });
        } else if (st.newsAlerts) {
          if (Date.now() - (S.newsAlertAt.get(GOLD) || 0) < 30 * 60000) continue;
          S.newsAlertAt.set(GOLD, Date.now());
          store.markNewsAlerted(n.id);
          const m = S.metrics[GOLD];
          event('news', `${n.tone === 'positive' ? 'Positive' : 'Negative'} gold news: ${n.headline}`, GOLD, { id: n.id });
          notify(`🥇📰 <b>Gold</b> · ${n.tone} news${m ? ` · XAU $${fp(m.price)} (${m.changePct >= 0 ? '+' : ''}${m.changePct?.toFixed(2)}% 24h)` : ''}\n${tg.esc(n.headline)}\n<i>${tg.esc(n.source)}</i> · <a href="${tg.esc(n.url)}">read</a>\n\n<i>Check the chart before acting.</i>`,
            [[{ text: 'Analyze gold', callback_data: `an:${GOLD}` }]]);
        }
      }
    }
    S.gNewsWarm = true;
    S.errors.goldNews = error;
  } catch (e) { S.errors.goldNews = e.message; }
  S.lastGoldNewsRun = Date.now();
}

function scheduledMessages(status) {
  const st = settings();
  const key = (k) => `${status.nyDate}:${k}`;
  // Pre-market brief at 9:15 ET (6:15 pm UAE in winter)
  if (st.premarketBrief && status.trading && status.nyMinutes >= 555 && status.nyMinutes < 570 && !S.sentBriefs.has(key('pre'))) {
    S.sentBriefs.add(key('pre'));
    const movers = st.watchlist.map((s) => ({ s, m: S.metrics[s] })).filter((x) => x.m?.changePct != null);
    const earnToday = S.earnings.filter((e) => e.date === status.nyDate && st.watchlist.includes(e.symbol));
    const news = store.recentNews(80).filter((n) => Date.now() - n.ts < 16 * 3600000 && n.tone !== 'neutral').slice(0, 5);
    const html = [
      `🌅 <b>Pre-market brief</b> · US opens at ${uae(status.openAt)} UAE`, '',
      `<b>Risk today</b>: ${st.riskPct}% per trade, max ${st.maxTradesPerDay} trades, stop at −${st.dailyLossLimitPct}% day.`,
      earnToday.length ? `<b>Earnings today</b>: ${earnToday.map((e) => e.symbol).join(', ')}. Expect big moves.` : '<b>Earnings today</b>: none on your watchlist.',
      '', '<b>Yesterday</b>', ...movers.map((x) => `${x.s} ${x.m.changePct >= 0 ? '+' : ''}${x.m.changePct.toFixed(1)}%`),
      ...(news.length ? ['', '<b>News to know</b>', ...news.map((n) => `${n.tone === 'positive' ? '🟢' : '🔴'} ${n.symbols.join(',')}: ${tg.esc(n.headline.slice(0, 120))}`)] : []),
      '', '<i>Plan: no buys in the first 15 min. Wait for the opening range to form.</i>',
    ].join('\n');
    notify(html);
    event('brief', 'Pre-market brief sent');
  }
  // End-of-day summary 5 min after the close
  const closeMin = status.earlyClose ? 780 : 960;
  if (status.trading && status.nyMinutes >= closeMin + 5 && status.nyMinutes < closeMin + 60 && !S.sentBriefs.has(key('eod'))) {
    S.sentBriefs.add(key('eod'));
    const closed = store.tradesClosedSince(sessionStartMs());
    const pnl = closed.reduce((s, t) => s + t.pnl, 0);
    const wins = closed.filter((t) => t.pnl >= 0).length;
    const sigs = store.recentSignals(200).filter((s) => s.ts >= sessionStartMs());
    const stillOpen = store.openTrades();
    notify([
      `🌙 <b>Session summary</b> · ${status.nyDate}`, '',
      `Trades closed: ${closed.length} (${wins} wins) · P&amp;L <b>${money(pnl)}</b>`,
      `Signals: ${sigs.length} (${sigs.filter((s) => s.strength === 'strong').length} strong, ${sigs.filter((s) => s.status === 'taken').length} taken)`,
      `Account: ${money(S.account.equity)}`,
      stillOpen.length ? `⚠️ Still open: ${stillOpen.map((t) => t.symbol).join(', ')}. Day traders close before the bell.` : 'No positions held overnight. ✅',
      '', '<i>Review your trades in the dashboard journal before tomorrow.</i>',
    ].join('\n'));
    event('brief', 'End-of-day summary sent');
  }
}

function marketPayload() {
  const st = settings();
  return {
    status: marketStatus(), source: dataSource(), metrics: S.metrics, account: S.account, breaker: S.breaker,
    watchlist: st.watchlist, lastRun: S.lastMarketRun, errors: S.errors,
    cryptoWatchlist: st.cryptoWatchlist, cryptoAccount: S.cAccount, cryptoBreaker: S.cBreaker, fearGreed: S.fearGreed,
    cryptoSource: cryptoSource.name, cryptoLastRun: S.lastCryptoRun,
    goldWatchlist: goldSyms(), goldAccount: S.gAccount, goldBreaker: S.gBreaker, goldSource: 'binance-paxg', goldSpotOpen: goldSpotOpen(),
    scalp: { on: st.scalpMode !== false, auto: Boolean(st.scalpAuto), level: st.scalpAlertLevel || 'strong', lastRun: S.lastScalpRun, fast: Boolean(st.fastMode), fastPer30: st.fastPer30 ?? 10, fastLastRun: S.lastFastRun, fastSent30: S.fastSent.length },
    telegram: { ...tg.tgState, configured: hasTelegram(), paired: Boolean(st.telegramChatId) },
  };
}

// ---------------- manual paper trading (Telegram chat + dashboard) ----------------
async function metricsFor(symbol) {
  if (S.metrics[symbol]) return S.metrics[symbol];
  const bars = (await getBars([symbol], '5m'))[symbol];
  return bars?.length ? computeMetrics(bars, { crypto: isCrypto(symbol) }) : null;
}

/** Work out a paper buy without placing it (used by previews and by manualBuy). */
async function planBuy({ symbol, qty, stop }) {
  const st = stFor(symbol);
  const crypto = isCrypto(symbol);
  const ms = marketStatus();
  await refreshAccount();
  const acct = acctOf(symbol), brk = brkOf(symbol);
  const mkt = broker.marketOf(symbol);
  const list = listOf(mkt);
  if (!list.includes(symbol) && !S.metrics[symbol]) {
    const info = await checkSymbol(symbol);
    if (!info) throw new Error(crypto ? `Couldn't find coin ${dsym(symbol)} on Binance or Coinbase` : `Couldn't find ticker ${symbol}`);
  }
  const m = await metricsFor(symbol);
  if (!m?.atr) throw new Error(`No live price data for ${dsym(symbol)} yet`);
  const price = rp(m.price);
  const notes = [];
  let stopPx = stop;
  if (stopPx != null) {
    if (stopPx >= price) throw new Error(`Stop $${stopPx} must be below the price $${fp(price)}`);
  } else {
    // default: just under VWAP if price is above it, else 1.5 ATR below price; always 0.75–2.5 ATR away
    const anchor = price > m.vwap ? m.vwap - 0.1 * m.atr : price - 1.5 * m.atr;
    const dist = Math.min(Math.max(price - anchor, 0.75 * m.atr), 2.5 * m.atr);
    stopPx = rp(price - dist);
    notes.push(price > m.vwap ? `Stop set just under VWAP ($${fp(m.vwap)}).` : `Stop set 1.5× ATR below price (5-min ATR $${fp(m.atr)}).`);
  }
  const plan = sizePlan({ entry: price, stop: stopPx, equity: acct.equity, cash: acct.cash, settings: st, crypto });
  if (!plan) throw new Error('Could not size this trade');
  let shares = plan.qty;
  if (qty) {
    const maxByPos = floorQty((acct.equity * st.maxPositionPct) / 100 / price, crypto);
    const maxByCash = floorQty(acct.cash / price, crypto);
    shares = Math.min(qty, maxByPos, maxByCash);
    if (shares < qty) notes.push(`Reduced from ${fq(qty)} to ${fq(shares)} (max ${st.maxPositionPct}% of the account in one ${isGold(symbol) ? 'market' : crypto ? 'coin' : 'stock'}).`);
    const risk = shares * (price - stopPx);
    const budget = (acct.equity * st.riskPct) / 100;
    if (risk > budget * 1.5) notes.push(`⚠️ This risks ${money(risk)}, more than your ${st.riskPct}% rule (${money(budget)}). Smaller is safer.`);
  } else if (plan.note) notes.push(plan.note);
  if (price < m.vwap) notes.push('⚠️ You are buying below VWAP, against today\'s trend.');
  if (!crypto && S.earnings.some((e) => e.symbol === symbol && (e.date === ms.nyDate || e.date === nextDay(ms.nyDate)))) notes.push('⚠️ Earnings within a day: price can gap hard.');
  if (mkt === 'gold' && !goldSpotOpen()) notes.push('⚠️ The real gold market is closed right now (weekend or daily break). PAXG still trades but thinly, so prices can jump when gold reopens.');
  if (mkt === 'crypto' && S.fearGreed?.value != null && (S.fearGreed.value <= 20 || S.fearGreed.value >= 80)) notes.push(`⚠️ Fear & Greed is ${S.fearGreed.value} (${S.fearGreed.label}): expect sharp swings.`);
  const target = rp(price + (price - stopPx) * 2);
  const blockers = [];
  if (!crypto && ms.state !== 'open') blockers.push(`US market is ${ms.state === 'pre' ? 'in pre-market' : 'closed'}. Paper buys fill only during regular hours${ms.nextOpen ? ` (opens ${uae(ms.nextOpen)} UAE)` : ''}. Crypto trades 24/7: type "crypto".`);
  if (brk.blocked) blockers.push(`Risk guard (${mkt}): ${brk.reason}`);
  if (store.openTrades().some((t) => t.symbol === symbol)) blockers.push(`You already hold ${dsym(symbol)}. One position per ${mkt === 'gold' ? 'market' : crypto ? 'coin' : 'stock'}. Sell it first.`);
  if (crypto ? shares <= 0 : shares < 1) blockers.push(`Size rounds to 0 with your risk rules. Try a tighter stop${crypto ? '' : ' or a cheaper stock'}.`);
  return { symbol, display: dsym(symbol), crypto, price, stop: stopPx, target, shares, riskUsd: Math.round(shares * (price - stopPx) * 100) / 100, positionUsd: Math.round(shares * price * 100) / 100, notes, blockers };
}

/** Buy with fake money now. qty/stop optional: defaults come from your risk rules. */
async function manualBuy({ symbol, qty, stop, via = 'telegram' }) {
  const st = settings();
  const p = await planBuy({ symbol, qty, stop });
  if (p.blockers.length) throw new Error(p.blockers[0]);
  const { price, target, shares, notes, crypto } = p;
  const stopPx = p.stop;
  const name = dsym(symbol);
  const r = await broker.buy({ symbol, qty: shares, entry: price, stop: stopPx, target, signalId: null, settings: st });
  const mkt = broker.marketOf(symbol);
  const listKey = mkt === 'gold' ? 'goldWatchlist' : crypto ? 'cryptoWatchlist' : 'watchlist';
  if (!(st[listKey] ?? []).includes(symbol)) { store.saveSettings({ [listKey]: [...(st[listKey] ?? []), symbol] }); broadcast('settings', publicSettings()); notes.push(`Added ${name} to your ${crypto ? 'crypto ' : ''}watchlist so it's tracked live.`); }
  event('order', `Manual paper BUY ${fq(shares)} ${name} @ $${fp(price)} · stop $${fp(stopPx)} · target $${fp(target)} (via ${via})`, symbol, { tradeId: r.id });
  await afterTradeChange();
  const riskUsd = shares * (price - stopPx);
  const html = [
    `✅ <b>Bought ${fq(shares)} ${name}</b> @ $${fp(price)} <i>(paper, ${r.broker}${mkt !== 'stocks' ? `, ${mkt} account` : ''})</i>`,
    `Position ${money(shares * price)} · Stop $${fp(stopPx)} · Target $${fp(target)} (2R)`,
    `Risk ${money(riskUsd)} to make ${money(riskUsd * 2)}`,
    ...notes.map((n) => `• ${tg.esc(n)}`),
    '', `<i>I'll message you when the stop or target is hit. Say "sell ${name}" to exit anytime.</i>`,
  ].join('\n');
  if (via !== 'telegram') notify(html);
  return { html, buttons: [[{ text: `Sell ${name} now`, callback_data: `close:${r.id}` }]], tradeId: r.id };
}

async function sellSymbol(symbol) {
  const open = store.openTrades();
  const list = symbol === 'ALL' ? open : open.filter((t) => t.symbol === symbol);
  if (!list.length) throw new Error(symbol === 'ALL' ? 'No open positions.' : `You don't hold ${dsym(symbol)}.`);
  const lines = [];
  for (const t of list) lines.push(await closeTradeById(t.id, 'Sold from Telegram', true));
  return lines.map((l) => `🔻 ${tg.esc(l)}`).join('\n');
}

function resultsHtml() {
  const open = store.openTrades();
  const closedAll = store.allTrades(5000).filter((t) => t.status === 'closed');
  const sum = (xs) => xs.reduce((s, t) => s + t.pnl, 0);
  const lines = ['📊 <b>Paper results</b>'];
  for (const mkt of ['stocks', 'crypto', 'gold']) {
    const a = { gold: S.gAccount, crypto: S.cAccount, stocks: S.account }[mkt];
    const mine = (t) => broker.marketOf(t.symbol) === mkt;
    const op = open.filter(mine);
    const today = closedAll.filter((t) => mine(t) && t.closed_at >= broker.dayStart(mkt));
    const all = closedAll.filter(mine);
    if (!a || (mkt !== 'stocks' && !op.length && !all.length && a.equity === a.start)) {
      if (mkt !== 'stocks') lines.push('', `${mkt === 'gold' ? '🥇 <b>Gold</b>' : '🪙 <b>Crypto</b>'}: no trades yet · ${money(a?.equity ?? broker.startOf(settings(), mkt))} paper`);
      continue;
    }
    lines.push('', `${mkt === 'gold' ? '🥇 <b>Gold</b>' : mkt === 'crypto' ? '🪙 <b>Crypto</b>' : '🇺🇸 <b>US stocks</b>'} · equity <b>${money(a.equity)}</b> · started ${money(a.start)} · today ${money(a.dayPnl)}`);
    for (const t of op) { const p = S.prices[t.symbol] ?? t.entry; const pnl = store.netPnl(t, p); lines.push(`${pnl >= 0 ? '🟢' : '🔴'} ${t.side === 'short' ? 'SHORT ' : ''}${dsym(t.symbol)} ${fq(t.qty)} @ $${fp(t.entry)} → $${fp(p)} · <b>${money(pnl)}</b> (${(store.rMultiple(t, p) || 0).toFixed(2)}R)`); }
    lines.push(`Closed today: ${today.length ? `${today.length} · ${money(sum(today))}` : 'none'}`);
    for (const t of today.slice(-4)) lines.push(`${t.pnl >= 0 ? '✅' : '🔻'} ${dsym(t.symbol)} ${money(t.pnl)} · ${tg.esc(t.reason)}`);
    if (all.length) lines.push(`All time: ${all.length} trades · win rate ${Math.round((all.filter((t) => t.pnl >= 0).length / all.length) * 100)}% · total ${money(sum(all))}`);
  }
  if (!closedAll.length) lines.push('', '<i>No closed trades yet. Your stats build up as you practise.</i>');
  return { html: lines.join('\n'), buttons: open.length ? open.map((t) => [{ text: `Sell ${dsym(t.symbol)}`, callback_data: `close:${t.id}` }]) : undefined };
}

const toneDot = (t) => (t === 'positive' ? '🟢' : t === 'negative' ? '🔴' : '⚪');
async function analysisHtml(symbol) {
  const a = await analyzeSymbol(symbol, { metrics: S.metrics, earnings: S.earnings, fearGreed: S.fearGreed });
  if (!a) return `No data for ${dsym(symbol)}. Check the ${isCrypto(symbol) ? 'coin' : 'ticker'}.`;
  const name = dsym(symbol);
  const L = a.levels;
  const icon = a.bias === 'Bullish' ? '🟢' : a.bias === 'Bearish' ? '🔴' : '🟠';
  const lines = [
    `${icon} <b>${name} · ${a.bias}</b> (score ${a.score > 0 ? '+' : ''}${a.score})${badge(symbol)}`,
    `$${fp(a.price)} · ${a.changePct != null ? `${a.changePct >= 0 ? '+' : ''}${a.changePct.toFixed(2)}%` : ''} ${a.crypto ? '24h' : 'today'}`, '',
    '<b>Reading</b>', ...a.points.map((p) => `${p.w > 0 ? '✅' : p.w < 0 ? '❌' : '➖'} ${tg.esc(p.text)}`), '',
    '<b>Key levels</b>',
    `VWAP ${fp(L.vwap)} · Day ${fp(L.dayLow)}–${fp(L.dayHigh)}${L.orHigh ? ` · OR ${fp(L.orLow)}–${fp(L.orHigh)}` : ''}${L.hi4h ? ` · 4h ${fp(L.lo4h)}–${fp(L.hi4h)}` : ''}${L.prevHigh ? ` · ${a.crypto ? 'Prev day' : 'Yesterday'} ${fp(L.prevLow)}–${fp(L.prevHigh)}` : ''}`,
  ];
  if (a.daily) lines.push(`5 days ${a.daily.chg5 >= 0 ? '+' : ''}${a.daily.chg5.toFixed(1)}% · 20 days ${a.daily.chg20 >= 0 ? '+' : ''}${a.daily.chg20.toFixed(1)}% · 1y ${fp(a.daily.lo52)}–${fp(a.daily.hi52)}`);
  if (a.news.length) { lines.push('', `<b>News</b> (${a.newsCounts.positive}🟢 ${a.newsCounts.negative}🔴 of ${a.newsCounts.total}, 48h)`); for (const n of a.news.slice(0, 4)) lines.push(`${toneDot(n.tone)} <a href="${tg.esc(n.url)}">${tg.esc(n.headline.slice(0, 110))}</a>`); }
  lines.push('', `<b>What to do</b>\n${tg.esc(a.plan)}`, '', '<i>Rule-based read, not advice.</i>');
  const buttons = [[{ text: `Paper buy ${name} (auto-size)`, callback_data: `mbuy:${symbol}` }]];
  return { html: lines.join('\n'), buttons };
}

/** Gold 'whole market' card for the dashboard Analysis tab (same shape as the stock/crypto market reads). */
async function goldMarketRead() {
  const a = await analyzeSymbol(GOLD, { metrics: S.metrics, earnings: [], fearGreed: null });
  const news = store.recentNews(400).filter((n) => n.symbols.includes(GOLD) && Date.now() - n.ts < 24 * 3600000);
  const regime = !a ? 'Mixed' : a.bias === 'Bullish' ? 'Risk-on' : a.bias === 'Bearish' ? 'Risk-off' : 'Mixed';
  return {
    regime, score: a?.score ?? 0, crypto: true, gold: true,
    points: [{ w: 0, text: goldSpotOpen() ? 'Gold market open (Sun 2 am – Sat 1 am UAE).' : 'Real gold market closed now (weekend or daily break). PAXG still trades, thinly.' }, ...(a?.points ?? [])],
    advice: a ? `${a.plan} Gold reacts most to the US dollar, interest rates and big US data (Fed, CPI, jobs).` : 'No gold data yet.',
    leaders: [], laggards: [],
    headlines: news.filter((n) => n.tone !== 'neutral').slice(0, 5).map((n) => ({ headline: n.headline, tone: n.tone, symbols: ['XAU'], source: n.source, url: n.url, ts: n.ts })),
  };
}

/** Gold read: XAU vs VWAP and EMAs, 24h change, daily trend, gold news tone, session state. */
async function goldMarketHtml() {
  const a = await analyzeSymbol(GOLD, { metrics: S.metrics, earnings: [], fearGreed: null });
  if (!a) return 'No gold data yet. Try again in a minute.';
  const icon = a.bias === 'Bullish' ? '🟢' : a.bias === 'Bearish' ? '🔴' : '🟠';
  const news = store.recentNews(400).filter((n) => n.symbols.includes(GOLD) && Date.now() - n.ts < 24 * 3600000);
  const L = a.levels;
  return [
    `${icon} <b>Gold (XAU/USD): ${a.bias}</b> · $${fp(a.price)} · ${a.changePct != null ? `${a.changePct >= 0 ? '+' : ''}${a.changePct.toFixed(2)}% 24h` : ''}`,
    goldSpotOpen() ? '<i>Gold market open (Sun 2 am – Sat 1 am UAE).</i>' : '<i>⚠️ Real gold market closed now (weekend/daily break). PAXG still trades, thinly.</i>', '',
    ...a.points.map((p) => `${p.w > 0 ? '✅' : p.w < 0 ? '❌' : '➖'} ${tg.esc(p.text)}`), '',
    `<b>Key levels</b>: VWAP ${fp(L.vwap)} · Day ${fp(L.dayLow)}–${fp(L.dayHigh)}${L.hi4h ? ` · 4h ${fp(L.lo4h)}–${fp(L.hi4h)}` : ''}${L.prevHigh ? ` · Prev day ${fp(L.prevLow)}–${fp(L.prevHigh)}` : ''}`,
    ...(news.length ? ['', '<b>Gold headlines</b>', ...news.slice(0, 4).map((n) => `${toneDot(n.tone)} <a href="${tg.esc(n.url)}">${tg.esc(n.headline.slice(0, 110))}</a>`)] : []),
    '', `<b>What to do</b>\n${tg.esc(a.plan)}`,
    '', '<i>Price from Binance PAXG (1 token = 1 oz of gold), usually within a few dollars of spot XAU/USD. Gold moves on the US dollar, interest rates and big news (Fed, CPI, jobs).</i>',
  ].join('\n');
}

function marketHtml(mode = settings().tgMode) {
  if (mode === 'gold') return goldMarketHtml();
  const crypto = mode === 'crypto';
  const a = crypto ? analyzeCryptoMarket({ metrics: S.metrics, watchlist: cryptoSyms(), fearGreed: S.fearGreed }) : analyzeMarket({ metrics: S.metrics, watchlist: settings().watchlist });
  const icon = a.regime === 'Risk-on' ? '🟢' : a.regime === 'Risk-off' ? '🔴' : '🟠';
  const ms = marketStatus();
  const lines = [
    `${icon} <b>${crypto ? 'Crypto market' : 'US market'}: ${a.regime}</b> · ${crypto ? 'open 24/7' : ms.state === 'open' ? `${ms.minutesToClose} min to close` : `market ${ms.state}`}`, '',
    ...a.points.map((p) => `${p.w > 0 ? '✅' : p.w < 0 ? '❌' : '➖'} ${tg.esc(p.text)}`), '',
    `<b>Leaders</b>: ${a.leaders.map((x) => `${x.symbol} ${x.changePct >= 0 ? '+' : ''}${x.changePct?.toFixed(1)}%`).join(' · ')}`,
    `<b>Laggards</b>: ${a.laggards.map((x) => `${x.symbol} ${x.changePct >= 0 ? '+' : ''}${x.changePct?.toFixed(1)}%`).join(' · ')}`,
  ];
  if (a.headlines.length) { lines.push('', '<b>Headlines moving things</b>'); for (const h of a.headlines) lines.push(`${toneDot(h.tone)} ${h.symbols.slice(0, 2).join(',')}: <a href="${tg.esc(h.url)}">${tg.esc(h.headline.slice(0, 100))}</a>`); }
  lines.push('', `<b>What it means</b>\n${tg.esc(a.advice)}`);
  return lines.join('\n');
}

function newsHtml(symbol, mode = settings().tgMode) {
  const kind = (n) => (n.symbols.includes(GOLD) ? 'gold' : n.symbols.some((x) => x === 'CRYPTO' || isCoin(x)) ? 'crypto' : 'stocks');
  const items = store.recentNews(400).filter((n) => (symbol ? n.symbols.includes(symbol) : kind(n) === (mode || 'stocks'))).slice(0, 8);
  if (!items.length) return `No recent news${symbol ? ` for ${dsym(symbol)}` : ''}.`;
  const head = symbol ? `📰 <b>News · ${dsym(symbol)}</b>` : mode === 'gold' ? '🥇 <b>Gold news</b>' : mode === 'crypto' ? '🪙 <b>Crypto news</b>' : '📰 <b>News</b>';
  return [head, ...items.map((n) => `${toneDot(n.tone)} <a href="${tg.esc(n.url)}">${tg.esc(n.headline.slice(0, 120))}</a> <i>${tg.esc(n.source)}</i>`)].join('\n');
}

function linkHtml() {
  const l = phoneLink();
  return l
    ? `📱 <b>Your dashboard</b>\n<a href="${tg.esc(l)}">Open Trading Desk</a>\n\n<i>Private link: don't share it. Works while the laptop is on. It changes if the laptop restarts; send <code>link</code> any time to get the current one.</i>`
    : '📱 The phone link is not ready yet (the tunnel is starting or the laptop is offline). Try <code>link</code> again in a minute.';
}

const HELP = [
  '<b>Just type to me.</b> Examples:',
  '• <b>🟢 Buy</b> / <b>🔴 Sell</b> buttons: one tap on a stock = trade done',
  '• <code>buy NVDA</code>: paper buy, auto-sized to your 1% risk',
  '• <code>buy 10 AAPL</code>: choose shares',
  '• <code>buy TSLA stop 340</code>: choose your stop',
  '• <code>sell NVDA</code> / <code>sell all</code>: exit positions',
  '• <code>results</code>: P&amp;L, open positions, win rate',
  '• <code>market</code>: what the whole market is doing',
  '• <code>analyze AMD</code> or just <code>AMD</code>: chart + news read',
  '• <code>news</code> / <code>news META</code>: latest headlines',
  '• <code>price PLTR</code>, <code>status</code>, <code>signals</code>, <code>pause</code>, <code>resume</code>',
  '', '<b>🪙 Crypto (24/7)</b>',
  '• <code>crypto</code> / <code>stocks</code>: switch what the buttons trade',
  '• <code>buy BTC</code>, <code>buy ETH stop 3100</code>, <code>buy 0.5 SOL</code>, <code>sell BTC</code>',
  '• <code>BTC</code> or <code>analyze ETH</code>, <code>crypto market</code>, <code>crypto news</code>',
  '', '<b>🥇 Gold (XAU/USD, live)</b>',
  '• <code>gold</code>: switch the buttons to Gold',
  '• <code>buy gold</code>, <code>buy 0.1 gold</code>, <code>buy gold stop 3640</code>, <code>sell gold</code>, <code>short gold</code>',
  '• <code>gold market</code>, <code>gold news</code>, <code>XAU</code> (analysis)',
  '', '<b>⚡ Quick trades (crypto + gold, long or short, run until target or stop)</b>',
  '• Alerts come with a one-tap <b>Paper long</b> / <b>Paper short</b> button (3 min to tap)',
  '• <code>short BTC</code>, <code>short 0.5 SOL</code>: profit if the price falls',
  '• <code>scalps</code>: today\'s scalp results',
  '• <code>link</code>: open the dashboard on your phone',
  '• <code>autoscalp on</code> / <code>autoscalp off</code>: let the desk take Strong scalps itself',
  '• <code>scalp alerts medium</code> / <code>scalp alerts strong</code>, <code>scalp off</code>',
  '• <code>fast on</code> / <code>fast off</code>: 1-minute alerts (crypto + gold), <code>fast alerts 10</code> = max per 30 min',
  '', '<i>All trades are fake money. Stocks fill 6:30 pm – 1:00 am UAE; crypto and gold any time. Each has its own paper account.</i>',
].join('\n');

const TICKER = /^\$?([A-Za-z][A-Za-z0-9]{0,9}(?:[.\-/][A-Za-z]{1,4})?)$/;
const fmtChg = (x) => (x == null ? '' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}%`);

/** "btc", "BTCUSDT", "eth-usd" → crypto symbol; stock tickers pass through. Mode breaks ties. */
function resolveSym(raw, mode = settings().tgMode) {
  if (/^(gold|xau|xauusd|xau[-/]usd|paxg)$/i.test(raw.trim())) return GOLD;
  const u = raw.toUpperCase().replace(/^\$/, '').replace('/', '-');
  if (/-USD$/.test(u)) return u;
  const b = u.replace(/-?(USDT|USD)$/, '');
  const st = settings();
  if (st.cryptoWatchlist.includes(`${b}-USD`)) return `${b}-USD`;
  if (st.watchlist.includes(u)) return u;
  if (b !== u || KNOWN.has(b)) return `${b}-USD`;
  return mode === 'crypto' ? `${u}-USD` : u;
}

function setMode(mode) {
  store.saveSettings({ tgMode: mode });
  event('system', `Telegram buttons switched to ${{ crypto: 'Crypto', gold: 'Gold', stocks: 'US Stocks' }[mode]}`);
  broadcast('settings', publicSettings());
  const a = { gold: S.gAccount, crypto: S.cAccount, stocks: S.account }[mode];
  const intro = {
    crypto: '🪙 <b>Crypto mode</b>: Buy, Market and News buttons now use your coins. Trades 24/7.',
    gold: '🥇 <b>Gold mode (XAU/USD)</b>: Buy, Market and News buttons now trade gold. Live price, 24/7 (thin on weekends). Long or short.',
    stocks: '🇺🇸 <b>US Stocks mode</b>: buttons now use your stock watchlist (market 6:30 pm – 1:00 am UAE).',
  }[mode];
  const m = S.metrics[GOLD];
  return { html: [
    intro,
    `Paper account: <b>${money(a?.equity ?? 0)}</b>`,
    mode === 'crypto' ? `Coins: ${cryptoSyms().map(dsym).join(', ')}` : mode === 'gold' ? `XAU/USD now: ${m ? `$${fp(m.price)} (${m.changePct >= 0 ? '+' : ''}${m.changePct?.toFixed(2)}% 24h)` : 'loading…'}` : `Stocks: ${settings().watchlist.join(', ')}`,
  ].join('\n'), keyboard: true };
}

/** One-tap buy picker for the current mode. */
function buyPicker(mode = settings().tgMode) {
  const crypto = mode === 'crypto' || mode === 'gold';
  const ms = marketStatus();
  const syms = listOf(mode);
  const held = new Set(store.openTrades().map((t) => t.symbol));
  const btns = syms.filter((s) => !held.has(s)).map((s) => {
    const m = S.metrics[s];
    return { text: m ? `${dsym(s)} ${fp(m.price)} ${fmtChg(m.changePct)}` : dsym(s), callback_data: `mbuy:${s}` };
  });
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  const head = mode === 'gold'
    ? `🥇🟢 <b>Tap to paper-buy gold now</b> (gold account)\nAuto-sized to your risk rule, with a stop and a 2R target.${goldSpotOpen() ? '' : ' ⚠️ Gold market closed now, PAXG trades thinly.'}\nTo bet on a fall, type <code>short gold</code>.`
    : crypto
    ? '🪙🟢 <b>Tap a coin to paper-buy it now</b> (crypto account)\nAuto-sized to your risk rule, with a stop and a 2R target. 24h change shown.'
    : ms.state === 'open'
      ? '🟢 <b>Tap a stock to paper-buy it now</b>\nAuto-sized to your risk rule, with a stop and a 2R target.'
      : `🟢 <b>Buy</b>: the US market is closed${ms.nextOpen ? `, opens ${uae(ms.nextOpen)} UAE` : ''}. Buttons work once it opens. Crypto is open now: tap 🪙 Switch to Crypto.`;
  return { html: `${head}\n<i>${mode === 'gold' ? 'Or type e.g. <code>buy 0.1 gold</code>' : `Want another? Type e.g. <code>buy ${crypto ? 'LINK' : 'COIN'}</code>`}</i>`, buttons: rows.length ? rows : undefined };
}

/** One-tap sell picker: every open position (stocks and crypto) with live P&L. */
function sellPicker() {
  const open = store.openTrades();
  if (!open.length) return { html: '🔴 No open positions to sell.', keyboard: true };
  const rows = open.map((t) => {
    const p = S.prices[t.symbol] ?? t.entry; const pnl = store.netPnl(t, p);
    return [{ text: `${t.side === 'short' ? 'Close short' : 'Sell'} ${fq(t.qty)} ${dsym(t.symbol)}${badge(t.symbol)} · ${pnl >= 0 ? '+' : '−'}${Math.abs(pnl).toFixed(2)}`, callback_data: `close:${t.id}` }];
  });
  if (open.length > 1) rows.push([{ text: `Sell all (${open.length})`, callback_data: 'sellall:x' }]);
  return { html: '🔴 <b>Tap a position to sell it now</b>', buttons: rows };
}
async function handleText(raw) {
  const text = raw.replace(/^[^\p{L}\p{N}$]+/u, '').replace(/@\w+/, '').trim();
  const lower = text.toLowerCase();
  const words = lower.split(/\s+/);

  if (['start', 'help', 'hi', 'hello', 'menu', '?', 'buttons', 'keyboard'].includes(lower) || !lower) return { html: HELP, keyboard: true };
  if (['link', 'dashboard', 'dash', 'open', 'app'].includes(lower)) return { html: linkHtml() };
  let sc = text.match(/^auto[\s-]?scalp(?:ing)?\s+(on|off)$/i);
  if (sc) {
    const on = sc[1].toLowerCase() === 'on';
    store.saveSettings({ scalpAuto: on }); broadcast('settings', publicSettings()); broadcast('market', marketPayload());
    event('system', `Auto-scalp ${on ? 'ON' : 'OFF'} (from Telegram)`);
    const st = settings();
    return on
      ? `🤖 <b>Auto-scalp ON</b>\nStrong quick trades are now paper-traded for you (fake money): up to ${st.scalpMaxPerDay} a day, ${st.scalpRiskPct}% risk each, stop + ${'1.5R'} target, no time limit. You get a message for every entry and exit.\nIt still stops for the day at a ${st.dailyLossLimitPct}% loss or ${st.maxLosingStreak} losses in a row.\nType <code>autoscalp off</code> to stop.`
      : '✋ <b>Auto-scalp OFF</b>. You will get scalp alerts with a button instead.';
  }
  sc = text.match(/^fast(?: mode| alerts?)?\s+(on|off)$/i);
  if (sc) {
    const on = sc[1].toLowerCase() === 'on';
    store.saveSettings({ fastMode: on, ...(on ? { scalpMode: true } : {}) }); broadcast('settings', publicSettings()); broadcast('market', marketPayload());
    event('system', `Fast mode ${on ? 'ON' : 'OFF'} (from Telegram)`);
    const st = settings();
    return on
      ? `⚡ <b>Fast mode ON</b>: 1-minute long/short alerts on your coins and gold, up to ${st.fastPer30 ?? 10} every 30 minutes. Each has a stop and a 1.5R target, and stays open until one of them is hit. Tap within 2 minutes.\n<i>Practice only: 1-minute trades lost money after fees in testing.</i>`
      : '⏸ <b>Fast mode OFF</b>. You still get the normal 15-minute quick trades.';
  }
  sc = text.match(/^fast (?:alerts?|limit)\s+(\d{1,2})$/i);
  if (sc) {
    const n = Math.min(30, Math.max(1, Number(sc[1])));
    store.saveSettings({ fastPer30: n }); broadcast('settings', publicSettings());
    return `⚡ Fast mode: up to <b>${n}</b> alerts every 30 minutes.`;
  }
  sc = text.match(/^scalp(?:ing|s)?\s+(on|off)$/i);
  if (sc) {
    const on = sc[1].toLowerCase() === 'on';
    store.saveSettings({ scalpMode: on }); broadcast('settings', publicSettings()); broadcast('market', marketPayload());
    event('system', `Scalping ${on ? 'ON' : 'OFF'} (from Telegram)`);
    return on ? '⚡ Quick trades ON: checking your coins every 10 seconds (15-minute candles).' : '⏸ Scalping OFF: no 1-minute scans or scalp alerts.';
  }
  sc = text.match(/^scalp alerts?\s+(strong|medium|all)$/i);
  if (sc) {
    const lvl = sc[1].toLowerCase() === 'strong' ? 'strong' : 'medium';
    store.saveSettings({ scalpAlertLevel: lvl }); broadcast('settings', publicSettings());
    return lvl === 'medium' ? '🔔 Scalp alerts: Strong + Medium (more alerts, lower quality).' : '🔔 Scalp alerts: Strong only.';
  }
  if (/^(scalps?|scalping|scalp (stats|results|today|status))$/i.test(text)) return scalpStats();
  sc = text.match(/^short\s+(?:([\d.]+)\s+)?\$?([a-z][a-z0-9\-/]{0,11})(?:\s+(?:stop|sl)\s*\$?([\d.]+))?$/i);
  if (sc) return manualShort({ symbol: resolveSym(sc[2], 'crypto'), qty: sc[1] ? Number(sc[1]) : null, stop: sc[3] ? Number(sc[3]) : null });
  if (/^(switch to )?(crypto|coins?|crypto mode)$/i.test(text)) return setMode('crypto');
  if (/^(switch to )?(gold|gold mode)$/i.test(text)) return setMode('gold');
  if (/^(switch to )?(us )?(stocks?|stock mode|us stocks)$/i.test(text)) return setMode('stocks');
  if (/^(buy|b|long)$/i.test(text)) return buyPicker();
  if (/^(sell|s|close|exit)$/i.test(text)) return sellPicker();
  let m = text.match(/^(?:buy|b|long)\s+(?:([\d.]+)\s+(?:shares?\s+(?:of\s+)?)?)?\$?([a-z][a-z0-9.\-/]{0,11})(?:\s+([\d.]+)(?:\s*shares?)?)?(?:\s+(?:stop|sl|stoploss|stop loss)\s*\$?([\d.]+))?$/i);
  if (m) {
    const symbol = resolveSym(m[2]);
    let q = Number(m[1] || m[3]) || null;
    if (q && !isCrypto(symbol)) q = Math.floor(q);
    const r = await manualBuy({ symbol, qty: q, stop: m[4] ? Number(m[4]) : null });
    return { html: r.html, buttons: r.buttons };
  }
  m = text.match(/^(?:sell|close|exit|s)\s+\$?(all|everything|[a-z][a-z0-9.\-/]{0,11})$/i);
  if (m) {
    if (['all', 'everything'].includes(m[1].toLowerCase())) return sellSymbol('ALL');
    const want = resolveSym(m[1]);
    const held = store.openTrades().find((t) => t.symbol === want || dsym(t.symbol) === m[1].toUpperCase());
    return sellSymbol(held?.symbol ?? want);
  }
  if (/^(crypto|coin|btc|bitcoin) (market|analysis|overview)/i.test(text)) return marketHtml('crypto');
  if (/^(stock|us|stocks|us stock) (market|analysis|overview)/i.test(text)) return marketHtml('stocks');
  if (/^crypto news$/i.test(text)) return newsHtml(null, 'crypto');
  if (/^(gold|xau) (market|analysis|overview)/i.test(text)) return goldMarketHtml();
  if (/^(gold|xau) news$/i.test(text)) return newsHtml(null, 'gold');
  if (/^(stock|stocks|us) news$/i.test(text)) return newsHtml(null, 'stocks');
  if (/^(results?|pnl|p&l|profit|performance|how am i doing|stats|account|balance)\b/i.test(text)) { await refreshAccount(); return resultsHtml(); }
  if (/^(market|markets|market analysis|how('s| is) the market|overview|summary)\b/i.test(text)) return marketHtml();
  m = text.match(/^(?:analy[sz]e|analysis|check|look at|what about|view on|thoughts on)\s+\$?([a-z][a-z0-9.\-/]{0,11})\??$/i);
  if (m) return analysisHtml(resolveSym(m[1]));
  m = text.match(/^news(?:\s+\$?([a-z][a-z0-9.\-/]{0,11}))?$/i);
  if (m) return newsHtml(m[1] ? resolveSym(m[1]) : null);
  m = text.match(/^(?:price|quote|p)\s+\$?([a-z][a-z0-9.\-/]{0,11})$/i);
  if (m) {
    const sym = resolveSym(m[1]); const q = await metricsFor(sym);
    return q ? `<b>${isGold(sym) ? 'XAU/USD' : dsym(sym)}</b> $${fp(q.price)} · ${q.changePct >= 0 ? '+' : ''}${q.changePct?.toFixed(2)}% ${isCrypto(sym) ? '24h' : 'today'} · VWAP $${fp(q.vwap)} (${q.price >= q.vwap ? 'above' : 'below'})` : `No data for ${dsym(sym)}`;
  }
  const legacy = ['status', 'positions', 'signals', 'watchlist', 'pause', 'resume'];
  if (legacy.includes(words[0])) return tgHandlers.command(`/${words[0]}`);
  m = text.match(TICKER);
  if (m && words.length === 1) return analysisHtml(resolveSym(m[1]));
  return `I didn't catch that.\n\n${HELP}`;
}

// ---------------- telegram commands ----------------
const tgHandlers = {
  getChatId: () => settings().telegramChatId,
  getMode: () => settings().tgMode,
  async analyze(symbol) { const r = await analysisHtml(symbol); return typeof r === 'string' ? r : { ...r, short: `${dsym(symbol)} analysis` }; },
  setChatId: (id) => { store.saveSettings({ telegramChatId: id }); event('system', 'Telegram chat paired'); broadcast('settings', publicSettings()); },
  approveSignal, skipSignal, closeTrade: (id, reason) => closeTradeById(id, reason, true),
  text: handleText,
  async sellAll() { const r = await sellSymbol('ALL'); return { html: r, short: 'Sold all positions' }; },
  async manualBuy(symbol) { const r = await manualBuy({ symbol }); return { html: r.html, buttons: r.buttons, short: `Bought ${dsym(symbol)}` }; },
  async command(cmd) {
    const st = settings();
    if (cmd === '/start' || cmd === '/help') return { html: HELP, keyboard: true };
    if (cmd === '/crypto') return setMode('crypto');
    if (cmd === '/stocks') return setMode('stocks');
    if (cmd === '/gold') return setMode('gold');
    if (cmd === '/market') return marketHtml();
    if (cmd === '/results') { await refreshAccount(); return resultsHtml(); }
    if (cmd === '/status') {
      const ms = marketStatus(); const a = S.account; const b = S.breaker;
      return [`<b>Market</b>: ${ms.state.toUpperCase()}${ms.state === 'open' ? ` · ${ms.minutesToClose} min to close` : ms.nextOpen ? ` · opens ${uae(ms.nextOpen)} UAE` : ''}`,
        `<b>Stocks account</b> (${a.broker}): ${money(a.equity)} · today ${money(a.dayPnl)}`,
        `<b>Crypto account</b>: ${money(S.cAccount.equity)} · today ${money(S.cAccount.dayPnl)}${S.cBreaker.blocked ? ` · ⛔ ${tg.esc(S.cBreaker.reason)}` : ''}`,
        `<b>Gold account</b>: ${money(S.gAccount.equity)} · today ${money(S.gAccount.dayPnl)}${S.gBreaker.blocked ? ` · ⛔ ${tg.esc(S.gBreaker.reason)}` : ''}${goldSpotOpen() ? '' : ' · gold market closed'}`,
        `<b>Telegram buttons</b>: ${MODE_NAME[st.tgMode] ?? MODE_NAME.stocks}`,
        `<b>Quick trades</b>: ${st.scalpMode === false ? 'OFF' : `ON (15-min candles)${st.fastMode ? ` + ⚡ fast 1-min, ≤${st.fastPer30 ?? 10}/30 min` : ''}`} · auto ${st.scalpAuto ? 'ON 🤖' : 'off'}`,
        `<b>Risk</b>: ${b.blocked ? `⛔ ${tg.esc(b.reason)}` : `✅ OK · ${b.tradesToday}/${st.maxTradesPerDay} trades`}`,
        `<b>Data</b>: ${dataSource()}`].join('\n');
    }
    if (cmd === '/positions') {
      const open = store.openTrades();
      if (!open.length) return 'No open positions.';
      return { html: open.map((t) => { const p = S.prices[t.symbol] ?? t.entry; return `<b>${t.side === 'short' ? 'SHORT ' : ''}${dsym(t.symbol)}</b> ${fq(t.qty)} ${unit(t.symbol)} @ $${fp(t.entry)} → $${fp(p)} · ${money(store.netPnl(t, p))}\nstop $${fp(t.stop)} · target $${fp(t.target)}`; }).join('\n\n'),
        buttons: open.map((t) => [{ text: `Close ${dsym(t.symbol)}`, callback_data: `close:${t.id}` }]) };
    }
    if (cmd === '/signals') {
      const s = store.recentSignals(6);
      return s.length ? s.map((x) => `${x.strength.toUpperCase()} ${x.action} <b>${dsym(x.symbol)}</b>${badge(x.symbol)} $${fp(x.price)} · ${tg.esc(x.setup)} · ${uae(x.ts)} (${x.status})`).join('\n') : 'No signals yet.';
    }
    if (cmd === '/watchlist') {
      return listOf(st.tgMode).map((s) => { const m = S.metrics[s]; return m ? `<b>${dsym(s)}</b> $${fp(m.price)} ${m.changePct >= 0 ? '+' : ''}${m.changePct?.toFixed(2)}%` : `<b>${dsym(s)}</b> –`; }).join('\n');
    }
    if (cmd === '/pause') { store.saveSettings({ paused: true }); await refreshAccount(); broadcast('settings', publicSettings()); event('system', 'Paused from Telegram'); return '⏸ Paused. No new buy signals until /resume.'; }
    if (cmd === '/resume') { store.saveSettings({ paused: false }); await refreshAccount(); broadcast('settings', publicSettings()); event('system', 'Resumed from Telegram'); return '▶️ Resumed.'; }
    return 'Unknown command. Try /help';
  },
};

// ---------------- HTTP ----------------
const publicSettings = () => ({ ...settings(), pairingCode: tg.pairing.code, botName: tg.tgState.botName, hasAlpaca: hasAlpaca(), hasTelegram: hasTelegram(), hasFmp: Boolean(env.fmpKey) });
const chartCache = new Map();

async function chartData(symbol, tf) {
  if (!TIMEFRAMES.includes(tf)) throw new Error('bad timeframe');
  let bars;
  if (tf === '5m' && S.bars5[symbol]?.length && Date.now() - S.lastMarketRun < 90000) bars = S.bars5[symbol];
  else {
    const c = chartCache.get(`${symbol}:${tf}`);
    if (c && Date.now() - c.at < (tf === '1d' ? 300000 : 25000)) bars = c.bars;
    else { bars = (await getBars([symbol], tf))[symbol] || []; chartCache.set(`${symbol}:${tf}`, { at: Date.now(), bars }); }
  }
  const crypto = isCrypto(symbol);
  const m = S.metrics[symbol] || (tf === '5m' ? computeMetrics(bars, { crypto }) : null);
  const ov = tf === '1d' ? { vwap: [], ema9: overlays(bars).ema9, ema21: overlays(bars).ema21 } : overlays(bars, crypto);
  const sigs = store.recentSignals(300).filter((s) => s.symbol === symbol);
  const trades = store.allTrades(300).filter((t) => t.symbol === symbol);
  return { symbol, tf, bars, overlays: ov, metrics: m, signals: sigs, trades, crypto, todayDate: bars.length ? (crypto ? barUtcDate : barNyDate)(bars[bars.length - 1].t) : null };
}

async function body(req) {
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 1e5) throw new Error('too large'); }
  return raw ? JSON.parse(raw) : {};
}
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
const SYM = /^[A-Z][A-Z0-9.\-]{0,9}$/;

const DIST = path.join(ROOT, 'web', 'dist');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  if (guard(req, res, url)) return; // phone link: needs the secret key from Telegram
  try {
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity', Connection: 'keep-alive' });
      res.flushHeaders?.();
      res.write(`event: market\ndata: ${JSON.stringify(marketPayload())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (p === '/api/live' && req.method === 'GET') { // light refresh for the phone link (the tunnel can't stream)
      return json(res, 200, { ...marketPayload(), signals: store.recentSignals(30), trades: store.allTrades(60), events: store.recentEvents(30) });
    }
    if (p === '/api/state' && req.method === 'GET') {
      return json(res, 200, {
        ...marketPayload(), settings: publicSettings(), signals: store.recentSignals(150), news: store.recentNews(300),
        events: store.recentEvents(200), trades: store.allTrades(200), earnings: { rows: S.earnings, note: S.earningsNote },
      });
    }
    if (p === '/api/analysis') {
      const sym = String(url.searchParams.get('symbol') || '').toUpperCase();
      if (!SYM.test(sym)) return json(res, 400, { error: 'bad symbol' });
      const [symbol, market] = await Promise.all([
        analyzeSymbol(sym, { metrics: S.metrics, earnings: S.earnings, fearGreed: S.fearGreed }),
        (isGold(sym) ? goldMarketRead() : Promise.resolve(isCrypto(sym) ? analyzeCryptoMarket({ metrics: S.metrics, watchlist: cryptoSyms(), fearGreed: S.fearGreed }) : analyzeMarket({ metrics: S.metrics, watchlist: settings().watchlist }))),
      ]);
      return json(res, 200, { symbol, market });
    }
    if (p === '/api/chart') {
      const sym = String(url.searchParams.get('symbol') || '').toUpperCase();
      if (!SYM.test(sym)) return json(res, 400, { error: 'bad symbol' });
      return json(res, 200, await chartData(sym, url.searchParams.get('tf') || '5m'));
    }
    if (req.method === 'POST') {
      const b = await body(req);
      if (p === '/api/settings') {
        const patch = {};
        for (const k of ['accountSize', 'cryptoAccountSize', 'goldAccountSize', 'riskPct', 'maxPositionPct', 'maxTradesPerDay', 'dailyLossLimitPct', 'maxLosingStreak']) {
          if (b[k] !== undefined) { const v = Number(b[k]); if (!Number.isFinite(v) || v <= 0) return json(res, 400, { error: `${k} must be a positive number` }); patch[k] = v; }
        }
        if (patch.riskPct > 5) return json(res, 400, { error: 'Risk per trade above 5% is not allowed here. Beginners should use 0.5–1%.' });
        for (const k of ['newsAlerts', 'premarketBrief', 'paused']) if (b[k] !== undefined) patch[k] = Boolean(b[k]);
        if (Array.isArray(b.telegramLevels)) patch.telegramLevels = b.telegramLevels.filter((x) => ['strong', 'medium'].includes(x));
        if (b.broker) { if (!['local', 'alpaca'].includes(b.broker)) return json(res, 400, { error: 'bad broker' }); if (b.broker === 'alpaca' && !hasAlpaca()) return json(res, 400, { error: 'Add Alpaca keys to .env first' }); patch.broker = b.broker; }
        if (b.unpairTelegram) patch.telegramChatId = '';
        for (const k of ['scalpMode', 'scalpAuto']) if (b[k] !== undefined) patch[k] = Boolean(b[k]);
        if (b.scalpAlertLevel) patch.scalpAlertLevel = b.scalpAlertLevel === 'medium' ? 'medium' : 'strong';
        for (const k of ['scalpRiskPct', 'scalpMaxPerDay', 'scalpHoldMin']) if (b[k] !== undefined) { const v = Number(b[k]); if (!Number.isFinite(v) || v <= 0) return json(res, 400, { error: `${k} must be a positive number` }); patch[k] = v; }
        if (patch.scalpRiskPct > 2) return json(res, 400, { error: 'Scalp risk above 2% is not allowed. Use 0.25–0.5%.' });
        if (b.tgMode) { if (!['stocks', 'crypto', 'gold'].includes(b.tgMode)) return json(res, 400, { error: 'bad mode' }); patch.tgMode = b.tgMode; }
        store.saveSettings(patch);
        event('system', `Settings updated: ${Object.keys(patch).join(', ')}`);
        await refreshAccount();
        broadcast('settings', publicSettings());
        broadcast('market', marketPayload());
        return json(res, 200, publicSettings());
      }
      if (p === '/api/watchlist/add' && b.market === 'crypto') {
        const raw = String(b.symbol || '').trim().toUpperCase().replace(/[-/]?(USDT|USD)$/, '');
        if (!/^[A-Z0-9]{2,10}$/.test(raw)) return json(res, 400, { error: 'Enter a coin like BTC or SOL' });
        const sym = `${raw}-USD`;
        const st = settings();
        if (st.cryptoWatchlist.includes(sym)) return json(res, 400, { error: `${raw} is already on your crypto list` });
        if (st.cryptoWatchlist.length >= 15) return json(res, 400, { error: 'Crypto list is limited to 15 coins' });
        const info = await checkSymbol(sym);
        if (!info) return json(res, 404, { error: `${raw} isn't listed on Binance or Coinbase` });
        store.saveSettings({ cryptoWatchlist: [...st.cryptoWatchlist, sym] });
        event('system', `Added ${raw} to crypto watchlist`, sym);
        cryptoLoop().catch(() => {});
        broadcast('settings', publicSettings());
        return json(res, 200, { ok: true, info });
      }
      if (p === '/api/watchlist/add') {
        const sym = String(b.symbol || '').trim().toUpperCase();
        if (!SYM.test(sym) || isCrypto(sym)) return json(res, 400, { error: 'Enter a US ticker like AAPL' });
        const st = settings();
        if (st.watchlist.includes(sym)) return json(res, 400, { error: `${sym} is already on your watchlist` });
        if (st.watchlist.length >= 25) return json(res, 400, { error: 'Watchlist is limited to 25 symbols' });
        const info = await checkSymbol(sym);
        if (!info) return json(res, 404, { error: `Could not find ${sym}` });
        store.saveSettings({ watchlist: [...st.watchlist, sym] });
        event('system', `Added ${sym} (${info.name}) to watchlist`, sym);
        marketLoop().catch(() => {});
        broadcast('settings', publicSettings());
        return json(res, 200, { ok: true, info });
      }
      if (p === '/api/watchlist/remove') {
        const sym = String(b.symbol || '').toUpperCase();
        const st = settings();
        if (isGold(sym)) return json(res, 400, { error: 'Gold stays on the gold desk' });
        if (isCrypto(sym)) store.saveSettings({ cryptoWatchlist: st.cryptoWatchlist.filter((s) => s !== sym) });
        else store.saveSettings({ watchlist: st.watchlist.filter((s) => s !== sym) });
        event('system', `Removed ${dsym(sym)} from watchlist`, sym);
        broadcast('settings', publicSettings());
        broadcast('market', marketPayload());
        return json(res, 200, { ok: true });
      }
      const sigM = p.match(/^\/api\/signals\/([\w-]+)\/(approve|skip)$/);
      if (sigM) {
        try { return json(res, 200, { message: sigM[2] === 'approve' ? await approveSignal(sigM[1]) : await skipSignal(sigM[1]) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      const trM = p.match(/^\/api\/trades\/([\w-]+)\/close$/);
      if (trM) {
        try { return json(res, 200, { message: await closeTradeById(trM[1], 'Closed manually') }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/trade/fixed-loss') { // move an open trade's stop so a stop-out costs exactly $usd; target stays at the same R multiple
        const t = store.openTrades().find((x) => x.id === b.id);
        if (!t) return json(res, 404, { error: 'No open trade with that id' });
        const usd = Number(b.usd) || settings().fixedLossUsd || 10;
        const dirn = t.side === 'short' ? -1 : 1;
        const rr = Math.abs(t.target - t.entry) / Math.abs(t.entry - t.stop) || 1.5;
        const d = fixedLossStop({ entry: t.entry, qty: t.qty, side: t.side, fee: t.fee_rate || 0, usd });
        if (!d) return json(res, 400, { error: 'Could not work out a stop for that amount' });
        const stop = rp(t.entry - dirn * d), target = rp(t.entry + dirn * d * rr);
        const px = S.prices[t.symbol];
        if (px != null && (dirn > 0 ? px <= stop : px >= stop)) return json(res, 400, { error: 'Price is already past that stop' });
        store.setTradeLevels(t.id, stop, target);
        const msg = `${dsym(t.symbol)} stop moved to $${fp(stop)} (max loss $${usd}), target $${fp(target)}`;
        event('order', msg, t.symbol, { tradeId: t.id });
        notify(`🛡️ ${tg.esc(msg)}`);
        await afterTradeChange();
        return json(res, 200, { message: msg, stop, target });
      }
      if (p === '/api/trade/preview') {
        const sym = String(b.symbol || '').toUpperCase();
        if (!SYM.test(sym)) return json(res, 400, { error: 'bad symbol' });
        try { return json(res, 200, await planBuy({ symbol: sym, qty: Number(b.qty) || null, stop: b.stop ? Number(b.stop) : null })); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/trade/buy') {
        const sym = String(b.symbol || '').toUpperCase();
        if (!SYM.test(sym)) return json(res, 400, { error: 'bad symbol' });
        try {
          const r = await manualBuy({ symbol: sym, qty: Number(b.qty) || null, stop: b.stop ? Number(b.stop) : null, via: 'dashboard' });
          return json(res, 200, { message: r.html.replace(/<[^>]+>/g, '').split('\n')[0] });
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/chat') {
        // Same parser the Telegram bot uses; reply is Telegram HTML.
        try { const r = await handleText(String(b.text || '')); return json(res, 200, { html: r?.html ?? r, buttons: r?.buttons ?? null }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/telegram/test') {
        const chat = settings().telegramChatId;
        if (!chat) return json(res, 400, { error: 'Pair Telegram first' });
        await tg.send(chat, '🔔 Test alert from Trading Desk. Alerts are working.');
        return json(res, 200, { ok: true });
      }
      if (p === '/api/refresh') { await Promise.allSettled([marketLoop(), newsLoop(), cryptoLoop(), cryptoNewsLoop()]); return json(res, 200, { ok: true }); }
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'not found' });

    // static app
    let file = path.join(DIST, path.normalize(p).replace(/^([/\\])+/, ''));
    if (!file.startsWith(DIST)) return json(res, 403, { error: 'forbidden' });
    const isFile = await stat(file).then((s) => s.isFile()).catch(() => false);
    if (!isFile) file = path.join(DIST, 'index.html');
    const data = await readFile(file).catch(() => null);
    if (!data) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('Dashboard not built yet. Run: npm start'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache' });
    res.end(data);
  } catch (e) {
    console.error('[http]', p, e);
    json(res, 500, { error: e.message });
  }
});

// ---------------- scheduler ----------------
function schedule(fn, everyMs) {
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try { await fn(); } catch (e) { console.error(`[loop ${fn.name}]`, e); } finally { busy = false; }
  };
  return tick;
}
const runMarket = schedule(marketLoop);
const runNews = schedule(newsLoop);
const runEarnings = schedule(earningsLoop);
const runCrypto = schedule(cryptoLoop);
const runCryptoNews = schedule(cryptoNewsLoop);
const runScalp = schedule(scalpLoop);
const runFast = schedule(fastLoop);
const runGoldNews = schedule(goldNewsLoop);

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`\n  Trading Desk → http://localhost:${PORT}`);
  console.log(`  data: ${dataSource()} · telegram: ${hasTelegram() ? 'on' : 'not configured'} · fmp: ${env.fmpKey ? 'on' : 'off'}\n`);
  event('system', `Desk started (${dataSource()})`);
  await runEarnings();
  await runMarket();
  await runNews();
  await runCrypto();
  await runCryptoNews();
  await runGoldNews();
  await tg.start(tgHandlers);
  startTunnel(() => notify(linkHtml()));
  // Faster cadence around the session, slower when the market is closed.
  setInterval(() => {
    const st = marketStatus().state;
    const now = Date.now();
    if (now - S.lastMarketRun >= (st === 'open' ? 20000 : st === 'pre' ? 60000 : 300000)) runMarket();
    if (now - S.lastNewsRun >= (st === 'open' || st === 'pre' ? 90000 : 600000)) runNews();
    if (now - S.lastCryptoRun >= 20000) runCrypto();       // crypto never closes
    if (now - S.lastCryptoNewsRun >= 120000) runCryptoNews();
    if (now - S.lastGoldNewsRun >= 300000) runGoldNews();   // gold headlines every 5 min
    if (now - S.lastScalpRun >= 10000) runScalp();
    if (now - S.lastFastRun >= 10000) runFast();             // 1-minute fast alerts          // 1-minute scalps
  }, 5000);
  setInterval(runEarnings, 6 * 3600000);
});
