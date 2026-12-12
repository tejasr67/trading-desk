import { useState } from 'react';
import { Newspaper, ExternalLink, CalendarClock, ArrowUpRight, ArrowDownRight, Minus, Gauge } from 'lucide-react';
import type { DeskState } from '../lib/types';
import { ago, useNow, compact } from '../lib/desk';

export function NewsPanel({ s, selected }: { s: DeskState; selected: string }) {
  const [scope, setScope] = useState<'all' | 'symbol' | 'held'>('all');
  const now = useNow(30000);
  const held = new Set(s.trades.filter((t) => t.status === 'open').map((t) => t.symbol));
  const list = s.news.filter((n) => scope === 'all' ? true : scope === 'symbol' ? n.symbols.includes(selected) : n.symbols.some((x) => held.has(x))).slice(0, 80);

  return (
    <section aria-labelledby="news-h" className="flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-surface">
      <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
        <h2 id="news-h" className="flex items-center gap-2 text-sm font-semibold"><Newspaper className="size-4 text-accent-ink" /> News</h2>
        <div role="tablist" aria-label="Filter news" className="flex rounded-lg bg-bg p-0.5 text-xs">
          {([['all', 'Watchlist'], ['symbol', selected], ['held', 'My positions']] as const).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={scope === k} onClick={() => setScope(k)}
              className={`rounded-md px-2 py-1 ${scope === k ? 'bg-surface-3 text-ink' : 'text-muted hover:text-ink'}`}>{label}</button>
          ))}
        </div>
      </div>
      <ul className="scroll-thin min-h-0 flex-1 divide-y divide-line overflow-y-auto px-4">
        {list.length === 0 && <li className="py-6 text-center text-sm text-muted">No news for this filter yet.</li>}
        {list.map((n) => (
          <li key={n.id} className="py-2.5">
            <a href={n.url} target="_blank" rel="noreferrer" className="group block">
              <div className="flex items-center gap-2 text-[11px] text-muted">
                <Tone tone={n.tone} />
                <span className="font-mono font-semibold text-ink-2">{n.symbols.slice(0, 4).map((x) => x.replace(/-USD$/, '')).join(' ')}</span>
                <span>· {n.source} · {ago(n.ts, now)}</span>
                {n.symbols.some((x) => held.has(x)) && <span className="rounded bg-accent/20 px-1 font-semibold text-accent-ink">HELD</span>}
              </div>
              <p className="mt-0.5 text-[13px] leading-snug text-ink group-hover:underline">
                {n.headline} <ExternalLink className="inline size-3 text-muted" aria-label="opens in new tab" />
              </p>
            </a>
          </li>
        ))}
      </ul>
      <p className="border-t border-line px-4 py-2 text-[11px] text-muted">Tone is keyword-based (beats, upgrade, lawsuit, downgrade…). Always read the story.</p>
    </section>
  );
}

function Tone({ tone }: { tone: 'positive' | 'negative' | 'neutral' }) {
  if (tone === 'positive') return <span className="inline-flex items-center gap-0.5 text-up-ink"><ArrowUpRight className="size-3.5" />Positive</span>;
  if (tone === 'negative') return <span className="inline-flex items-center gap-0.5 text-down-ink"><ArrowDownRight className="size-3.5" />Negative</span>;
  return <span className="inline-flex items-center gap-0.5"><Minus className="size-3.5" />Neutral</span>;
}

export function EarningsPanel({ s }: { s: DeskState }) {
  const wl = new Set(s.settings.watchlist);
  const rows = [...s.earnings.rows].sort((a, b) => a.date.localeCompare(b.date));
  return (
    <section aria-labelledby="earn-h" className="rounded-xl border border-line bg-surface px-4 py-3">
      <h2 id="earn-h" className="mb-2 flex items-center gap-2 text-sm font-semibold"><CalendarClock className="size-4 text-amber-ink" /> Earnings (2 weeks)</h2>
      {rows.length === 0 ? <p className="text-xs text-muted">{s.earnings.note ?? 'None found on the free FMP plan.'}</p> : (
        <ul className="space-y-1.5 text-xs">
          {rows.map((e) => (
            <li key={e.symbol + e.date} className="grid grid-cols-[52px_1fr_auto] items-baseline gap-2">
              <span className={`font-mono font-semibold ${wl.has(e.symbol) ? 'text-amber-ink' : ''}`} title={wl.has(e.symbol) ? 'On your watchlist' : undefined}>{e.symbol}</span>
              <span className="tabular font-mono whitespace-nowrap text-ink-2">{new Date(`${e.date}T12:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })}</span>
              <span className="tabular font-mono text-muted">EPS {e.epsEstimated != null ? e.epsEstimated.toFixed(2) : '–'}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Crypto mood gauge (alternative.me Fear & Greed, updates daily). */
export function FearGreedPanel({ s }: { s: DeskState }) {
  const fg = s.fearGreed;
  const v = fg?.value ?? null;
  const tone = v == null ? 'text-muted' : v <= 25 ? 'text-down-ink' : v >= 75 ? 'text-up-ink' : 'text-amber-ink';
  const meaning = v == null ? 'Loading…'
    : v <= 25 ? 'Panic. Prices swing hard both ways; bounces are sharp but often fail. Small size only.'
    : v <= 45 ? 'Cautious mood. Buyers are hesitant; wait for clean setups.'
    : v <= 55 ? 'Neutral mood.'
    : v <= 75 ? 'Optimistic. Trends work better, but do not chase.'
    : 'Euphoria. Late buyers get trapped; pullbacks come fast.';
  return (
    <section aria-labelledby="fg-h" className="rounded-xl border border-line bg-surface px-4 py-3">
      <h2 id="fg-h" className="mb-2 flex items-center gap-2 text-sm font-semibold"><Gauge className="size-4 text-amber-ink" /> Crypto Fear &amp; Greed</h2>
      <div className="flex items-baseline gap-2">
        <span className={`tabular font-mono text-2xl font-semibold ${tone}`}>{v ?? '–'}</span>
        <span className={`text-sm font-medium ${tone}`}>{fg?.label ?? ''}</span>
        {fg?.prev != null && <span className="ml-auto text-xs text-muted">yesterday {fg.prev}</span>}
      </div>
      <div className="relative mt-2 h-2 rounded-full" style={{ background: 'linear-gradient(90deg,#ef5350,#f59e0b 50%,#26a69a)' }}
        role="meter" aria-label="Fear and Greed index" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v ?? undefined}>
        {v != null && <span className="absolute -top-1 h-4 w-1 rounded bg-ink" style={{ left: `calc(${v}% - 2px)` }} aria-hidden />}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-muted"><span>Extreme fear</span><span>Extreme greed</span></div>
      <p className="mt-2 text-xs leading-snug text-ink-2">{meaning}</p>
    </section>
  );
}
