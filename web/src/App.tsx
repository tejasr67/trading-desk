import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Zap, CandlestickChart, List, Newspaper, Wallet } from 'lucide-react';
import { AccountsView } from './components/AccountsView';

type MobileTab = 'money' | 'signals' | 'chart' | 'watch' | 'news';
const MOBILE_TABS: { k: MobileTab; label: string; Icon: typeof Zap }[] = [
  { k: 'money', label: 'Accounts', Icon: Wallet },
  { k: 'signals', label: 'Signals', Icon: Zap },
  { k: 'chart', label: 'Chart', Icon: CandlestickChart },
  { k: 'watch', label: 'Watchlist', Icon: List },
  { k: 'news', label: 'News', Icon: Newspaper },
];

/** Phone only: fixed bottom tab bar, one section on screen at a time. Hidden from lg up. */
function MobileNav({ tab, onTab, liveSignals }: { tab: MobileTab; onTab: (t: MobileTab) => void; liveSignals: number }) {
  return (
    <nav aria-label="Sections" className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden">
      <div className="mx-auto grid max-w-xl grid-cols-5">
        {MOBILE_TABS.map(({ k, label, Icon }) => {
          const on = tab === k;
          return (
            <button key={k} onClick={() => onTab(k)} aria-current={on ? 'page' : undefined}
              className={`relative flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors [touch-action:manipulation] ${on ? 'text-accent-ink' : 'text-muted active:text-ink'}`}>
              {on && <span aria-hidden className="absolute top-0 h-0.5 w-10 rounded-full bg-accent" />}
              <span className="relative">
                <Icon className="size-5" aria-hidden />
                {k === 'signals' && liveSignals > 0 && (
                  <span className="absolute -top-1.5 -right-2.5 grid min-w-4 place-items-center rounded-full bg-up px-1 text-[10px] font-semibold leading-4 text-bg">{liveSignals}</span>
                )}
              </span>
              {label}
              {k === 'signals' && liveSignals > 0 && <span className="sr-only">, {liveSignals} live</span>}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
import { useDesk, modeOf, newsMode, GOLD } from './lib/desk';
import type { DeskState, Mode } from './lib/types';
import { Header } from './components/Header';
import { Watchlist } from './components/Watchlist';
import { ChartPanel } from './components/ChartPanel';
import { SignalsPanel } from './components/Signals';
import { NewsPanel, EarningsPanel, FearGreedPanel } from './components/NewsPanel';
import { BottomTabs } from './components/BottomTabs';
import { SettingsDrawer } from './components/SettingsDrawer';
import { TradeView } from './components/TradeView';

/** Small panel under the gold watchlist: where the price comes from and when gold really trades. */
function GoldNote({ open }: { open: boolean }) {
  return (
    <section aria-label="About gold" className="rounded-xl border border-line bg-surface p-3 text-xs text-ink-2">
      <h2 className="mb-1.5 text-sm font-semibold text-ink">Gold · XAU/USD</h2>
      <p className={open ? 'text-up-ink' : 'text-amber-ink'}>{open ? '● Gold market open' : '● Gold market closed (weekend or daily break)'}</p>
      <p className="mt-1.5">Live price from Binance PAXG: 1 token = 1 troy ounce of gold, usually within a few dollars of spot.</p>
      <p className="mt-1.5">Real gold trades Sun 2:00 am – Sat 1:00 am UAE. PAXG keeps trading on weekends, but thinly.</p>
      <p className="mt-1.5">Moves most on the US dollar, interest rates and US data (Fed, CPI, jobs). Long or short, own paper account.</p>
    </section>
  );
}

export default function App() {
  const { state: s, live, error } = useDesk();
  const [mode, setModeState] = useState<Mode>(() => { const m = localStorage.getItem('desk.mode'); return m === 'crypto' || m === 'gold' ? m : 'stocks'; });
  const [selected, setSelected] = useState(() => (mode === 'gold' ? GOLD : localStorage.getItem(`desk.symbol.${mode}`) || (mode === 'crypto' ? 'BTC-USD' : localStorage.getItem('desk.symbol') || 'NVDA')));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; msg: string; bad: boolean }[]>([]);
  const [chartKey, setChartKey] = useState(0);
  const lastRun = useRef(0);
  const [view, setView] = useState<{ symbol: string; banner: string | null } | null>(null);
  const seenEvent = useRef<number | null>(null);
  const [tab, setTabState] = useState<MobileTab>(() => (localStorage.getItem('desk.mtab') as MobileTab) || 'signals');
  const setTab = useCallback((t: MobileTab) => { setTabState(t); localStorage.setItem('desk.mtab', t); window.scrollTo({ top: 0 }); }, []);
  const hideUnless = (t: MobileTab) => (tab === t ? '' : 'max-lg:hidden');

  const toast = useCallback((msg: string, bad = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg, bad }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), bad ? 6000 : 4000);
  }, []);
  const select = useCallback((sym: string) => {
    const m: Mode = modeOf(sym);
    setSelected(sym); localStorage.setItem(`desk.symbol.${m}`, sym);
    setModeState(m); localStorage.setItem('desk.mode', m);
  }, []);
  const setMode = useCallback((m: Mode) => {
    setModeState(m); localStorage.setItem('desk.mode', m);
    setSelected(m === 'gold' ? GOLD : localStorage.getItem(`desk.symbol.${m}`) || (m === 'crypto' ? 'BTC-USD' : 'NVDA'));
  }, []);
  // From the All accounts view: open that market, or that trade's chart.
  const pick = useCallback((m: Mode, sym?: string) => {
    if (sym) { select(sym); if (window.innerWidth < 1024) setTab('chart'); }
    else { setMode(m); if (window.innerWidth < 1024) setTab('signals'); }
  }, [select, setMode, setTab]);

  // One desk, three markets: everything below the header sees only the current market's data.
  const v: DeskState | null = useMemo(() => {
    if (!s) return null;
    const crypto = mode !== 'stocks';
    const inMode = (sym: string) => modeOf(sym) === mode;
    const wl = mode === 'gold' ? s.goldWatchlist ?? [GOLD] : mode === 'crypto' ? s.cryptoWatchlist ?? [] : s.watchlist;
    return {
      ...s, mode, watchlist: wl, settings: { ...s.settings, watchlist: wl },
      account: mode === 'gold' ? s.goldAccount ?? null : crypto ? s.cryptoAccount : s.account, breaker: mode === 'gold' ? s.goldBreaker ?? null : crypto ? s.cryptoBreaker : s.breaker,
      signals: s.signals.filter((x) => inMode(x.symbol)),
      news: s.news.filter((n) => newsMode(n.symbols) === mode),
      trades: s.trades.filter((t) => inMode(t.symbol)),
      events: s.events.filter((e) => !e.symbol || inMode(e.symbol)),
      earnings: crypto ? { rows: [], note: null } : s.earnings,
    };
  }, [s, mode]);

  // Refresh the chart whenever the server finishes a new market pass (stocks or crypto).
  const runStamp = mode !== 'stocks' ? s?.cryptoLastRun : s?.lastRun;
  useEffect(() => {
    if (runStamp && runStamp !== lastRun.current) { lastRun.current = runStamp; setChartKey((k) => k + 1); }
  }, [runStamp]);

  // Every buy or sell (from Telegram, a signal button or the dashboard) pops the big screen for that stock.
  const topEvent = s?.events[0];
  useEffect(() => {
    if (!topEvent) return;
    if (seenEvent.current === null) { seenEvent.current = topEvent.id; return; } // ignore history on first load
    if (topEvent.id === seenEvent.current) return;
    seenEvent.current = topEvent.id;
    if ((topEvent.kind === 'order' || topEvent.kind === 'trade') && topEvent.symbol) {
      select(topEvent.symbol); // also switches Stocks/Crypto to match the trade
      setView({ symbol: topEvent.symbol, banner: topEvent.message });
    }
  }, [topEvent, select]);

  if (!s || !v) {
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        <div>
          <p className="text-sm text-muted">{error ?? 'Loading your desk…'}</p>
          {error && <p className="mt-2 text-xs text-muted">Start it with <code className="font-mono">npm start</code> in the trading-desk folder.</p>}
        </div>
      </div>
    );
  }

  const openTrade = v.trades.find((t) => t.status === 'open' && t.symbol === selected);
  const errs = Object.entries(s.errors).filter(([, v]) => v);

  return (
    <div className="flex min-h-full flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-accent focus:px-3 focus:py-2">Skip to dashboard</a>
      <Header s={v} live={live} mode={mode} onMode={setMode} onSettings={() => setSettingsOpen(true)} />
      {errs.length > 0 && (
        <div role="status" className="flex items-center gap-2 border-b border-amber/30 bg-amber/10 px-5 py-1.5 text-xs text-amber-ink">
          <AlertTriangle className="size-3.5" /> {errs.map(([k, v]) => `${k}: ${v}`).join(' · ')}
        </div>
      )}
      {tab === 'money' && (
        <section aria-label="All accounts" className="m-3 mb-[calc(5rem+env(safe-area-inset-bottom))] rounded-xl border border-line bg-surface lg:hidden">
          <h2 className="px-3 pt-3 text-sm font-semibold">All accounts</h2>
          <AccountsView s={s} onPick={pick} />
        </section>
      )}
      <main id="main" className={`grid flex-1 ${tab === 'money' ? 'max-lg:hidden' : ''}  gap-3 p-3 max-lg:pb-[calc(5rem+env(safe-area-inset-bottom))] lg:grid-cols-[240px_minmax(0,1fr)] lg:p-4 xl:grid-cols-[230px_minmax(0,1fr)_340px] 2xl:grid-cols-[260px_minmax(0,1fr)_400px]`}>
        <aside className={`flex min-h-0 flex-col gap-3 lg:h-[calc(100dvh-104px)] ${hideUnless('watch')}`}>
          <div className="flex min-h-[320px] flex-1 flex-col"><Watchlist s={v} selected={selected} onSelect={(sym) => { select(sym); if (window.innerWidth < 1024) setTab('chart'); }} toast={toast} /></div>
          {mode === 'crypto' ? <FearGreedPanel s={v} /> : mode === 'gold' ? <GoldNote open={s.goldSpotOpen !== false} /> : <EarningsPanel s={v} />}
        </aside>
        <div className={`flex min-w-0 flex-col gap-3 lg:h-[calc(100dvh-104px)] ${hideUnless('chart')}`}>
          <div className="flex min-h-[360px] flex-1 sm:min-h-[420px] lg:min-h-0"><ChartPanel symbol={selected} metrics={v.metrics[selected]} openTrade={openTrade} refreshKey={chartKey} onExpand={() => setView({ symbol: selected, banner: null })} /></div>
          <BottomTabs s={v} all={s} onPick={pick} selected={selected} refreshKey={chartKey} onSelect={select} toast={toast} />
        </div>
        <aside className={`grid min-h-0 gap-3 lg:col-span-2 lg:grid-cols-2 xl:col-span-1 xl:h-[calc(100dvh-104px)] xl:grid-cols-1 xl:grid-rows-[3fr_2fr] ${tab === 'signals' || tab === 'news' ? '' : 'max-lg:hidden'}`}>
          <div className={`flex min-h-[60dvh] flex-col lg:h-[520px] lg:min-h-0 xl:h-auto ${hideUnless('signals')}`}><SignalsPanel s={v} onSelect={select} toast={toast} /></div>
          <div className={`flex min-h-[60dvh] flex-col lg:h-[520px] lg:min-h-0 xl:h-auto ${hideUnless('news')}`}><NewsPanel s={v} selected={selected} /></div>
        </aside>
      </main>
      <MobileNav tab={tab} onTab={setTab} liveSignals={v.signals.filter((x) => x.status === 'new').length} />
      {view && <TradeView s={v} symbol={view.symbol} banner={view.banner} refreshKey={chartKey} onClose={() => setView(null)} toast={toast} />}
      {settingsOpen && <SettingsDrawer s={s} onClose={() => setSettingsOpen(false)} toast={toast} />}
      <div aria-live="polite" className="pointer-events-none fixed right-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] left-4 z-[60] items-end lg:bottom-4 lg:left-auto flex flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} className={`pointer-events-auto max-w-sm rounded-lg border px-4 py-2.5 text-sm shadow-lg ${t.bad ? 'border-down/50 bg-[#2a1214] text-down-ink' : 'border-line bg-surface-3 text-ink'}`}>{t.msg}</div>
        ))}
      </div>
    </div>
  );
}
