import { TrendingUp, TrendingDown, Minus } from 'lucide-react';
import type { DeskState, Trade, Account, Mode } from '../lib/types';
import { usd, pct, num, tradePnl, GOLD } from '../lib/desk';

const MARKETS: { mode: Mode; label: string; dot: string }[] = [
  { mode: 'stocks', label: 'US Stocks', dot: 'bg-accent' },
  { mode: 'crypto', label: 'Crypto', dot: 'bg-amber' },
  { mode: 'gold', label: 'Gold', dot: 'bg-[#d4af37]' },
];

const acctFor = (s: DeskState, m: Mode): Account | null | undefined => (m === 'gold' ? s.goldAccount : m === 'crypto' ? s.cryptoAccount : s.account);
const inMode = (sym: string, m: Mode) => (m === 'gold' ? sym === GOLD : m === 'crypto' ? sym.endsWith('-USD') && sym !== GOLD : !sym.endsWith('-USD'));
/** What a stop-out costs (fees included), as a negative number. */
const lossAtStop = (t: Trade) => tradePnl(t, t.stop);
const tone = (x: number) => (x > 0.005 ? 'text-up-ink' : x < -0.005 ? 'text-down-ink' : 'text-ink-2');

function Bar({ value, scale }: { value: number; scale: number }) {
  // Diverging bar: losses grow left of the centre line, profits grow right.
  const w = Math.min(50, (Math.abs(value) / scale) * 50);
  return (
    <div className="relative h-2 w-full rounded-full bg-surface-3" aria-hidden>
      <span className="absolute top-0 left-1/2 h-2 w-px bg-line" />
      <span className={`absolute top-0 h-2 rounded-full ${value >= 0 ? 'left-1/2 bg-up' : 'right-1/2 bg-down'}`} style={{ width: `${w}%` }} />
    </div>
  );
}

/** One view: every account, its profit or loss today and since the start, and each open trade live. */
export function AccountsView({ s, onPick }: { s: DeskState; onPick: (m: Mode, symbol?: string) => void }) {
  const rows = MARKETS.map((m) => {
    const a = acctFor(s, m.mode);
    const open = s.trades.filter((t) => t.status === 'open' && inMode(t.symbol, m.mode));
    const total = a ? a.equity - (a.start || 0) : 0;
    const risk = open.reduce((x, t) => x + lossAtStop(t), 0);
    return { ...m, a, open, total, risk };
  });
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((x, r) => x + f(r), 0);
  const tot = { equity: sum((r) => r.a?.equity ?? 0), start: sum((r) => r.a?.start ?? 0), day: sum((r) => r.a?.dayPnl ?? 0), total: sum((r) => r.total), live: sum((r) => r.a?.unrealized ?? 0), risk: sum((r) => r.risk) };
  const scale = Math.max(10, ...rows.map((r) => Math.abs(r.total)), Math.abs(tot.total));

  return (
    <div className="flex flex-col gap-2 p-3">
      {/* Total first: the one number that matters */}
      <div className="rounded-lg border border-line bg-surface-2 p-3">
        <div className="flex items-baseline justify-between gap-3">
          <div>
            <div className="text-xs text-muted">All 3 accounts · paper money</div>
            <div className="tabular font-mono text-xl font-semibold">{usd(tot.equity)}</div>
          </div>
          <div className="text-right">
            <div className="text-xs text-muted">Total since start</div>
            <div className={`tabular font-mono text-lg font-semibold ${tone(tot.total)}`}>{usd(tot.total)} <span className="text-sm">({pct((tot.total / (tot.start || 1)) * 100)})</span></div>
          </div>
        </div>
        <div className="mt-2"><Bar value={tot.total} scale={scale} /></div>
        <div className="tabular mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-ink-2">
          <span>Today <b className={tone(tot.day)}>{usd(tot.day)}</b></span>
          <span>Open trades now <b className={tone(tot.live)}>{usd(tot.live)}</b></span>
          {tot.risk < 0 && <span>If every stop hits <b className="text-down-ink">{usd(tot.risk)}</b></span>}
        </div>
      </div>

      <div className="grid gap-2 md:grid-cols-3">
      {rows.map((r) => (
        <div key={r.mode} className="rounded-lg border border-line bg-surface p-3">
          <button onClick={() => onPick(r.mode)} className="flex w-full items-center gap-3 text-left" aria-label={`Open ${r.label}`}>
            <span className={`size-2.5 shrink-0 rounded-full ${r.dot}`} aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">{r.label}</span>
              <span className="tabular block font-mono text-xs text-muted"><span className="whitespace-nowrap">{usd(r.a?.equity)}</span> · <span className="whitespace-nowrap">today <span className={tone(r.a?.dayPnl ?? 0)}>{usd(r.a?.dayPnl)}</span></span></span>
            </span>
            <span className="text-right">
              <span className={`tabular flex items-center justify-end gap-1 font-mono text-sm font-semibold ${tone(r.total)}`}>
                {r.total > 0.005 ? <TrendingUp className="size-4" aria-hidden /> : r.total < -0.005 ? <TrendingDown className="size-4" aria-hidden /> : <Minus className="size-4" aria-hidden />}
                {usd(r.total)}
              </span>
              <span className={`tabular block font-mono text-xs ${tone(r.total)}`}>{pct((r.total / (r.a?.start || 1)) * 100)}</span>
            </span>
          </button>
          <div className="mt-2"><Bar value={r.total} scale={scale} /></div>
          {r.open.length > 0 ? (
            <ul className="mt-2 flex flex-col gap-1.5">
              {r.open.map((t) => {
                const px = s.metrics[t.symbol]?.price ?? t.entry;
                const now = tradePnl(t, px);
                const range = Math.abs(t.target - t.stop) || 1;
                const prog = Math.min(100, Math.max(0, (((t.side === 'short' ? -1 : 1) * (px - t.stop)) / range) * 100));
                return (
                  <li key={t.id}>
                    <button onClick={() => onPick(r.mode, t.symbol)} className="w-full rounded-md bg-surface-2 px-2.5 py-2 text-left">
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <span className="font-semibold">{t.symbol.replace(/-USD$/, '').replace('XAU', 'Gold')} <span className={`ml-1 rounded px-1 text-[10px] font-semibold ${t.side === 'short' ? 'bg-down/20 text-down-ink' : 'bg-up/20 text-up-ink'}`}>{t.side === 'short' ? 'SHORT' : 'LONG'}</span></span>
                        <span className={`tabular font-mono font-semibold ${tone(now)}`}>{usd(now)}</span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-2 text-[11px] text-muted">
                        <span className="tabular font-mono">stop {num(t.stop)}</span>
                        <div className="relative h-1.5 flex-1 rounded-full bg-gradient-to-r from-down/40 via-surface-3 to-up/40" aria-label={`${Math.round(prog)}% of the way from stop to target`}>
                          <span className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bg bg-ink" style={{ left: `${prog}%` }} />
                        </div>
                        <span className="tabular font-mono">target {num(t.target)}</span>
                      </div>
                      <div className="tabular mt-1 font-mono text-[11px] text-muted">now {num(px)} · max loss <span className="text-down-ink">{usd(lossAtStop(t))}</span> · win at target <span className="text-up-ink">{usd(tradePnl(t, t.target))}</span></div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-muted">No open trades.</p>
          )}
        </div>
      ))}
      </div>
    </div>
  );
}
