// Market data: Alpaca (live IEX feed, needs keys) or Yahoo chart JSON (free, ~delayed).
import { env, hasAlpaca } from './config.mjs';
import { isCrypto, getCryptoBars, checkCrypto } from './crypto.mjs';

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TradingDesk/0.1' };
const TF = {
  '1m': { yahoo: '1m', yrange: '5d', alpaca: '1Min', days: 4, sec: 60 },
  '5m': { yahoo: '5m', yrange: '5d', alpaca: '5Min', days: 7, sec: 300 },
  '15m': { yahoo: '15m', yrange: '1mo', alpaca: '15Min', days: 25, sec: 900 },
  '1d': { yahoo: '1d', yrange: '1y', alpaca: '1Day', days: 370, sec: 86400 },
};
export const TIMEFRAMES = Object.keys(TF);
export const tfSeconds = (tf) => TF[tf]?.sec ?? 300;
export const dataSource = () => (hasAlpaca() ? 'alpaca-iex' : 'yahoo-delayed');

let yahooBackoffUntil = 0;

async function fetchJson(url, headers = {}, timeoutMs = 12000) {
  const res = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`HTTP ${res.status} ${url.split('?')[0]} ${body.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function yahooBars(symbol, tf) {
  if (Date.now() < yahooBackoffUntil) throw new Error('Yahoo rate-limited, backing off');
  const c = TF[tf];
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${c.yahoo}&range=${c.yrange}&includePrePost=false`;
  let j;
  try { j = await fetchJson(url); } catch (e) {
    if (e.status === 429) yahooBackoffUntil = Date.now() + 60000;
    throw e;
  }
  const r = j?.chart?.result?.[0];
  if (!r?.timestamp) return [];
  const q = r.indicators.quote[0];
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.open[i] == null || q.close[i] == null) continue;
    out.push({ t: r.timestamp[i], o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] ?? 0 });
  }
  return out;
}

const alpacaHeaders = () => ({ 'APCA-API-KEY-ID': env.alpacaKey, 'APCA-API-SECRET-KEY': env.alpacaSecret });

async function alpacaBarsMulti(symbols, tf) {
  const c = TF[tf];
  const start = new Date(Date.now() - c.days * 86400000).toISOString();
  const out = Object.fromEntries(symbols.map((s) => [s, []]));
  let token = '';
  for (let page = 0; page < 20; page++) {
    const url = `https://data.alpaca.markets/v2/stocks/bars?symbols=${symbols.join(',')}&timeframe=${c.alpaca}&start=${start}&limit=10000&feed=iex&adjustment=split${token ? `&page_token=${token}` : ''}`;
    const j = await fetchJson(url, alpacaHeaders());
    for (const [sym, bars] of Object.entries(j.bars || {})) {
      for (const b of bars) out[sym].push({ t: Math.floor(Date.parse(b.t) / 1000), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    }
    token = j.next_page_token;
    if (!token) break;
  }
  if (tf !== '1d') for (const s of symbols) out[s] = out[s].filter((b) => inRegularSession(b.t));
  return out;
}

function inRegularSession(unixSec) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(unixSec * 1000));
  const m = Number(f.find((p) => p.type === 'hour').value) * 60 + Number(f.find((p) => p.type === 'minute').value);
  return m >= 570 && m < 960;
}

/** Bars for many symbols at one timeframe → { SYM: bars[] }. Failures leave the symbol out. */
export async function getBars(all, tf = '5m') {
  if (!all.length) return {};
  const coins = all.filter(isCrypto);
  const symbols = all.filter((s) => !isCrypto(s));
  if (coins.length) {
    const c = await getCryptoBars(coins, tf);
    if (!symbols.length) return c;
    return { ...(await getBars(symbols, tf)), ...c };
  }
  if (hasAlpaca()) {
    try { return await alpacaBarsMulti(symbols, tf); } catch (e) { console.warn('[market] alpaca bars failed, using yahoo:', e.message); }
  }
  const out = {};
  // Yahoo is per-symbol; run a few at a time to stay polite.
  for (let i = 0; i < symbols.length; i += 4) {
    const chunk = symbols.slice(i, i + 4);
    const res = await Promise.allSettled(chunk.map((s) => yahooBars(s, tf)));
    res.forEach((r, k) => { if (r.status === 'fulfilled') out[chunk[k]] = r.value; else console.warn(`[market] ${chunk[k]} ${tf}:`, r.reason.message); });
  }
  return out;
}

/** Validate a ticker exists (used when adding to the watchlist). */
export async function checkSymbol(symbol) {
  if (isCrypto(symbol)) return checkCrypto(symbol);
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
    const j = await fetchJson(url);
    const meta = j?.chart?.result?.[0]?.meta;
    if (!meta) return null;
    return { symbol: meta.symbol, name: meta.longName || meta.shortName || meta.symbol, exchange: meta.fullExchangeName, type: meta.instrumentType };
  } catch { return null; }
}

// ---------- Alpaca paper trading REST ----------
const PAPER = 'https://paper-api.alpaca.markets';
export async function alpaca(method, path, body) {
  const res = await fetch(PAPER + path, {
    method, headers: { ...alpacaHeaders(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000),
  });
  const text = await res.text();
  const j = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`Alpaca ${res.status}: ${j?.message || text.slice(0, 160)}`);
  return j;
}
