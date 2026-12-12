// News: Alpaca news API (Benzinga, real-time, needs keys) or Yahoo Finance RSS per ticker.
// Earnings: FMP stable earnings calendar (free tier).
import { createHash } from 'node:crypto';
import { env, hasAlpaca } from './config.mjs';
import { newsTone } from './signals.mjs';

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TradingDesk/0.1' };
const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);
const decode = (s = '') => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/<[^>]+>/g, '').trim();

async function yahooRss(symbol) {
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Yahoo RSS ${res.status}`);
  const xml = await res.text();
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const get = (tag) => decode(m[1].match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1]);
    const link = get('link');
    const headline = get('title');
    if (!headline) continue;
    const ts = Date.parse(get('pubDate')) || Date.now();
    items.push({ id: hash(link || headline), ts, symbols: [symbol], headline, summary: get('description').slice(0, 400), source: 'Yahoo Finance', url: link });
  }
  return items;
}

async function alpacaNews(symbols) {
  const url = `https://data.alpaca.markets/v1beta1/news?symbols=${symbols.join(',')}&limit=50&sort=desc&include_content=false`;
  const res = await fetch(url, { headers: { 'APCA-API-KEY-ID': env.alpacaKey, 'APCA-API-SECRET-KEY': env.alpacaSecret }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Alpaca news ${res.status}`);
  const j = await res.json();
  return (j.news || []).map((n) => ({
    id: `a${n.id}`, ts: Date.parse(n.created_at), symbols: (n.symbols || []).filter((s) => symbols.includes(s)),
    headline: n.headline, summary: decode(n.summary || '').slice(0, 400), source: n.source ? n.source[0].toUpperCase() + n.source.slice(1) : 'Alpaca', url: n.url,
  }));
}

/** Fetch latest news for the watchlist; returns items with a keyword-based tone. */
export async function fetchNews(symbols) {
  let items = [];
  if (hasAlpaca()) {
    try { items = await alpacaNews(symbols); } catch (e) { console.warn('[news] alpaca failed, using yahoo:', e.message); }
  }
  if (!items.length) {
    for (let i = 0; i < symbols.length; i += 4) {
      const chunk = symbols.slice(i, i + 4);
      const res = await Promise.allSettled(chunk.map(yahooRss));
      res.forEach((r) => { if (r.status === 'fulfilled') items.push(...r.value); });
    }
  }
  // Same story under several tickers → merge symbols.
  const byId = new Map();
  for (const it of items) {
    const prev = byId.get(it.id);
    if (prev) prev.symbols = [...new Set([...prev.symbols, ...it.symbols])];
    else byId.set(it.id, { ...it, tone: newsTone(`${it.headline} ${it.summary}`) });
  }
  return [...byId.values()].filter((n) => n.symbols.length);
}

/** Gold headlines: Yahoo Finance RSS for gold futures (GC=F) and the GLD ETF, tagged XAU-USD. */
export async function fetchGoldNews() {
  const res = await Promise.allSettled(['GC=F', 'GLD'].map(yahooRss));
  const byId = new Map();
  for (const r of res) if (r.status === 'fulfilled') for (const it of r.value) {
    if (!byId.has(it.id)) byId.set(it.id, { ...it, symbols: ['XAU-USD'], tone: newsTone(`${it.headline} ${it.summary}`) });
  }
  const failed = res.filter((r) => r.status === 'rejected');
  return { items: [...byId.values()], error: failed.length === res.length ? failed[0].reason.message : null };
}

export async function fetchEarnings(fromDate, toDate) {
  if (!env.fmpKey) return { rows: [], note: 'No FMP_API_KEY set' };
  const url = `https://financialmodelingprep.com/stable/earnings-calendar?from=${fromDate}&to=${toDate}&apikey=${env.fmpKey}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) return { rows: [], note: `FMP ${res.status}` };
  const j = await res.json();
  return { rows: Array.isArray(j) ? j.map((r) => ({ symbol: r.symbol, date: r.date, epsEstimated: r.epsEstimated, revenueEstimated: r.revenueEstimated })) : [], note: null };
}
