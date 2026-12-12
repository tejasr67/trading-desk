// Crypto side of the desk: Binance public market data (real-time, no key), Coinbase fallback,
// crypto news (Cointelegraph + Decrypt RSS), Fear & Greed index. Symbols are stored as BTC-USD.
import { createHash } from 'node:crypto';
import { newsTone } from './signals.mjs';

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TradingDesk/0.1' };
export const isCrypto = (s) => typeof s === 'string' && s.endsWith('-USD');
export const base = (s) => s.replace(/-USD$/, '');
/** Gold desk: XAU-USD, priced live from Binance PAXG (a token backed 1:1 by a troy ounce of gold). */
export const GOLD = 'XAU-USD';
export const isGold = (s) => s === GOLD;
/** A real coin (crypto desk), not gold. */
export const isCoin = (s) => isCrypto(s) && !isGold(s);
/** Exchange pair for a symbol: XAU-USD → PAXG, BTC-USD → BTC. */
export const pairBase = (s) => (isGold(s) ? 'PAXG' : base(s));
export const GOLD_WORDS = /\b(gold|xau|xauusd|xau\/usd|paxg|bullion)\b/i;
/** Display name: BTC-USD → BTC, stocks unchanged. */
export const dsym = (s) => (isCrypto(s) ? base(s) : s);

// Coins we recognise in plain text ("buy btc") and in headlines.
export const COINS = {
  BTC: /\b(bitcoin|btc)\b/i, ETH: /\b(ethereum|ether|eth)\b/i, SOL: /\b(solana|sol)\b/i, XRP: /\b(xrp|ripple)\b/i,
  DOGE: /\b(dogecoin|doge)\b/i, BNB: /\b(bnb|binance coin)\b/i, ADA: /\b(cardano|ada)\b/i, AVAX: /\b(avalanche|avax)\b/i,
  LINK: /\b(chainlink)\b/i, LTC: /\b(litecoin|ltc)\b/i, DOT: /\b(polkadot)\b/i, TRX: /\b(tron|trx)\b/i,
  SHIB: /\b(shiba inu|shib)\b/i, TON: /\b(toncoin)\b/i, SUI: /\b(sui)\b/i, PEPE: /\b(pepe)\b/i,
};
export const KNOWN = new Set(Object.keys(COINS));

/** Day boundary for crypto stats/VWAP: 00:00 UTC (4:00 am UAE). */
export const utcDayStart = (ms = Date.now()) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
export const utcDate = (unixSec) => new Date(unixSec * 1000).toISOString().slice(0, 10);

// Price formatting/rounding that works for $90,000 BTC and $0.0000123 PEPE.
export function rp(x) {
  if (x == null || !Number.isFinite(x)) return x;
  const a = Math.abs(x);
  const d = a >= 10 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 6 : 10;
  return Math.round(x * 10 ** d) / 10 ** d;
}
export function fp(x) {
  if (x == null || !Number.isFinite(x)) return '–';
  const a = Math.abs(x);
  if (a >= 10) return x.toFixed(2);
  if (a >= 1) return x.toFixed(3);
  if (a >= 0.01) return x.toFixed(5);
  return x.toPrecision(4);
}
/** Quantity: whole shares for stocks, up to 6 decimals for coins. */
export const fq = (q) => (Number.isInteger(q) ? String(q) : String(Number(q.toFixed(6))));
export const floorQty = (q, crypto) => (crypto ? Math.floor(q * 1e6) / 1e6 : Math.floor(q));

async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}`);
  return res.json();
}

const BIN = { '1m': ['1m', 1], '5m': ['5m', 2], '15m': ['15m', 1], '1d': ['1d', 1] }; // [interval, pages of 1000]
const CB = { '1m': 60, '5m': 300, '15m': 900, '1d': 86400 };

async function binanceBars(symbol, tf) {
  const [interval, pages] = BIN[tf] ?? BIN['5m'];
  const pair = `${pairBase(symbol)}USDT`;
  let out = [];
  let endTime = null;
  for (let p = 0; p < pages; p++) {
    const url = `https://api.binance.com/api/v3/klines?symbol=${pair}&interval=${interval}&limit=${tf === '1d' ? 400 : 1000}${endTime ? `&endTime=${endTime}` : ''}`;
    const rows = await fetchJson(url);
    if (!Array.isArray(rows) || !rows.length) break;
    const bars = rows.map((r) => ({ t: Math.floor(r[0] / 1000), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
    out = [...bars, ...out];
    endTime = rows[0][0] - 1;
  }
  return out;
}

async function coinbaseBars(symbol, tf) {
  const g = CB[tf] ?? 300;
  const rows = await fetchJson(`https://api.exchange.coinbase.com/products/${pairBase(symbol)}-USD/candles?granularity=${g}`);
  return rows.map((r) => ({ t: r[0], l: r[1], h: r[2], o: r[3], c: r[4], v: r[5] })).sort((a, b) => a.t - b.t);
}

export const cryptoSource = { name: 'binance', error: null };

/** Bars for crypto symbols → { 'BTC-USD': bars[] }. Binance first, Coinbase if Binance fails. */
export async function getCryptoBars(symbols, tf = '5m') {
  const out = {};
  const res = await Promise.allSettled(symbols.map(async (s) => {
    try { return await binanceBars(s, tf); } catch (e) {
      cryptoSource.error = e.message;
      return coinbaseBars(s, tf);
    }
  }));
  res.forEach((r, i) => { if (r.status === 'fulfilled' && r.value.length) out[symbols[i]] = r.value; });
  return out;
}

/** Does Binance (or Coinbase) list this coin? Returns { symbol, name } or null. */
export async function checkCrypto(sym) {
  if (GOLD_WORDS.test(sym) || /^XAU/i.test(sym)) return { symbol: GOLD, name: 'Gold (XAU/USD via PAXG)' };
  const b = base(sym.toUpperCase().replace(/[-/]?(USDT|USD)$/, ''));
  if (!/^[A-Z0-9]{2,10}$/.test(b)) return null;
  try { const j = await fetchJson(`https://api.binance.com/api/v3/ticker/price?symbol=${b}USDT`); if (j.price) return { symbol: `${b}-USD`, name: `${b} / USD` }; } catch { /* try coinbase */ }
  try { const j = await fetchJson(`https://api.exchange.coinbase.com/products/${b}-USD`); if (j.id) return { symbol: `${b}-USD`, name: j.display_name || `${b} / USD` }; } catch { /* none */ }
  return null;
}

// ---------- news ----------
const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);
const decode = (s = '') => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;|&#8217;/g, "'")
  .replace(/&#8216;|&#8220;|&#8221;/g, '"').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const CRYPTO_WORDS = /\b(crypto\w*|bitcoin|btc|ether(eum)?|blockchain|tokens?|stablecoins?|defi|web3|altcoins?|digital assets?|nfts?|mining|miners?|etfs?|coinbase|binance|wallets?|on-chain|memecoins?|exchange|sec|cbdc|digital euro|digital dollar)\b/i;
const FEEDS = [
  { url: 'https://cointelegraph.com/rss', source: 'Cointelegraph' },
  { url: 'https://decrypt.co/feed', source: 'Decrypt' },
];

/**
 * Crypto headlines tagged to coins on your list by keyword. Stories that mention no coin
 * on your list are tagged CRYPTO (whole-market news) so they still show and feed the market read.
 */
export async function fetchCryptoNews(watch) {
  const items = [];
  const res = await Promise.allSettled(FEEDS.map(async (f) => {
    const r = await fetch(f.url, { headers: UA, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`${f.source} ${r.status}`);
    const xml = await r.text();
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const get = (tag) => decode(m[1].match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1]);
      const headline = get('title'); const link = get('link');
      if (!headline) continue;
      const summary = get('description').slice(0, 400);
      const text = `${headline} ${summary}`;
      const tagged = watch.filter((s) => (COINS[base(s)] ?? new RegExp(`\\b${base(s)}\\b`, 'i')).test(headline));
      if (!tagged.length && !CRYPTO_WORDS.test(headline)) continue; // e.g. Decrypt's AI coverage
      items.push({
        id: hash(link || headline), ts: Date.parse(get('pubDate')) || Date.now(), symbols: tagged.length ? tagged : ['CRYPTO'],
        headline, summary, source: f.source, url: link, tone: newsTone(text),
      });
    }
  }));
  const errors = res.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
  return { items, error: errors.length === FEEDS.length ? errors.join('; ') : null };
}

// ---------- Fear & Greed (alternative.me, daily) ----------
let fg = { value: null, label: null, at: 0 };
export async function fearGreed() {
  if (Date.now() - fg.at < 30 * 60000 && fg.value != null) return fg;
  try {
    const j = await fetchJson('https://api.alternative.me/fng/?limit=2');
    const [now, prev] = j.data;
    fg = { value: Number(now.value), label: now.value_classification, prev: prev ? Number(prev.value) : null, at: Date.now() };
  } catch { /* keep last */ }
  return fg;
}
