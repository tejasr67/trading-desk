import { useEffect, useRef, useState } from 'react';
import {
  createChart, CandlestickSeries, LineSeries, HistogramSeries, createSeriesMarkers, ColorType, CrosshairMode, LineStyle,
  type IChartApi, type ISeriesApi, type UTCTimestamp, type SeriesMarker, type Time, type IPriceLine,
} from 'lightweight-charts';
import { RefreshCw, AlertTriangle, Maximize2 } from 'lucide-react';
import type { ChartResponse, Metrics, Trade } from '../lib/types';
import { num, pct, compact, usd, priceDp } from '../lib/desk';

const TFS = [
  { id: '1m', label: '1 min' }, { id: '5m', label: '5 min' }, { id: '15m', label: '15 min' }, { id: '1d', label: 'Daily' },
] as const;
const C = { up: '#26a69a', down: '#ef5350', vwap: '#f59e0b', ema9: '#7fb0ff', ema21: '#c084fc', grid: '#1a2232', text: '#8b95a7', or: '#94a3b8' };
const uaeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit' });
const uaeDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: 'short' });

export interface ExtraLine { price: number; title: string; color: string }

export function ChartPanel({ symbol, metrics, openTrade, refreshKey, onExpand, extraLines, big = false }: {
  symbol: string; metrics?: Metrics; openTrade?: Trade; refreshKey: number; onExpand?: () => void; extraLines?: ExtraLine[]; big?: boolean;
}) {
  const [tf, setTf] = useState<string>('5m');
  const down = useRef<{ x: number; y: number } | null>(null);
  const [data, setData] = useState<ChartResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [show, setShow] = useState({ vwap: true, ema: true, or: true });
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<{ candle: ISeriesApi<'Candlestick'>; vol: ISeriesApi<'Histogram'>; vwap: ISeriesApi<'Line'>; e9: ISeriesApi<'Line'>; e21: ISeriesApi<'Line'> } | null>(null);
  const markers = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null);
  const lines = useRef<IPriceLine[]>([]);
  const fitted = useRef('');

  // create chart once
  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: C.text, fontFamily: 'Fira Code, monospace', fontSize: big ? 12 : 11, attributionLogo: false },
      grid: { vertLines: { color: C.grid }, horzLines: { color: C.grid } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#263044' },
      timeScale: {
        borderColor: '#263044', timeVisible: true, secondsVisible: false,
        tickMarkFormatter: (t: Time, type: number) => (type <= 2 ? uaeDay.format((t as number) * 1000) : uaeFmt.format((t as number) * 1000)),
      },
      localization: { timeFormatter: (t: Time) => `${uaeDay.format((t as number) * 1000)} ${uaeFmt.format((t as number) * 1000)} UAE`, priceFormatter: (p: number) => p.toFixed(priceDp(p)) },
    });
    const candle = c.addSeries(CandlestickSeries, { upColor: C.up, downColor: C.down, borderUpColor: C.up, borderDownColor: C.down, wickUpColor: C.up, wickDownColor: C.down });
    const vol = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const mk = (color: string, width: 1 | 2 = 1) => c.addSeries(LineSeries, { color, lineWidth: width, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
    series.current = { candle, vol, vwap: mk(C.vwap, 2), e9: mk(C.ema9), e21: mk(C.ema21) };
    markers.current = createSeriesMarkers(candle, []);
    chart.current = c;
    return () => { c.remove(); chart.current = null; series.current = null; };
  }, []);

  // load data
  useEffect(() => {
    let cancel = false;
    setLoading(true);
    fetch(`/api/chart?symbol=${symbol}&tf=${tf}`)
      .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Failed'); return j as ChartResponse; })
      .then((j) => { if (!cancel) { setData(j); setErr(null); } })
      .catch((e) => { if (!cancel) setErr(e.message); })
      .finally(() => { if (!cancel) setLoading(false); });
    return () => { cancel = true; };
  }, [symbol, tf, refreshKey]);

  // draw
  useEffect(() => {
    const s = series.current, c = chart.current;
    if (!s || !c || !data) return;
    const ts = (t: number) => t as UTCTimestamp;
    const last = data.bars[data.bars.length - 1]?.c ?? 100;
    const dp = priceDp(last);
    s.candle.applyOptions({ priceFormat: { type: 'price', precision: dp, minMove: 10 ** -dp } });
    s.candle.setData(data.bars.map((b) => ({ time: ts(b.t), open: b.o, high: b.h, low: b.l, close: b.c })));
    s.vol.setData(data.bars.map((b) => ({ time: ts(b.t), value: b.v, color: b.c >= b.o ? 'rgba(38,166,154,0.4)' : 'rgba(239,83,80,0.4)' })));
    s.vwap.setData(show.vwap ? data.overlays.vwap.map((p) => ({ time: ts(p.time), value: p.value })) : []);
    s.e9.setData(show.ema ? data.overlays.ema9.map((p) => ({ time: ts(p.time), value: p.value })) : []);
    s.e21.setData(show.ema ? data.overlays.ema21.map((p) => ({ time: ts(p.time), value: p.value })) : []);

    // markers: signals + trade entries/exits snapped to the bar that contains them
    const times = data.bars.map((b) => b.t);
    const snap = (sec: number) => { let lo = 0, hi = times.length - 1, ans = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (times[mid] <= sec) { ans = mid; lo = mid + 1; } else hi = mid - 1; } return ans >= 0 ? times[ans] : null; };
    const mks: SeriesMarker<Time>[] = [];
    for (const sig of data.signals) {
      if (sig.strength === 'weak') continue;
      const t = snap(sig.barTime ?? sig.ts / 1000); if (t == null) continue;
      mks.push(sig.action === 'BUY'
        ? { time: ts(t), position: 'belowBar', shape: 'arrowUp', color: sig.strength === 'strong' ? C.up : C.vwap, text: `${sig.strength === 'strong' ? 'S' : 'M'} BUY` }
        : sig.action === 'SELL' || sig.action === 'SHORT'
          ? { time: ts(t), position: 'aboveBar', shape: 'arrowDown', color: C.down, text: sig.action }
          : { time: ts(t), position: 'aboveBar', shape: 'circle', color: C.vwap, text: 'WATCH' });
    }
    for (const tr of data.trades) {
      const a = snap(tr.opened_at / 1000); if (a != null) mks.push({ time: ts(a), position: 'belowBar', shape: 'square', color: '#7fb0ff', text: `in ${tr.qty}` });
      if (tr.closed_at) { const b = snap(tr.closed_at / 1000); if (b != null) mks.push({ time: ts(b), position: 'aboveBar', shape: 'square', color: (tr.pnl ?? 0) >= 0 ? C.up : C.down, text: `out ${usd(tr.pnl, 0)}` }); }
    }
    mks.sort((x, y) => (x.time as number) - (y.time as number));
    markers.current?.setMarkers(tf === '1d' ? [] : mks);

    // price lines: opening range + open position levels
    lines.current.forEach((l) => s.candle.removePriceLine(l));
    lines.current = [];
    const m = data.metrics;
    if (show.or && tf !== '1d' && m?.or?.complete) {
      lines.current.push(s.candle.createPriceLine({ price: m.or.high, color: C.or, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: 'OR high' }));
      lines.current.push(s.candle.createPriceLine({ price: m.or.low, color: C.or, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: 'OR low' }));
    }
    for (const l of extraLines ?? []) {
      lines.current.push(s.candle.createPriceLine({ price: l.price, color: l.color, lineWidth: 1, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, title: l.title }));
    }
    if (openTrade) {
      lines.current.push(s.candle.createPriceLine({ price: openTrade.entry, color: '#7fb0ff', lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: 'entry' }));
      lines.current.push(s.candle.createPriceLine({ price: openTrade.stop, color: C.down, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: 'stop' }));
      lines.current.push(s.candle.createPriceLine({ price: openTrade.target, color: C.up, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: 'target' }));
    }

    // fit to the latest session when symbol/timeframe changes
    const key = `${data.symbol}:${data.tf}`;
    if (fitted.current !== key && data.bars.length) {
      fitted.current = key;
      const n = data.bars.length;
      const visible = big ? (tf === '1m' ? 240 : 200) : tf === '1m' ? 150 : tf === '5m' ? 160 : 130;
      c.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - visible), to: n + 3 });
    }
  }, [data, show, openTrade, tf, extraLines]);

  const m = metrics ?? data?.metrics ?? undefined;
  const up = (m?.changePct ?? 0) >= 0;

  return (
    <section aria-label={`${symbol} chart`} className="flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-surface">
      <header className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line px-4 py-3">
        <div className="flex items-baseline gap-3">
          <h2 className="font-mono text-xl font-semibold">{symbol}</h2>
          <span className="tabular font-mono text-xl">{num(m?.price)}</span>
          <span className={`tabular font-mono text-sm ${up ? 'text-up-ink' : 'text-down-ink'}`}>{up ? '▲' : '▼'} {pct(m?.changePct)}</span>
        </div>
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {[
            ['VWAP', num(m?.vwap), m && m.price >= m.vwap ? 'above' : 'below'],
            ['RSI', m?.rsi != null ? m.rsi.toFixed(0) : '–', m?.rsi != null ? (m.rsi > 70 ? 'hot' : m.rsi < 30 ? 'oversold' : '') : ''],
            ['Rel vol', m?.rvol != null ? `${m.rvol.toFixed(1)}x` : '–', m?.rvol != null && m.rvol >= 1.5 ? 'high' : ''],
            ['ATR 5m', num(m?.atr), ''],
            ['Day', m ? `${num(m.dayLow)}–${num(m.dayHigh)}` : '–', ''],
            ['Vol', m ? compact(m.dayVolume) : '–', ''],
          ].map(([k, v, note]) => (
            <div key={k} className="flex items-baseline gap-1.5">
              <dt className="text-muted">{k}</dt>
              <dd className="tabular font-mono text-ink">{v}{note ? <span className="ml-1 text-muted">({note})</span> : null}</dd>
            </div>
          ))}
        </dl>
        <div className="ml-auto flex items-center gap-2">
          {onExpand && (
            <button onClick={onExpand} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line px-2.5 text-xs font-medium text-ink-2 hover:bg-surface-3" aria-label={`Open ${symbol} in big screen`}>
              <Maximize2 className="size-3.5" /> Big screen
            </button>
          )}
          <div role="tablist" aria-label="Timeframe" className="flex rounded-lg bg-bg p-0.5">
            {TFS.map((t) => (
              <button key={t.id} role="tab" aria-selected={tf === t.id} onClick={() => setTf(t.id)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${tf === t.id ? 'bg-surface-3 text-ink' : 'text-muted hover:text-ink'}`}>{t.label}</button>
            ))}
          </div>
        </div>
      </header>
      <div className="flex items-center gap-4 px-4 pt-2 text-xs text-muted">
        <Toggle on={show.vwap} color={C.vwap} label="VWAP" onClick={() => setShow((s) => ({ ...s, vwap: !s.vwap }))} />
        <Toggle on={show.ema} color={C.ema9} label="EMA 9 / 21" onClick={() => setShow((s) => ({ ...s, ema: !s.ema }))} />
        {!symbol.endsWith('-USD') && <Toggle on={show.or} color={C.or} label="Opening range" onClick={() => setShow((s) => ({ ...s, or: !s.or }))} />}
        <span className="ml-auto hidden sm:inline">Times in UAE · markers: S = strong, M = medium{onExpand ? ' · click chart for big screen' : ''}</span>
      </div>
      <div className="relative min-h-[220px] flex-1">
        <div ref={box} className={`absolute inset-0 ${onExpand ? 'cursor-zoom-in' : ''}`}
          onPointerDown={(e) => { down.current = { x: e.clientX, y: e.clientY }; }}
          onPointerUp={(e) => { const d = down.current; down.current = null; if (onExpand && d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) onExpand(); }} />
        {loading && !data && <div className="absolute inset-0 grid place-items-center text-sm text-muted"><RefreshCw className="size-5 animate-spin" aria-label="Loading chart" /></div>}
        {err && (
          <div role="alert" className="absolute inset-x-4 top-4 flex items-center gap-2 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down-ink">
            <AlertTriangle className="size-4 shrink-0" /> Chart data failed: {err}
          </div>
        )}
        {data && !data.bars.length && !err && <div className="absolute inset-0 grid place-items-center text-sm text-muted">No price data for {symbol} at this timeframe.</div>}
      </div>
    </section>
  );
}

function Toggle({ on, color, label, onClick }: { on: boolean; color: string; label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} aria-pressed={on} className={`flex items-center gap-1.5 rounded px-1 py-0.5 transition-opacity ${on ? 'opacity-100' : 'opacity-45'}`}>
      <span className="inline-block h-0.5 w-4 rounded" style={{ background: color }} />
      {label}
    </button>
  );
}
