import { useState } from 'react';
import { TrendingUp, TrendingDown, Eye, Check, AlertTriangle, ChevronDown, Zap } from 'lucide-react';
import type { DeskState, Signal } from '../lib/types';
import { ago, fmtUae, usd, post, useNow } from '../lib/desk';

type Filter = 'all' | 'strong' | 'medium' | 'weak';

export function SignalsPanel({ s, onSelect, toast }: { s: DeskState; onSelect: (sym: string) => void; toast: (m: string, bad?: boolean) => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const now = useNow(5000);
  const list = s.signals.filter((x) => (filter === 'all' ? x.strength !== 'weak' : x.strength === filter)).slice(0, 60);
  const counts = { strong: 0, medium: 0, weak: 0 };
  for (const x of s.signals) if (now - x.ts < 86400000) counts[x.strength]++;

  return (
    <section aria-labelledby="sig-h" className="flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-surface">
      <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
        <h2 id="sig-h" className="flex items-center gap-2 text-sm font-semibold"><Zap className="size-4 text-amber-ink" /> Signals</h2>
        <div role="tablist" aria-label="Filter signals" className="flex rounded-lg bg-bg p-0.5 text-xs">
          {(['all', 'strong', 'medium', 'weak'] as Filter[]).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}
              className={`rounded-md px-2 py-1 capitalize ${filter === f ? 'bg-surface-3 text-ink' : 'text-muted hover:text-ink'}`}>
              {f}{f !== 'all' ? ` ${counts[f]}` : ''}
            </button>
          ))}
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-3">
        {list.length === 0 && (
          <div className="rounded-lg border border-dashed border-line p-5 text-center text-sm text-muted">
            <p className="font-medium text-ink-2">No {filter === 'all' ? '' : filter} signals yet</p>
            <p className="mt-1">{s.mode === 'gold' ? 'Gold signals run 24/7 on live XAU/USD (PAXG): a 4-hour breakout or a VWAP bounce on a new 5-minute candle, quick long/short trades on 15-minute candles, and alerts on fast moves or gold news. VWAP resets at 4:00 am UAE.' : s.mode === 'crypto' ? 'Crypto signals run 24/7: a 4-hour breakout or a VWAP bounce on a new 5-minute candle, plus alerts when a coin moves fast on news. VWAP resets at 4:00 am UAE.' : "Signals appear during US market hours (6:30 pm – 1:00 am UAE) once the first 15 minutes have set the opening range. The engine checks every new 5-minute candle."}</p>
          </div>
        )}
        {list.map((sig) => <SignalCard key={sig.id} sig={sig} now={now} onSelect={onSelect} toast={toast} />)}
      </div>
    </section>
  );
}

const STRENGTH = {
  strong: { label: 'Strong', cls: 'bg-up text-[#04221f]' },
  medium: { label: 'Medium', cls: 'bg-amber text-[#2a1a00]' },
  weak: { label: 'Weak', cls: 'bg-surface-3 text-ink-2' },
};

function SignalCard({ sig, now, onSelect, toast }: { sig: Signal; now: number; onSelect: (s: string) => void; toast: (m: string, bad?: boolean) => void }) {
  const [open, setOpen] = useState(now - sig.ts < 20 * 60000);
  const [busy, setBusy] = useState(false);
  const Icon = sig.action === 'BUY' ? TrendingUp : sig.action === 'SELL' || sig.action === 'SHORT' ? TrendingDown : Eye;
  const actionCls = sig.action === 'BUY' ? 'text-up-ink' : sig.action === 'SELL' || sig.action === 'SHORT' ? 'text-down-ink' : 'text-amber-ink';
  const expired = sig.status === 'expired' || (sig.status === 'new' && now > sig.expiresAt);
  const st = sig.strength === 'weak' && sig.action === 'BUY' ? STRENGTH.weak : STRENGTH[sig.strength];
  const fresh = now - sig.ts < 60000;

  async function act(kind: 'approve' | 'skip' | 'close') {
    setBusy(true);
    try {
      const url = kind === 'close' ? `/api/trades/${sig.tradeId}/close` : `/api/signals/${sig.id}/${kind}`;
      const r = await post<{ message: string }>(url);
      toast(r.message);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  }

  return (
    <article className={`rounded-lg border bg-surface-2 ${fresh ? 'flash-in' : ''} ${sig.status === 'new' && !expired ? 'border-line' : 'border-line/60 opacity-75'}`}>
      <button onClick={() => { setOpen((o) => !o); onSelect(sig.symbol); }} aria-expanded={open} className="flex w-full items-start gap-3 p-3 text-left">
        <Icon className={`mt-0.5 size-5 shrink-0 ${actionCls}`} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={`rounded px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wide ${st.cls}`}>{st.label}</span>
            <span className={`text-sm font-semibold ${actionCls}`}>{sig.action}</span>
            <span className="font-mono text-sm font-semibold">{sig.symbol}</span>
            <span className="tabular font-mono text-sm text-ink-2">${sig.price.toFixed(2)}</span>
          </div>
          <p className="mt-0.5 text-xs text-muted">{sig.kind === 'scalp' ? '⚡ Quick · ' : ''}{sig.setup} · {fmtUae(sig.ts)} UAE · {ago(sig.ts, now)} · score {sig.score}</p>
        </div>
        <StatusPill sig={sig} expired={expired} />
        <ChevronDown className={`mt-0.5 size-4 shrink-0 text-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-3 pt-2.5 pb-3 text-sm">
          <div>
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Why</h3>
            <ul className="space-y-1">
              {sig.reasons.map((r, i) => (
                <li key={i} className="flex gap-2 text-[13px] leading-snug">
                  {r.good ? <Check className="mt-0.5 size-3.5 shrink-0 text-up-ink" aria-label="supports" /> : <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-ink" aria-label="against" />}
                  <span className="text-ink-2">{r.text}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Why it matters</h3>
            <p className="text-[13px] leading-snug text-ink-2">{sig.matters}</p>
          </div>
          {sig.plan && (
            <div className="rounded-md bg-bg p-2.5">
              <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted uppercase">Paper plan</h3>
              <dl className="tabular grid grid-cols-3 gap-2 font-mono text-xs">
                <Cell k="Buy" v={`${sig.plan.qty} sh`} />
                <Cell k="Stop" v={`$${sig.plan.stop}`} tone="down" />
                <Cell k="Target" v={`$${sig.plan.target}`} tone="up" />
                <Cell k="Position" v={usd(sig.plan.positionUsd, 0)} />
                <Cell k="Risk" v={usd(sig.plan.riskUsd, 0)} tone="down" />
                <Cell k="Reward" v={usd(sig.plan.rewardUsd, 0)} tone="up" />
              </dl>
              {sig.plan.note && <p className="mt-1.5 text-xs text-muted">{sig.plan.note}</p>}
            </div>
          )}
          {sig.status === 'new' && !expired && (
            <div className="flex gap-2">
              {(sig.action === 'BUY' || sig.action === 'SHORT') && sig.plan && sig.plan.qty > 0 && sig.strength !== 'weak' && (
                <button disabled={busy} onClick={() => act('approve')} className={`min-h-10 flex-1 rounded-lg px-3 text-sm font-semibold hover:brightness-110 disabled:opacity-50 ${sig.action === 'SHORT' ? 'bg-down text-white' : 'bg-up text-[#04221f]'}`}>
                  {busy ? 'Placing…' : `${sig.action === 'SHORT' ? 'Paper short' : sig.kind === 'scalp' ? 'Paper long' : 'Paper buy'} ${sig.plan.qty} ${sig.symbol.replace(/-USD$/, '')}`}
                </button>
              )}
              {sig.action === 'SELL' && sig.tradeId && (
                <button disabled={busy} onClick={() => act('close')} className="min-h-10 flex-1 rounded-lg bg-down px-3 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50">
                  {busy ? 'Closing…' : `Close ${sig.symbol} now`}
                </button>
              )}
              <button disabled={busy} onClick={() => act('skip')} className="min-h-10 rounded-lg border border-line px-4 text-sm text-ink-2 hover:bg-surface-3">Skip</button>
            </div>
          )}
          <p className="text-[11px] text-muted">Rule-based educational signal, not financial advice.</p>
        </div>
      )}
    </article>
  );
}

function StatusPill({ sig, expired }: { sig: Signal; expired: boolean }) {
  if (sig.status === 'taken') return <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[11px] font-medium text-accent-ink">Taken</span>;
  if (sig.status === 'skipped') return <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-muted">Skipped</span>;
  if (expired) return <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-muted">Expired</span>;
  return null;
}

function Cell({ k, v, tone }: { k: string; v: string; tone?: 'up' | 'down' }) {
  return (
    <div>
      <dt className="text-[10px] text-muted uppercase">{k}</dt>
      <dd className={tone === 'up' ? 'text-up-ink' : tone === 'down' ? 'text-down-ink' : 'text-ink'}>{v}</dd>
    </div>
  );
}
