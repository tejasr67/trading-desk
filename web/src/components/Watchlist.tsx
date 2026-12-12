import { useState } from 'react';
import { Plus, X, CalendarClock } from 'lucide-react';
import type { DeskState } from '../lib/types';
import { num, pct, post } from '../lib/desk';

export function Watchlist({ s, selected, onSelect, toast }: { s: DeskState; selected: string; onSelect: (sym: string) => void; toast: (m: string, bad?: boolean) => void }) {
  const [adding, setAdding] = useState('');
  const [busy, setBusy] = useState(false);
  const held = new Set(s.trades.filter((t) => t.status === 'open').map((t) => t.symbol));
  const lastSig = (sym: string) => s.signals.find((x) => x.symbol === sym && x.strength !== 'weak' && Date.now() - x.ts < 3 * 3600000);
  const earnSoon = new Set(s.earnings.rows.filter((e) => Date.parse(e.date) - Date.now() < 3 * 86400000).map((e) => e.symbol));
  const crypto = s.mode !== 'stocks';
  const gold = s.mode === 'gold';
  const list = crypto ? s.settings.watchlist : ['SPY', ...s.settings.watchlist.filter((x) => x !== 'SPY')];
  const label = (sym: string) => (sym === 'XAU-USD' ? 'XAU/USD' : crypto ? sym.replace(/-USD$/, '') : sym);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!adding.trim()) return;
    setBusy(true);
    try { const r = await post<{ info: { name: string } }>('/api/watchlist/add', { symbol: adding, market: crypto ? 'crypto' : 'stocks' }); toast(`Added ${adding.toUpperCase()} · ${r.info.name}`); setAdding(''); }
    catch (err) { toast((err as Error).message, true); }
    finally { setBusy(false); }
  }

  return (
    <section aria-labelledby="wl-h" className="flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-surface">
      <div className="flex items-center justify-between px-4 pt-3 pb-2">
        <h2 id="wl-h" className="text-sm font-semibold">{gold ? 'Gold' : crypto ? 'Coins' : 'Watchlist'}</h2>
        <span className="text-xs text-muted">{gold ? 'spot via PAXG' : `${s.settings.watchlist.length} ${crypto ? 'coins · vs USD' : 'stocks'}`}</span>
      </div>
      <ul className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {list.map((sym) => {
          const m = s.metrics[sym];
          const up = (m?.changePct ?? 0) >= 0;
          const sig = lastSig(sym);
          const isSpy = !crypto && sym === 'SPY' && !s.settings.watchlist.includes('SPY');
          return (
            <li key={sym} className="group relative">
              <button onClick={() => onSelect(sym)} aria-current={selected === sym}
                className={`grid w-full grid-cols-[1fr_auto] items-center gap-x-2 rounded-lg px-2.5 py-2 text-left transition-colors ${selected === sym ? 'bg-surface-3' : 'hover:bg-surface-2'}`}>
                <span className="flex items-center gap-1.5">
                  <span className="font-mono text-sm font-semibold">{label(sym)}</span>
                  {held.has(sym) && <span className="rounded bg-accent/20 px-1 text-[10px] font-semibold text-accent-ink">HELD</span>}
                  {earnSoon.has(sym) && <CalendarClock className="size-3.5 text-amber-ink" aria-label="Earnings soon" />}
                  {sig && <span className={`rounded px-1 text-[10px] font-semibold ${sig.action === 'BUY' ? 'bg-up/20 text-up-ink' : sig.action === 'SELL' || sig.action === 'SHORT' ? 'bg-down/20 text-down-ink' : 'bg-amber/20 text-amber-ink'}`}>{sig.action}</span>}
                </span>
                <span className="tabular text-right font-mono text-sm">{num(m?.price)}</span>
                <span className="text-xs text-muted">
                  {isSpy ? 'Market' : m ? (m.price >= m.vwap ? 'Above VWAP' : 'Below VWAP') : '…'}
                  {m?.rvol != null && m.rvol >= 1.5 ? ` · ${m.rvol.toFixed(1)}x vol` : ''}{crypto && m ? ' · 24h' : ''}
                </span>
                <span className={`tabular text-right font-mono text-xs ${up ? 'text-up-ink' : 'text-down-ink'}`}>{pct(m?.changePct)}</span>
              </button>
              {!isSpy && !gold && (
                <button onClick={() => post('/api/watchlist/remove', { symbol: sym }).then(() => toast(`Removed ${label(sym)}`))} aria-label={`Remove ${label(sym)}`}
                  className="absolute top-1.5 right-1 hidden rounded p-1 text-muted group-hover:block hover:bg-surface hover:text-ink focus-visible:block">
                  <X className="size-3.5" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {!gold && <form onSubmit={add} className="flex gap-2 border-t border-line p-3">
        <label htmlFor="add-sym" className="sr-only">{crypto ? 'Add coin' : 'Add ticker'}</label>
        <input id="add-sym" value={adding} onChange={(e) => setAdding(e.target.value.toUpperCase())} placeholder={crypto ? 'Add coin (e.g. LINK)' : 'Add ticker'} maxLength={10}
          className="min-h-10 min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 font-mono text-sm uppercase placeholder:normal-case placeholder:text-muted" />
        <button disabled={busy || !adding} className="inline-flex min-h-10 items-center gap-1 rounded-lg bg-accent px-3 text-sm font-medium text-white disabled:opacity-40" aria-label="Add to watchlist">
          <Plus className="size-4" />
        </button>
      </form>}
    </section>
  );
}
