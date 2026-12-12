import { Settings as Cog, Wifi, WifiOff, Send, ShieldCheck, ShieldAlert, Pause } from 'lucide-react';
import type { DeskState, Mode } from '../lib/types';
import { countdown, fmtNy, fmtUae, usd, pct, useNow } from '../lib/desk';

const STATE_LABEL = { open: 'Market open', pre: 'Pre-market', after: 'After hours', closed: 'Market closed' } as const;

export function Header({ s, live, mode, onMode, onSettings }: { s: DeskState; live: boolean; mode: Mode; onMode: (m: Mode) => void; onSettings: () => void }) {
  const now = useNow(1000);
  const crypto = mode !== 'stocks';
  const gold = mode === 'gold';
  const st = s.status;
  const utcMidnight = (() => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); })();
  const a = s.account;
  const dayPct = a ? (a.dayPnl / (a.start || 1)) * 100 : 0;
  const clock = st.state === 'open' && st.closeAt
    ? `closes in ${countdown(st.closeAt - now)}`
    : st.nextOpen ? `opens in ${countdown(st.nextOpen - now)} · ${fmtUae(st.nextOpen)} UAE` : '';

  return (
    <header className="flex flex-wrap items-center gap-x-6 gap-y-2.5 border-b border-line bg-surface px-3 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2.5 sm:px-4 sm:py-3 lg:px-5">
      <div className="flex items-center gap-2.5 max-sm:w-full">
        <svg viewBox="0 0 32 32" className="size-7" aria-hidden><rect width="32" height="32" rx="7" fill="#182030" /><path d="M7 21l6-6 4 4 8-9" stroke="#26A69A" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <div className="leading-tight">
          <h1 className="text-[15px] font-semibold">Trading Desk</h1>
          <p className="text-xs text-muted">{gold ? 'Gold XAU/USD' : crypto ? 'Crypto' : 'US stocks'} · paper</p>
        </div>
        <button onClick={onSettings} aria-label="Settings" className="ml-auto inline-flex size-11 items-center justify-center rounded-lg border border-line bg-surface-2 sm:hidden">
          <Cog className="size-5" />
        </button>
      </div>

      <div role="tablist" aria-label="Market" className="flex rounded-lg border border-line bg-bg p-0.5 text-sm max-sm:order-last max-sm:w-full">
        {([['stocks', 'US Stocks'], ['crypto', 'Crypto'], ['gold', 'Gold']] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={mode === k} onClick={() => onMode(k)}
            className={`min-h-11 rounded-md px-3 font-medium transition-colors max-sm:flex-1 sm:min-h-9 ${mode === k ? (k === 'gold' ? 'bg-[#d4af37]/25 text-[#f0d878]' : k === 'crypto' ? 'bg-amber/20 text-amber-ink' : 'bg-accent/25 text-ink') : 'text-muted hover:text-ink'}`}>
            {label}
          </button>
        ))}
      </div>

      {gold ? (
        <div className="flex items-center gap-3">
          <span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${s.goldSpotOpen !== false ? 'border-up/40 bg-up/10 text-up-ink' : 'border-amber/40 bg-amber/10 text-amber-ink'}`}>
            <span className={`size-2 rounded-full ${s.goldSpotOpen !== false ? 'pulse-dot bg-up' : 'bg-amber'}`} aria-hidden /> {s.goldSpotOpen !== false ? 'Gold market open' : 'Gold closed · PAXG thin'}
          </span>
          <div className="tabular font-mono text-xs text-ink-2">
            <div>{fmtUae(now)} UAE</div>
            <div className="text-muted">new gold day in {countdown(utcMidnight - now)} (4:00 UAE)</div>
          </div>
        </div>
      ) : crypto ? (
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-2 rounded-full border border-up/40 bg-up/10 px-3 py-1 text-xs font-medium text-up-ink">
            <span className="pulse-dot size-2 rounded-full bg-up" aria-hidden /> Open 24/7
          </span>
          <div className="tabular font-mono text-xs text-ink-2">
            <div>{fmtUae(now)} UAE</div>
            <div className="text-muted">new crypto day in {countdown(utcMidnight - now)} (4:00 UAE)</div>
          </div>
        </div>
      ) : (
      <div className="flex items-center gap-3">
        <span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${st.state === 'open' ? 'border-up/40 bg-up/10 text-up-ink' : st.state === 'pre' ? 'border-amber/40 bg-amber/10 text-amber-ink' : 'border-line bg-surface-2 text-ink-2'}`}>
          <span className={`size-2 rounded-full ${st.state === 'open' ? 'pulse-dot bg-up' : st.state === 'pre' ? 'bg-amber' : 'bg-muted'}`} aria-hidden />
          {STATE_LABEL[st.state]}{st.earlyClose ? ' · early close' : ''}
        </span>
        <div className="tabular font-mono text-xs text-ink-2">
          <div>{fmtUae(now)} UAE · {fmtNy(now)} NY</div>
          <div className="text-muted">{clock}</div>
        </div>
      </div>
      )}

      <div className="ml-auto flex flex-wrap items-center gap-x-6 gap-y-2">
        {a && (
          <div className="flex gap-5">
            <Stat label={gold ? 'Gold equity (paper)' : crypto ? 'Crypto equity (paper)' : `Equity (${a.broker === 'alpaca' ? 'Alpaca paper' : 'local paper'})`} value={usd(a.equity)} />
            <Stat label="Today" value={`${usd(a.dayPnl)} · ${pct(dayPct)}`} tone={a.dayPnl > 0 ? 'up' : a.dayPnl < 0 ? 'down' : undefined} />
          </div>
        )}
        {s.breaker && (
          <span title={s.breaker.reason ?? 'Risk limits OK'} className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium ${s.breaker.blocked ? 'bg-down/15 text-down-ink' : 'bg-surface-2 text-ink-2'}`}>
            {s.settings.paused ? <Pause className="size-3.5" /> : s.breaker.blocked ? <ShieldAlert className="size-3.5" /> : <ShieldCheck className="size-3.5 text-up-ink" />}
            {s.breaker.blocked ? (s.settings.paused ? 'Paused' : 'Buys blocked') : `Risk OK · ${s.breaker.tradesToday}/${s.settings.maxTradesPerDay} trades`}
          </span>
        )}
        <div className="flex items-center gap-3 text-xs text-muted">
          <span className="inline-flex items-center gap-1" title={gold ? 'Real-time gold price from Binance PAXG (1 token = 1 oz gold)' : crypto ? 'Real-time prices from Binance (Coinbase as backup)' : s.source === 'alpaca-iex' ? 'Live IEX prices from Alpaca' : 'Free Yahoo prices, may lag a little'}>
            {live ? <Wifi className="size-3.5 text-up-ink" /> : <WifiOff className="size-3.5 text-down-ink" />}
            {gold ? 'PAXG live' : crypto ? 'Binance live' : s.source === 'alpaca-iex' ? 'Live (IEX)' : 'Yahoo'}
          </span>
          <span className="inline-flex items-center gap-1" title={s.telegram.paired ? 'Telegram alerts on' : 'Telegram not connected'}>
            <Send className={`size-3.5 ${s.telegram.paired && s.telegram.connected ? 'text-accent-ink' : ''}`} />
            {s.telegram.paired && s.telegram.connected ? 'Alerts on' : 'No alerts'}
          </span>
        </div>
        <button onClick={onSettings} aria-label="Settings" className="max-sm:hidden inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg border border-line bg-surface-2 px-3 text-sm font-medium hover:bg-surface-3 sm:min-h-10">
          <Cog className="size-4" /> <span className="max-sm:hidden">Settings</span>
        </button>
      </div>
    </header>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'down' }) {
  return (
    <div className="leading-tight">
      <div className="text-[11px] text-muted">{label}</div>
      <div className={`tabular font-mono text-sm font-medium ${tone === 'up' ? 'text-up-ink' : tone === 'down' ? 'text-down-ink' : ''}`}>{value}</div>
    </div>
  );
}
