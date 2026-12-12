import { useEffect, useReducer, useRef, useState } from 'react';
import type { DeskEvent, DeskState, Earning, MarketPayload, NewsItem, Settings, Signal, Trade, Account, Breaker } from './types';

type Msg =
  | { t: 'init'; s: DeskState }
  | { t: 'market'; p: MarketPayload }
  | { t: 'signal'; s: Signal }
  | { t: 'signal-status'; id: string; status: Signal['status'] }
  | { t: 'news'; n: NewsItem }
  | { t: 'event'; e: DeskEvent }
  | { t: 'trades'; trades: Trade[]; account: Account; breaker: Breaker; cryptoAccount: Account; cryptoBreaker: Breaker; goldAccount?: Account; goldBreaker?: Breaker }
  | { t: 'settings'; s: Settings }
  | { t: 'earnings'; e: { rows: Earning[]; note: string | null } }
  | { t: 'live'; l: MarketPayload & { signals: Signal[]; trades: Trade[]; events: DeskEvent[] } };

/** Newest copies first, then older items the light refresh did not include. */
function mergeById<T extends { id: string | number }>(fresh: T[], old: T[]) {
  const ids = new Set(fresh.map((x) => x.id));
  return [...fresh, ...old.filter((x) => !ids.has(x.id))];
}

function reduce(s: DeskState | null, m: Msg): DeskState | null {
  if (m.t === 'init') return m.s;
  if (!s) return s;
  switch (m.t) {
    case 'market': return { ...s, ...m.p };
    case 'signal': return { ...s, signals: [m.s, ...s.signals.filter((x) => x.id !== m.s.id)].slice(0, 150) };
    case 'signal-status': return { ...s, signals: s.signals.map((x) => (x.id === m.id ? { ...x, status: m.status } : x)) };
    case 'news': return s.news.some((n) => n.id === m.n.id) ? s : { ...s, news: [m.n, ...s.news].sort((a, b) => b.ts - a.ts).slice(0, 200) };
    case 'event': return { ...s, events: [m.e, ...s.events].slice(0, 300) };
    case 'trades': return { ...s, trades: m.trades, account: m.account, breaker: m.breaker, cryptoAccount: m.cryptoAccount ?? s.cryptoAccount, cryptoBreaker: m.cryptoBreaker ?? s.cryptoBreaker, goldAccount: m.goldAccount ?? s.goldAccount, goldBreaker: m.goldBreaker ?? s.goldBreaker };
    case 'settings': return { ...s, settings: m.s, watchlist: m.s.watchlist, cryptoWatchlist: m.s.cryptoWatchlist ?? s.cryptoWatchlist, goldWatchlist: m.s.goldWatchlist ?? s.goldWatchlist };
    case 'earnings': return { ...s, earnings: m.e };
    case 'live': { const { signals, trades, events, ...p } = m.l; return { ...s, ...p, signals: mergeById(signals, s.signals).slice(0, 150), trades: mergeById(trades, s.trades), events: mergeById(events, s.events).slice(0, 300) }; }
  }
}

export function useDesk() {
  const [state, dispatch] = useReducer(reduce, null);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);

  useEffect(() => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      try {
        const r = await fetch('/api/state');
        if (!r.ok) throw new Error(`Server returned ${r.status}`);
        dispatch({ t: 'init', s: await r.json() });
        setError(null);
      } catch (e) {
        setError(`Can't reach the Trading Desk server. Is it running? (${(e as Error).message})`);
        retry = setTimeout(connect, 4000);
        return;
      }
      // Phone link (Cloudflare tunnel) holds back live streams, so there we refresh by asking every few seconds.
      if (!/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) {
        setLive(true);
        let tick = 0;
        const poll = async () => {
          if (stopped) return;
          try {
            if (document.visibilityState === 'visible') {
              tick++;
              if (tick % 12 === 0) { // full refresh about once a minute (news, earnings, settings)
                const r = await fetch('/api/state'); if (r.ok) dispatch({ t: 'init', s: await r.json() });
              } else {
                const r = await fetch('/api/live');
                if (r.status === 401) { location.reload(); return; }
                if (r.ok) dispatch({ t: 'live', l: await r.json() });
              }
              setLive(true);
            }
          } catch { setLive(false); }
          retry = setTimeout(poll, 5000);
        };
        retry = setTimeout(poll, 5000);
        return;
      }
      const es = new EventSource('/api/stream');
      esRef.current = es;
      const on = <T,>(name: string, fn: (d: T) => void) => es.addEventListener(name, (ev) => fn(JSON.parse((ev as MessageEvent).data)));
      on<MarketPayload>('market', (p) => dispatch({ t: 'market', p }));
      on<Signal>('signal', (s) => dispatch({ t: 'signal', s }));
      on<{ id: string; status: Signal['status'] }>('signal-status', (d) => dispatch({ t: 'signal-status', ...d }));
      on<NewsItem>('news', (n) => dispatch({ t: 'news', n }));
      on<DeskEvent>('event', (e) => dispatch({ t: 'event', e }));
      on<{ trades: Trade[]; account: Account; breaker: Breaker; cryptoAccount: Account; cryptoBreaker: Breaker; goldAccount?: Account; goldBreaker?: Breaker }>('trades', (d) => dispatch({ t: 'trades', ...d }));
      on<Settings>('settings', (s) => dispatch({ t: 'settings', s }));
      on<{ rows: Earning[]; note: string | null }>('earnings', (e) => dispatch({ t: 'earnings', e }));
      es.onopen = () => setLive(true);
      es.onerror = () => {
        setLive(false);
        es.close();
        if (!stopped) retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => { stopped = true; clearTimeout(retry); esRef.current?.close(); };
  }, []);

  return { state, live, error };
}

export async function post<T = unknown>(url: string, body: unknown = {}): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j as T;
}

// ---------- formatting ----------
const uaeTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit' });
const uaeDateTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const nyTime = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
export const fmtUae = (ms: number) => uaeTime.format(ms);
export const fmtUaeFull = (ms: number) => uaeDateTime.format(ms);
export const fmtNy = (ms: number) => nyTime.format(ms);
export const usd = (x: number | null | undefined, dp = 2) =>
  x == null || !Number.isFinite(x) ? '–' : `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
/** Decimals that suit the price: 2 for $90,000 BTC and NVDA, 5 for $0.048 DOGE. */
export const priceDp = (x: number) => { const a = Math.abs(x); return a >= 10 ? 2 : a >= 1 ? 3 : a >= 0.01 ? 5 : 8; };
export const num = (x: number | null | undefined, dp?: number) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('en-US', { minimumFractionDigits: dp ?? priceDp(x), maximumFractionDigits: dp ?? priceDp(x) }));
export const GOLD = 'XAU-USD';
export const isGold = (s: string) => s === GOLD;
export const isCrypto = (s: string) => s.endsWith('-USD');
/** Which desk a symbol belongs to: gold (XAU-USD), crypto (BTC-USD…) or US stocks. */
export const modeOf = (s: string): 'stocks' | 'crypto' | 'gold' => (isGold(s) ? 'gold' : isCrypto(s) ? 'crypto' : 'stocks');
export const newsMode = (symbols: string[]): 'stocks' | 'crypto' | 'gold' => (symbols.includes(GOLD) ? 'gold' : symbols.some((x) => x === 'CRYPTO' || isCrypto(x)) ? 'crypto' : 'stocks');
export const isCryptoNews = (symbols: string[]) => newsMode(symbols) === 'crypto';
/** Display name: XAU-USD → XAU/USD, BTC-USD → BTC, stocks unchanged. */
export const dname = (s: string) => (isGold(s) ? 'XAU/USD' : s.replace(/-USD$/, ''));
export const qtyFmt = (q: number) => (Number.isInteger(q) ? String(q) : String(Number(q.toFixed(6))));
export const pct = (x: number | null | undefined, dp = 2) => (x == null || !Number.isFinite(x) ? '–' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(dp)}%`);
export const compact = (x: number) => Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(x);
export function ago(ms: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function countdown(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(sec).padStart(2, '0')}s`;
}

export function useNow(everyMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(id); }, [everyMs]);
  return now;
}

/** Direction-aware P&L after simulated fees (shorts gain when price falls). */
export const tradePnl = (t: Trade, price: number) => (t.side === 'short' ? -1 : 1) * (price - t.entry) * t.qty - (t.entry + price) * t.qty * (t.fee_rate ?? 0);
export const tradeR = (t: Trade, price: number) => ((t.side === 'short' ? -1 : 1) * (price - t.entry)) / (Math.abs(t.entry - t.stop) || 1);
