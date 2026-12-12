import { useEffect, useMemo, useRef, useState } from 'react';
import { X, TrendingUp, TrendingDown, Minus, Bell, ShoppingCart, LogOut, Gauge } from 'lucide-react';
import type { DeskState } from '../lib/types';
import { ChartPanel, type ExtraLine } from './ChartPanel';
import { ago, fmtUae, num, pct, post, usd, useNow, qtyFmt, tradePnl, tradeR } from '../lib/desk';

interface Read {
  bias: 'Bullish' | 'Bearish' | 'Neutral'; score: number; points: { w: number; text: string }[]; plan: string;
  levels: { vwap: number; orHigh: number | null; orLow: number | null; dayHigh: number; dayLow: number; prevHigh: number | null; prevLow: number | null };
  stats: { atr: number | null }; daily: { chg5: number; chg20: number; trend: string } | null;
}
interface Preview { price: number; stop: number; target: number; shares: number; riskUsd: number; positionUsd: number; notes: string[]; blockers: string[] }

export function TradeView({ s, symbol, banner, refreshKey, onClose, toast }: {
  s: DeskState; symbol: string; banner: string | null; refreshKey: number; onClose: () => void; toast: (m: string, bad?: boolean) => void;
}) {
  const m = s.metrics[symbol];
  const crypto = symbol.endsWith('-USD');
  const name = symbol === 'XAU-USD' ? 'XAU/USD' : crypto ? symbol.replace(/-USD$/, '') : symbol;
  const unitLabel = symbol === 'XAU-USD' ? 'Ounces (oz)' : crypto ? `Amount (${name})` : 'Shares';
  const pos = s.trades.find((t) => t.status === 'open' && t.symbol === symbol);
  const closedToday = s.trades.filter((t) => t.symbol === symbol && t.status === 'closed' && Date.now() - (t.closed_at ?? 0) < 12 * 3600000);
  const [read, setRead] = useState<Read | null>(null);
  const [qty, setQty] = useState('');
  const [stop, setStop] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pErr, setPErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<'buy' | 'sell' | null>(null);
  const [showBanner, setShowBanner] = useState(Boolean(banner));
  const panel = useRef<HTMLDivElement>(null);
  const now = useNow(5000);

  useEffect(() => { setShowBanner(Boolean(banner)); if (banner) { const t = setTimeout(() => setShowBanner(false), 12000); return () => clearTimeout(t); } }, [banner]);
  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = ''; };
  }, [onClose]);
  useEffect(() => {
    let cancel = false;
    fetch(`/api/analysis?symbol=${symbol}`).then((r) => r.json()).then((j) => { if (!cancel && j.symbol) setRead(j.symbol); }).catch(() => {});
    return () => { cancel = true; };
  }, [symbol, refreshKey]);
  // live buy preview (debounced)
  useEffect(() => {
    if (pos) return;
    let cancel = false;
    const t = setTimeout(() => {
      post<Preview>('/api/trade/preview', { symbol, qty: qty || null, stop: stop || null })
        .then((p) => { if (!cancel) { setPreview(p); setPErr(null); } })
        .catch((e) => { if (!cancel) { setPreview(null); setPErr((e as Error).message); } });
    }, 350);
    return () => { cancel = true; clearTimeout(t); };
  }, [symbol, qty, stop, refreshKey, pos]);

  // Support / resistance nearest to price, plus expected-move band (volatility, not direction)
  const { lines, support, resistance, move30 } = useMemo(() => {
    const out: ExtraLine[] = [];
    if (!read || !m) return { lines: out, support: null, resistance: null, move30: null };
    const L = read.levels;
    const cands = [
      { p: L.vwap, n: 'VWAP' }, { p: L.orHigh, n: 'OR high' }, { p: L.orLow, n: 'OR low' }, { p: L.dayHigh, n: 'Day high' },
      { p: L.dayLow, n: 'Day low' }, { p: L.prevHigh, n: 'Yday high' }, { p: L.prevLow, n: 'Yday low' },
    ].filter((c): c is { p: number; n: string } => c.p != null && Number.isFinite(c.p));
    const above = cands.filter((c) => c.p > m.price * 1.0005).sort((a, b) => a.p - b.p)[0] ?? null;
    const below = cands.filter((c) => c.p < m.price * 0.9995).sort((a, b) => b.p - a.p)[0] ?? null;
    if (above) out.push({ price: above.p, title: `Resistance (${above.n})`, color: '#ff7a76' });
    if (below) out.push({ price: below.p, title: `Support (${below.n})`, color: '#3fd0bf' });
    const atr = read.stats.atr ?? m.atr;
    const mv = atr ? atr * Math.sqrt(6) : null; // ~30 minutes of 5-min bars
    return { lines: out, support: below, resistance: above, move30: mv };
  }, [read, m]);

  async function buy() {
    setBusy('buy');
    try { toast((await post<{ message: string }>('/api/trade/buy', { symbol, qty: qty || null, stop: stop || null })).message); setQty(''); setStop(''); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(null); }
  }
  async function sell() {
    if (!pos) return;
    setBusy('sell');
    try { toast((await post<{ message: string }>(`/api/trades/${pos.id}/close`)).message); } catch (e) { toast((e as Error).message, true); } finally { setBusy(null); }
  }

  const up = (m?.changePct ?? 0) >= 0;
  const price = m?.price ?? pos?.entry ?? 0;
  const pnl = pos ? tradePnl(pos, price) : 0;
  const rNow = pos ? tradeR(pos, price) : 0;
  const prog = pos ? Math.min(100, Math.max(0, ((price - pos.stop) / (pos.target - pos.stop)) * 100)) : 0;
  const BiasIcon = read?.bias === 'Bullish' ? TrendingUp : read?.bias === 'Bearish' ? TrendingDown : Minus;
  const biasCls = read?.bias === 'Bullish' ? 'bg-up/15 text-up-ink' : read?.bias === 'Bearish' ? 'bg-down/15 text-down-ink' : 'bg-amber/15 text-amber-ink';
  const sigs = s.signals.filter((x) => x.symbol === symbol && x.strength !== 'weak').slice(0, 4);
  const news = s.news.filter((n) => n.symbols.includes(symbol)).slice(0, 5);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-bg" role="dialog" aria-modal="true" aria-label={`${symbol} big screen`}>
      <div ref={panel} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        {showBanner && banner && (
          <div role="status" className="flex items-center gap-2 bg-accent/25 px-5 py-2 text-sm font-medium text-ink">
            <Bell className="size-4 text-accent-ink" /> {banner}
            <button onClick={() => setShowBanner(false)} className="ml-auto rounded p-1 hover:bg-white/10" aria-label="Dismiss"><X className="size-4" /></button>
          </div>
        )}
        <header className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line bg-surface px-5 py-3">
          <div className="flex items-baseline gap-3">
            <h2 className="font-mono text-2xl font-semibold">{name}</h2>
            <span className="tabular font-mono text-2xl">{num(price)}</span>
            <span className={`tabular font-mono ${up ? 'text-up-ink' : 'text-down-ink'}`}>{up ? '▲' : '▼'} {pct(m?.changePct)}</span>
          </div>
          {read && (
            <span className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm font-semibold ${biasCls}`}>
              <BiasIcon className="size-4" /> {read.bias} <span className="font-mono text-xs opacity-80">score {read.score > 0 ? '+' : ''}{read.score}</span>
            </span>
          )}
          {pos && <span className={`tabular rounded-lg px-2.5 py-1 font-mono text-sm font-semibold ${pnl >= 0 ? 'bg-up/15 text-up-ink' : 'bg-down/15 text-down-ink'}`}>Holding {pos.qty} · {usd(pnl)} · {rNow.toFixed(2)}R</span>}
          <span className="text-xs text-muted">{s.source === 'alpaca-iex' ? 'Live IEX prices' : 'Yahoo prices (may lag slightly)'} · Esc to close</span>
          <button onClick={onClose} className="ml-auto inline-flex min-h-10 items-center gap-2 rounded-lg border border-line px-3 text-sm hover:bg-surface-2"><X className="size-4" /> Close</button>
        </header>

        <div className="grid min-h-0 flex-1 gap-3 p-3 lg:grid-cols-[minmax(0,1fr)_380px]">
          <div className="flex min-h-[420px] min-w-0">
            <ChartPanel symbol={symbol} metrics={m} openTrade={pos} refreshKey={refreshKey} extraLines={lines} big />
          </div>

          <aside className="scroll-thin flex min-h-0 flex-col gap-3 overflow-y-auto">
            {/* Position or buy ticket */}
            {pos ? (
              <section className="rounded-xl border border-line bg-surface p-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold"><LogOut className="size-4 text-accent-ink" /> Your position</h3>
                <dl className="tabular mt-3 grid grid-cols-3 gap-3 font-mono text-sm">
                  <Cell k={unitLabel} v={qtyFmt(pos.qty)} /><Cell k="Entry" v={num(pos.entry)} /><Cell k="Now" v={num(price)} />
                  <Cell k="Stop" v={num(pos.stop)} tone="down" /><Cell k="Target" v={num(pos.target)} tone="up" /><Cell k="P&L" v={usd(pnl)} tone={pnl >= 0 ? 'up' : 'down'} />
                </dl>
                <div className="mt-3">
                  <div className="flex justify-between text-[11px] text-muted"><span>stop</span><span>entry</span><span>target</span></div>
                  <div className="relative mt-1 h-2 rounded-full bg-surface-3" role="meter" aria-label="Price between stop and target" aria-valuenow={Math.round(prog)} aria-valuemin={0} aria-valuemax={100}>
                    <div className="absolute top-0 left-1/3 h-2 w-px bg-ink-2" aria-hidden />
                    <div className="h-2 rounded-full" style={{ width: `${prog}%`, background: prog >= 33.3 ? '#26a69a' : '#ef5350' }} />
                  </div>
                  <p className="mt-1.5 text-xs text-muted">Opened {fmtUae(pos.opened_at)} UAE ({ago(pos.opened_at, now)}). Auto-exit at stop or target.</p>
                </div>
                <button disabled={busy === 'sell'} onClick={sell} className="mt-3 min-h-11 w-full rounded-lg bg-down text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50">
                  {busy === 'sell' ? 'Selling…' : `Sell ${pos.qty} ${symbol} now · ${usd(pnl)}`}
                </button>
              </section>
            ) : (
              <section className="rounded-xl border border-line bg-surface p-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold"><ShoppingCart className="size-4 text-up-ink" /> Paper buy {symbol}</h3>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="tv-qty" className="mb-1 block text-xs text-ink-2">{unitLabel}</label>
                    <input id="tv-qty" type="number" min={crypto ? 0 : 1} step={crypto ? 'any' : 1} inputMode={crypto ? 'decimal' : 'numeric'} value={qty} onChange={(e) => setQty(e.target.value)} placeholder={preview ? `auto: ${preview.shares}` : 'auto'}
                      className="tabular min-h-10 w-full rounded-lg border border-line bg-bg px-3 font-mono text-sm placeholder:text-muted" />
                  </div>
                  <div>
                    <label htmlFor="tv-stop" className="mb-1 block text-xs text-ink-2">Stop ($)</label>
                    <input id="tv-stop" type="number" step="0.01" inputMode="decimal" value={stop} onChange={(e) => setStop(e.target.value)} placeholder={preview ? `auto: ${preview.stop.toFixed(2)}` : 'auto'}
                      className="tabular min-h-10 w-full rounded-lg border border-line bg-bg px-3 font-mono text-sm placeholder:text-muted" />
                  </div>
                </div>
                {preview && (
                  <dl className="tabular mt-3 grid grid-cols-3 gap-3 rounded-lg bg-bg p-3 font-mono text-xs">
                    <Cell k="Buy" v={`${preview.shares} @ ${num(preview.price)}`} /><Cell k="Stop" v={num(preview.stop)} tone="down" /><Cell k="Target 2R" v={num(preview.target)} tone="up" />
                    <Cell k="Position" v={usd(preview.positionUsd, 0)} /><Cell k="Risk" v={usd(preview.riskUsd)} tone="down" /><Cell k="Reward" v={usd(preview.riskUsd * 2)} tone="up" />
                  </dl>
                )}
                {preview?.notes.map((n) => <p key={n} className="mt-1.5 text-xs text-ink-2">{n}</p>)}
                {preview?.blockers.map((n) => <p key={n} className="mt-1.5 text-xs text-down-ink">{n}</p>)}
                {pErr && <p className="mt-1.5 text-xs text-down-ink">{pErr}</p>}
                <button disabled={busy === 'buy' || !preview || preview.blockers.length > 0} onClick={buy}
                  className="mt-3 min-h-11 w-full rounded-lg bg-up text-sm font-semibold text-[#04221f] hover:brightness-110 disabled:opacity-40">
                  {busy === 'buy' ? 'Buying…' : preview ? `Buy ${preview.shares} ${symbol} · risk ${usd(preview.riskUsd, 0)}` : 'Buy'}
                </button>
              </section>
            )}

            {/* Prediction / read */}
            <section className="rounded-xl border border-line bg-surface p-4">
              <h3 className="flex items-center gap-2 text-sm font-semibold"><Gauge className="size-4 text-amber-ink" /> Outlook</h3>
              {!read ? <p className="mt-2 text-sm text-muted">Reading the chart…</p> : (
                <>
                  <dl className="tabular mt-3 grid grid-cols-2 gap-3 font-mono text-xs">
                    <Cell k="Resistance above" v={resistance ? `${num(resistance.p)} · ${resistance.n}` : 'none near'} tone="down" />
                    <Cell k="Support below" v={support ? `${num(support.p)} · ${support.n}` : 'none near'} tone="up" />
                    <Cell k="Likely range, next 30 min" v={move30 ? `${num(price - move30)} – ${num(price + move30)}` : '–'} />
                    <Cell k="Daily trend" v={read.daily ? `${read.daily.trend} · 5d ${pct(read.daily.chg5, 1)}` : '–'} />
                  </dl>
                  <p className="mt-1 text-[11px] text-muted">Range = recent volatility (±1 typical move), not a direction call.</p>
                  <ul className="mt-3 space-y-1">
                    {read.points.map((p, i) => (
                      <li key={i} className="flex gap-2 text-[13px] leading-snug">
                        <span aria-hidden className={`w-3 shrink-0 text-center font-bold ${p.w > 0 ? 'text-up-ink' : p.w < 0 ? 'text-down-ink' : 'text-muted'}`}>{p.w > 0 ? '+' : p.w < 0 ? '−' : '·'}</span>
                        <span className="sr-only">{p.w > 0 ? 'Bullish:' : p.w < 0 ? 'Bearish:' : 'Note:'}</span>
                        <span className="text-ink-2">{p.text}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-3 rounded-md bg-bg p-2.5 text-[13px] leading-snug text-ink-2"><span className="font-semibold text-ink">What to do: </span>{read.plan}</p>
                </>
              )}
            </section>

            {(sigs.length > 0 || closedToday.length > 0) && (
              <section className="rounded-xl border border-line bg-surface p-4">
                <h3 className="text-sm font-semibold">Signals & trades today</h3>
                <ul className="mt-2 space-y-1.5 text-[13px]">
                  {sigs.map((x) => <li key={x.id} className="text-ink-2"><b className={x.action === 'BUY' ? 'text-up-ink' : x.action === 'SELL' || x.action === 'SHORT' ? 'text-down-ink' : 'text-amber-ink'}>{x.strength.toUpperCase()} {x.action}</b> · {x.setup} · ${x.price.toFixed(2)} · {fmtUae(x.ts)} <span className="text-muted">({x.status})</span></li>)}
                  {closedToday.map((t) => <li key={t.id} className="text-ink-2"><b className={(t.pnl ?? 0) >= 0 ? 'text-up-ink' : 'text-down-ink'}>{(t.pnl ?? 0) >= 0 ? 'WIN' : 'LOSS'} {usd(t.pnl)}</b> · {t.qty} @ {num(t.entry)} → {num(t.exit)} · {t.reason}</li>)}
                </ul>
              </section>
            )}

            <section className="rounded-xl border border-line bg-surface p-4">
              <h3 className="text-sm font-semibold">{symbol} news</h3>
              {news.length === 0 ? <p className="mt-2 text-sm text-muted">No recent news.</p> : (
                <ul className="mt-2 space-y-2 text-[13px]">
                  {news.map((n) => (
                    <li key={n.id}><a href={n.url} target="_blank" rel="noreferrer" className="hover:underline">
                      <span className={n.tone === 'positive' ? 'text-up-ink' : n.tone === 'negative' ? 'text-down-ink' : 'text-muted'}>● </span>{n.headline}
                      <span className="text-muted"> · {ago(n.ts, now)}</span></a></li>
                  ))}
                </ul>
              )}
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}

function Cell({ k, v, tone }: { k: string; v: string; tone?: 'up' | 'down' }) {
  return (
    <div>
      <dt className="text-[10px] text-muted uppercase">{k}</dt>
      <dd className={tone === 'up' ? 'text-up-ink' : tone === 'down' ? 'text-down-ink' : 'text-ink'}>{v}</dd>
    </div>
  );
}
