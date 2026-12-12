// Plain-English analysis built from the desk's own data: intraday chart, daily trend,
// news tone, earnings and the overall market. Rule-based and transparent.
import { getBars } from './market.mjs';
import { computeMetrics } from './indicators.mjs';
import * as store from './db.mjs';
import { isCrypto, isGold, isCoin, dsym, fp } from './crypto.mjs';

const r2 = (x) => (x == null || !Number.isFinite(x) ? '–' : fp(x));
const sgn = (x) => (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(2);
const dailyCache = new Map();

async function dailyTrend(symbol) {
  const c = dailyCache.get(symbol);
  let bars = c && Date.now() - c.at < 30 * 60000 ? c.bars : null;
  if (!bars) { bars = (await getBars([symbol], '1d'))[symbol] || []; dailyCache.set(symbol, { at: Date.now(), bars }); }
  if (bars.length < 50) return null;
  const closes = bars.map((b) => b.c);
  const sma = (n) => closes.slice(-n).reduce((a, b) => a + b, 0) / n;
  const last = closes[closes.length - 1];
  const sma20 = sma(20), sma50 = sma(50);
  const hi52 = Math.max(...bars.slice(-252).map((b) => b.h)), lo52 = Math.min(...bars.slice(-252).map((b) => b.l));
  const chg5 = ((last - closes[closes.length - 6]) / closes[closes.length - 6]) * 100;
  const chg20 = ((last - closes[closes.length - 21]) / closes[closes.length - 21]) * 100;
  return { sma20, sma50, hi52, lo52, chg5, chg20, last,
    trend: last > sma20 && sma20 > sma50 ? 'uptrend' : last < sma20 && sma20 < sma50 ? 'downtrend' : 'sideways' };
}

/** Full analysis of one stock. ctx: { metrics, spy, earnings, status } */
export async function analyzeSymbol(symbol, ctx) {
  let m = ctx.metrics[symbol];
  const crypto = isCrypto(symbol);
  if (!m) { const b = (await getBars([symbol], '5m'))[symbol]; m = b?.length ? computeMetrics(b, { crypto }) : null; }
  if (!m) return null;
  const d = await dailyTrend(symbol).catch(() => null);
  const gold = isGold(symbol);
  const benchSym = crypto ? 'BTC-USD' : 'SPY';
  const spy = gold ? null : ctx.metrics[benchSym];
  const news = store.recentNews(400).filter((n) => n.symbols.includes(symbol) && Date.now() - n.ts < 48 * 3600000);
  const pos = news.filter((n) => n.tone === 'positive'), neg = news.filter((n) => n.tone === 'negative');
  const earn = crypto ? null : ctx.earnings.find((e) => e.symbol === symbol);

  const points = []; // { text, w } w>0 bullish, w<0 bearish
  const add = (w, text) => points.push({ w, text });
  if (m.price >= m.vwap) add(1, `Above VWAP (${r2(m.vwap)}): today's buyers are in profit.`);
  else add(-1, `Below VWAP (${r2(m.vwap)}): today's average buyer is losing money.`);
  if (m.ema9 != null && m.ema21 != null) m.ema9 > m.ema21 ? add(1, 'Short-term trend up (EMA 9 > EMA 21 on 5-min).') : add(-1, 'Short-term trend down (EMA 9 < EMA 21 on 5-min).');
  if (m.rsi != null) {
    if (m.rsi > 75) add(-1, `RSI ${m.rsi.toFixed(0)}: overbought, so pullback risk is high.`);
    else if (m.rsi >= 55) add(1, `RSI ${m.rsi.toFixed(0)}: healthy momentum.`);
    else if (m.rsi < 30) add(0, `RSI ${m.rsi.toFixed(0)}: oversold. A bounce is possible but the trend is down.`);
    else if (m.rsi < 45) add(-1, `RSI ${m.rsi.toFixed(0)}: weak momentum.`);
  }
  if (m.rvol != null) add(0, m.rvol >= 1.5 ? `Volume ${m.rvol.toFixed(1)}x normal: big players are active, so moves are more reliable.` : m.rvol < 0.8 ? `Volume only ${m.rvol.toFixed(1)}x normal: quiet, so moves are less reliable.` : `Volume about normal (${m.rvol.toFixed(1)}x).`);
  if (d) {
    if (d.trend === 'uptrend') add(1, `Daily uptrend: above the 20-day (${r2(d.sma20)}) and 50-day (${r2(d.sma50)}) averages.`);
    else if (d.trend === 'downtrend') add(-1, `Daily downtrend: below the 20-day (${r2(d.sma20)}) and 50-day (${r2(d.sma50)}) averages.`);
    else add(0, `Daily trend sideways (20-day ${r2(d.sma20)}, 50-day ${r2(d.sma50)}).`);
  }
  const bn = crypto ? 'Bitcoin' : 'Market (SPY)';
  if (spy && symbol !== benchSym) spy.price >= spy.vwap ? add(1, `${bn} above its VWAP: tailwind.`) : add(-1, `${bn} below its VWAP: headwind for longs.`);
  if (crypto && !gold && ctx.fearGreed?.value != null) {
    const v = ctx.fearGreed.value;
    add(v >= 80 ? -1 : 0, `Fear & Greed ${v} (${ctx.fearGreed.label}): ${v <= 25 ? 'panic mood, sharp bounces and drops both likely' : v >= 75 ? 'euphoria, pullback risk high' : 'normal mood'}.`);
  }
  if (pos.length > neg.length) add(1, `News leans positive (${pos.length} positive vs ${neg.length} negative in 48h).`);
  else if (neg.length > pos.length) add(-1, `News leans negative (${neg.length} negative vs ${pos.length} positive in 48h).`);
  if (earn) add(0, `Earnings on ${earn.date}. Expect a big gap; avoid holding into it.`);

  const score = points.reduce((s, p) => s + p.w, 0);
  const bias = score >= 3 ? 'Bullish' : score <= -2 ? 'Bearish' : 'Neutral';
  const breakout = crypto ? (m.hi4h ?? m.dayHigh) : Math.max(m.or?.high ?? 0, m.dayHigh);
  const thing = gold ? 'market' : crypto ? 'coin' : 'stock';
  const plan = bias === 'Bullish'
    ? `Look for a long only on a clean setup: a 5-min close above ${r2(breakout)} on volume, or a bounce off VWAP ${r2(m.vwap)}. A stop below VWAP keeps risk small.`
    : bias === 'Bearish'
      ? `Avoid longs. It must reclaim VWAP ${r2(m.vwap)} and hold before a buy makes sense. Chasing a falling ${thing} is how beginners lose money.`
      : `No edge right now. Wait for it to pick a direction: above ${r2(breakout)} (bullish) or below the day low ${r2(m.dayLow)} (bearish).`;

  return {
    symbol, bias, score, price: m.price, changePct: m.changePct, points, plan,
    crypto, display: dsym(symbol),
    levels: { vwap: m.vwap, orHigh: m.or?.high ?? null, orLow: m.or?.low ?? null, dayHigh: m.dayHigh, dayLow: m.dayLow, prevHigh: m.prevHigh, prevLow: m.prevLow, hi4h: crypto ? m.hi4h : null, lo4h: crypto ? m.lo4h : null },
    stats: { rsi: m.rsi, rvol: m.rvol, atr: m.atr },
    daily: d, earnings: earn ?? null,
    news: [...neg, ...pos, ...news.filter((n) => n.tone === 'neutral')].slice(0, 5).map((n) => ({ headline: n.headline, tone: n.tone, source: n.source, url: n.url, ts: n.ts })),
    newsCounts: { positive: pos.length, negative: neg.length, total: news.length },
  };
}

/** Whole-market read from SPY/QQQ, watchlist breadth and news tone. */
export function analyzeMarket(ctx) {
  const { metrics, watchlist } = ctx;
  const spy = metrics.SPY, qqq = metrics.QQQ;
  const rows = watchlist.filter((s) => !['SPY', 'QQQ'].includes(s)).map((s) => ({ s, m: metrics[s] })).filter((x) => x.m);
  const aboveVwap = rows.filter((x) => x.m.price >= x.m.vwap).length;
  const up = rows.filter((x) => (x.m.changePct ?? 0) > 0).length;
  const sorted = [...rows].sort((a, b) => (b.m.changePct ?? 0) - (a.m.changePct ?? 0));
  const news = store.recentNews(400).filter((n) => Date.now() - n.ts < 12 * 3600000 && !n.symbols.some((y) => y === 'CRYPTO' || isCrypto(y)));
  const pos = news.filter((n) => n.tone === 'positive').length, neg = news.filter((n) => n.tone === 'negative').length;

  let score = 0; const points = [];
  if (spy) { const a = spy.price >= spy.vwap; score += a ? 1 : -1; points.push({ w: a ? 1 : -1, text: `S&P 500 (SPY) ${sgn(spy.changePct ?? 0)}%, ${a ? 'above' : 'below'} VWAP.` }); }
  if (qqq) { const a = qqq.price >= qqq.vwap; score += a ? 1 : -1; points.push({ w: a ? 1 : -1, text: `Nasdaq (QQQ) ${sgn(qqq.changePct ?? 0)}%, ${a ? 'above' : 'below'} VWAP.` }); }
  if (rows.length) {
    const pct = aboveVwap / rows.length;
    const w = pct >= 0.6 ? 1 : pct <= 0.4 ? -1 : 0; score += w;
    points.push({ w, text: `${aboveVwap} of ${rows.length} watchlist stocks above VWAP; ${up} green, ${rows.length - up} red.` });
  }
  if (spy?.rvol != null && spy.rvol >= 1.5) points.push({ w: 0, text: `Heavy market volume (${spy.rvol.toFixed(1)}x): a big-money day, so moves can run.` });
  if (pos || neg) { const w = pos > neg * 1.5 ? 1 : neg > pos * 1.5 ? -1 : 0; score += w; points.push({ w, text: `News tone (12h): ${pos} positive, ${neg} negative headlines.` }); }

  const regime = score >= 2 ? 'Risk-on' : score <= -2 ? 'Risk-off' : 'Mixed';
  const advice = regime === 'Risk-on'
    ? 'Good conditions for long setups. Still wait for a clean breakout or VWAP bounce.'
    : regime === 'Risk-off'
      ? 'Sellers in control. Take fewer, smaller long trades (or none). The engine will mostly sit out, which is a valid trade.'
      : 'Choppy, mixed market. Only take Strong signals and keep size small.';
  return {
    regime, score, points, advice,
    leaders: sorted.slice(0, 3).map((x) => ({ symbol: x.s, changePct: x.m.changePct })),
    laggards: sorted.slice(-3).reverse().map((x) => ({ symbol: x.s, changePct: x.m.changePct })),
    headlines: news.filter((n) => n.tone !== 'neutral').slice(0, 5).map((n) => ({ headline: n.headline, tone: n.tone, symbols: n.symbols, source: n.source, url: n.url })),
  };
}

/** Whole crypto market read: BTC + ETH vs VWAP, breadth of your coins, crypto news tone, Fear & Greed. */
export function analyzeCryptoMarket({ metrics, watchlist, fearGreed }) {
  const btc = metrics['BTC-USD'], eth = metrics['ETH-USD'];
  const rows = watchlist.filter((s) => !['BTC-USD', 'ETH-USD'].includes(s)).map((s) => ({ s, m: metrics[s] })).filter((x) => x.m);
  const all = watchlist.map((s) => ({ s, m: metrics[s] })).filter((x) => x.m);
  const aboveVwap = rows.filter((x) => x.m.price >= x.m.vwap).length;
  const up = all.filter((x) => (x.m.changePct ?? 0) > 0).length;
  const sorted = [...all].sort((a, b) => (b.m.changePct ?? 0) - (a.m.changePct ?? 0));
  const news = store.recentNews(400).filter((n) => Date.now() - n.ts < 12 * 3600000 && n.symbols.some((x) => x === 'CRYPTO' || isCoin(x)));
  const pos = news.filter((n) => n.tone === 'positive').length, neg = news.filter((n) => n.tone === 'negative').length;
  let score = 0; const points = [];
  for (const [m, name] of [[btc, 'Bitcoin'], [eth, 'Ethereum']]) {
    if (!m) continue;
    const a = m.price >= m.vwap; score += a ? 1 : -1;
    points.push({ w: a ? 1 : -1, text: `${name} ${sgn(m.changePct ?? 0)}% (24h), ${a ? 'above' : 'below'} today's VWAP.` });
  }
  if (rows.length) {
    const pct = aboveVwap / rows.length; const w = pct >= 0.6 ? 1 : pct <= 0.4 ? -1 : 0; score += w;
    points.push({ w, text: `${aboveVwap} of ${rows.length} other coins above VWAP; ${up} of ${all.length} green over 24h.` });
  }
  if (fearGreed?.value != null) {
    const v = fearGreed.value; const w = v >= 80 ? -1 : 0;
    points.push({ w, text: `Fear & Greed ${v} (${fearGreed.label})${fearGreed.prev != null ? `, yesterday ${fearGreed.prev}` : ''}.` });
  }
  if (pos || neg) { const w = pos > neg * 1.5 ? 1 : neg > pos * 1.5 ? -1 : 0; score += w; points.push({ w, text: `Crypto news tone (12h): ${pos} positive, ${neg} negative headlines.` }); }
  const regime = score >= 2 ? 'Risk-on' : score <= -2 ? 'Risk-off' : 'Mixed';
  const advice = regime === 'Risk-on'
    ? 'Buyers in control. Look for 4-hour breakouts or VWAP bounces, and keep stops; crypto reverses fast.'
    : regime === 'Risk-off'
      ? 'Sellers in control. Crypto can drop 5–10% in hours on days like this. Fewer, smaller trades, or none.'
      : 'Choppy. Only take Strong signals, keep size small, and expect fake breakouts.';
  return {
    regime, score, points, advice, crypto: true,
    leaders: sorted.slice(0, 3).map((x) => ({ symbol: dsym(x.s), changePct: x.m.changePct })),
    laggards: sorted.slice(-3).reverse().map((x) => ({ symbol: dsym(x.s), changePct: x.m.changePct })),
    headlines: news.filter((n) => n.tone !== 'neutral').slice(0, 5).map((n) => ({ headline: n.headline, tone: n.tone, symbols: n.symbols.map(dsym), source: n.source, url: n.url })),
  };
}
