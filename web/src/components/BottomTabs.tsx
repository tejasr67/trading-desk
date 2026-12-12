import { useMemo, useState } from 'react';
import { Briefcase, BookOpen, Activity, LineChart, MessageSquare, Wallet } from 'lucide-react';
import { AccountsView } from './AccountsView';
import { AnalysisTab, ChatTab } from './AnalysisTab';
import type { DeskState, Trade, Mode } from '../lib/types';
import { fmtUae, fmtUaeFull, usd, num, post, useNow, ago, tradePnl, tradeR, qtyFmt } from '../lib/desk';

type Tab = 'accounts' | 'positions' | 'analysis' | 'chat' | 'journal' | 'activity';

export function BottomTabs({ s, all, onPick, selected, refreshKey, onSelect, toast }: { s: DeskState; all: DeskState; onPick: (m: Mode, sym?: string) => void; selected: string; refreshKey: number; onSelect: (sym: string) => void; toast: (m: string, bad?: boolean) => void }) {
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem('desk.btab') as Tab) || 'accounts');
  const open = s.trades.filter((t) => t.status === 'open');
  const tabs: { id: Tab; label: string; icon: typeof Briefcase; count?: number }[] = [
    { id: 'accounts', label: 'All accounts', icon: Wallet },
    { id: 'positions', label: 'Positions', icon: Briefcase, count: open.length },
    { id: 'analysis', label: `Analysis · ${selected}`, icon: LineChart },
    { id: 'chat', label: 'Chat', icon: MessageSquare },
    { id: 'journal', label: 'Journal & stats', icon: BookOpen },
    { id: 'activity', label: 'Activity log', icon: Activity },
  ];
  return (
    <section className="flex h-[clamp(210px,32vh,320px)] shrink-0 min-h-0 flex-col rounded-xl border border-line bg-surface">
      <div role="tablist" aria-label="Account panels" className="scroll-thin flex gap-1 overflow-x-auto border-b border-line px-2 pt-2">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => { setTab(t.id); localStorage.setItem('desk.btab', t.id); }}
            className={`-mb-px inline-flex min-h-10 shrink-0 items-center gap-2 border-b-2 px-3 text-sm ${tab === t.id ? 'border-accent text-ink' : 'border-transparent text-muted hover:text-ink'}`}>
            <t.icon className="size-4" /> {t.label}{t.count ? <span className="rounded bg-surface-3 px-1.5 text-xs">{t.count}</span> : null}
          </button>
        ))}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-auto">
        {tab === 'accounts' && <AccountsView s={all} onPick={onPick} />}
        {tab === 'positions' && <Positions s={s} trades={open} onSelect={onSelect} toast={toast} />}
        {tab === 'analysis' && <AnalysisTab symbol={selected} refreshKey={refreshKey} toast={toast} />}
        {tab === 'chat' && <ChatTab toast={toast} />}
        {tab === 'journal' && <Journal trades={s.trades} onSelect={onSelect} />}
        {tab === 'activity' && <ActivityLog s={s} onSelect={onSelect} />}
      </div>
    </section>
  );
}

function Positions({ s, trades, onSelect, toast }: { s: DeskState; trades: Trade[]; onSelect: (x: string) => void; toast: (m: string, bad?: boolean) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!trades.length) return <Empty text="No open paper positions. When a Strong or Medium BUY appears, press Paper buy on the card or in Telegram." />;
  return (
    <table className="w-full text-sm">
      <thead className="sticky top-0 bg-surface text-left text-xs text-muted">
        <tr>{['Stock', 'Qty', 'Entry', 'Now', 'P&L', 'Stop', 'Target', 'Progress', 'Opened', ''].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr>
      </thead>
      <tbody className="tabular font-mono">
        {trades.map((t) => {
          const p = s.metrics[t.symbol]?.price ?? t.entry;
          const pnl = tradePnl(t, p);
          // position between stop (0%) and target (100%)
          const prog = Math.min(100, Math.max(0, ((p - t.stop) / (t.target - t.stop)) * 100));
          return (
            <tr key={t.id} className="border-t border-line">
              <td className="px-3 py-2"><button onClick={() => onSelect(t.symbol)} className="font-semibold hover:underline">{t.symbol.replace(/-USD$/, '')}</button> {t.side === 'short' && <span className="rounded bg-down/20 px-1 text-[10px] font-semibold text-down-ink">SHORT</span>} {t.kind === 'scalp' && <span className="rounded bg-amber/20 px-1 text-[10px] font-semibold text-amber-ink">QUICK</span>} <span className="text-[10px] text-muted">{t.broker}</span></td>
              <td className="px-3 py-2">{qtyFmt(t.qty)}</td>
              <td className="px-3 py-2">{num(t.entry)}</td>
              <td className="px-3 py-2">{num(p)}</td>
              <td className={`px-3 py-2 ${pnl >= 0 ? 'text-up-ink' : 'text-down-ink'}`}>{usd(pnl)}</td>
              <td className="px-3 py-2 text-down-ink">{num(t.stop)}</td>
              <td className="px-3 py-2 text-up-ink">{num(t.target)}</td>
              <td className="px-3 py-2">
                <div className="h-1.5 w-24 rounded-full bg-surface-3" role="meter" aria-valuenow={Math.round(prog)} aria-valuemin={0} aria-valuemax={100} aria-label="Distance from stop to target">
                  <div className="h-full rounded-full" style={{ width: `${prog}%`, background: prog > 33 ? '#26a69a' : '#ef5350' }} />
                </div>
              </td>
              <td className="px-3 py-2 text-muted">{fmtUae(t.opened_at)}</td>
              <td className="px-3 py-2 text-right">
                <button disabled={busy === t.id} onClick={async () => { setBusy(t.id); try { toast((await post<{ message: string }>(`/api/trades/${t.id}/close`)).message); } catch (e) { toast((e as Error).message, true); } finally { setBusy(null); } }}
                  className="min-h-9 rounded-lg border border-down/50 px-3 font-sans text-xs font-medium text-down-ink hover:bg-down/10 disabled:opacity-50">Close</button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Journal({ trades, onSelect }: { trades: Trade[]; onSelect: (x: string) => void }) {
  const closed = trades.filter((t) => t.status === 'closed');
  const stats = useMemo(() => {
    const wins = closed.filter((t) => (t.pnl ?? 0) >= 0), losses = closed.filter((t) => (t.pnl ?? 0) < 0);
    const sum = (a: Trade[]) => a.reduce((x, t) => x + (t.pnl ?? 0), 0);
    const r = closed.map((t) => tradeR(t, t.exit ?? t.entry));
    return {
      n: closed.length, winRate: closed.length ? (wins.length / closed.length) * 100 : null, total: sum(closed),
      avgWin: wins.length ? sum(wins) / wins.length : null, avgLoss: losses.length ? sum(losses) / losses.length : null,
      avgR: r.length ? r.reduce((a, b) => a + b, 0) / r.length : null,
    };
  }, [closed]);
  return (
    <div>
      <dl className="grid grid-cols-3 gap-px border-b border-line bg-line text-sm sm:grid-cols-6">
        {[
          ['Closed trades', String(stats.n)], ['Win rate', stats.winRate == null ? '–' : `${stats.winRate.toFixed(0)}%`], ['Total P&L', usd(stats.total)],
          ['Avg win', usd(stats.avgWin)], ['Avg loss', usd(stats.avgLoss)], ['Avg R', stats.avgR == null ? '–' : `${stats.avgR.toFixed(2)}R`],
        ].map(([k, v]) => (
          <div key={k} className="bg-surface px-3 py-2">
            <dt className="text-[11px] text-muted">{k}</dt>
            <dd className="tabular font-mono">{v}</dd>
          </div>
        ))}
      </dl>
      {closed.length === 0 ? <Empty text="Your closed paper trades will appear here with win rate and average R (reward ÷ risk). Aim for 50+ disciplined trades before thinking about real money." /> : (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted"><tr>{['Closed', 'Stock', 'Qty', 'Entry', 'Exit', 'P&L', 'R', 'Reason'].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
          <tbody className="tabular font-mono">
            {closed.map((t) => {
              const r = tradeR(t, t.exit ?? t.entry);
              return (
                <tr key={t.id} className="border-t border-line">
                  <td className="px-3 py-1.5 text-muted">{t.closed_at ? fmtUaeFull(t.closed_at) : ''}</td>
                  <td className="px-3 py-1.5"><button onClick={() => onSelect(t.symbol)} className="font-semibold hover:underline">{t.symbol.replace(/-USD$/, '')}</button>{t.side === 'short' ? <span className="ml-1 text-[10px] text-down-ink">SHORT</span> : null}</td>
                  <td className="px-3 py-1.5">{qtyFmt(t.qty)}</td><td className="px-3 py-1.5">{num(t.entry)}</td><td className="px-3 py-1.5">{num(t.exit)}</td>
                  <td className={`px-3 py-1.5 ${(t.pnl ?? 0) >= 0 ? 'text-up-ink' : 'text-down-ink'}`}>{usd(t.pnl)}</td>
                  <td className="px-3 py-1.5">{r.toFixed(2)}R</td>
                  <td className="px-3 py-1.5 font-sans text-xs text-ink-2">{t.reason}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

const KIND_CLS: Record<string, string> = { signal: 'text-amber-ink', order: 'text-accent-ink', trade: 'text-up-ink', news: 'text-ink-2', brief: 'text-accent-ink', system: 'text-muted' };

function ActivityLog({ s, onSelect }: { s: DeskState; onSelect: (x: string) => void }) {
  const now = useNow(15000);
  if (!s.events.length) return <Empty text="Everything the desk does (signals, alerts, orders, fills, settings) is logged here." />;
  return (
    <ol className="divide-y divide-line text-sm">
      {s.events.map((e) => (
        <li key={e.id} className="grid grid-cols-[88px_70px_1fr] items-baseline gap-2 px-3 py-1.5">
          <time className="tabular font-mono text-xs text-muted" title={ago(e.ts, now)}>{fmtUaeFull(e.ts).split(', ').pop()}</time>
          <span className={`text-xs font-medium uppercase ${KIND_CLS[e.kind] ?? 'text-muted'}`}>{e.kind}</span>
          <span className="text-[13px] text-ink-2">
            {e.symbol && <button onClick={() => onSelect(e.symbol!)} className="mr-1.5 font-mono font-semibold text-ink hover:underline">{e.symbol}</button>}
            {e.message}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="mx-auto max-w-lg px-4 py-8 text-center text-sm text-muted">{text}</p>;
}
