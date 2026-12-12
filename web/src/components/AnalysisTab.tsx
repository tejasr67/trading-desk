import { useEffect, useRef, useState } from 'react';
import { RefreshCw, Send } from 'lucide-react';
import { num, pct, post } from '../lib/desk';

interface Point { w: number; text: string }
interface SymbolRead {
  symbol: string; bias: 'Bullish' | 'Bearish' | 'Neutral'; score: number; price: number; changePct: number | null; points: Point[]; plan: string;
  levels: { vwap: number; orHigh: number | null; orLow: number | null; dayHigh: number; dayLow: number; prevHigh: number | null; prevLow: number | null };
  daily: { chg5: number; chg20: number; hi52: number; lo52: number; trend: string } | null;
  news: { headline: string; tone: string; source: string; url: string }[]; newsCounts: { positive: number; negative: number; total: number };
}
interface MarketRead { regime: 'Risk-on' | 'Risk-off' | 'Mixed'; score: number; points: Point[]; advice: string; leaders: { symbol: string; changePct: number }[]; laggards: { symbol: string; changePct: number }[] }

const BIAS_CLS = { Bullish: 'bg-up/15 text-up-ink', Bearish: 'bg-down/15 text-down-ink', Neutral: 'bg-amber/15 text-amber-ink', 'Risk-on': 'bg-up/15 text-up-ink', 'Risk-off': 'bg-down/15 text-down-ink', Mixed: 'bg-amber/15 text-amber-ink' } as const;

export function AnalysisTab({ symbol, refreshKey, toast }: { symbol: string; refreshKey: number; toast: (m: string, bad?: boolean) => void }) {
  const [data, setData] = useState<{ symbol: SymbolRead | null; market: MarketRead } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancel = false;
    fetch(`/api/analysis?symbol=${symbol}`).then((r) => r.json()).then((j) => { if (!cancel) { if (j.error) setErr(j.error); else { setData(j); setErr(null); } } }).catch((e) => !cancel && setErr(e.message));
    return () => { cancel = true; };
  }, [symbol, refreshKey]);

  if (err) return <p className="p-4 text-sm text-down-ink">Analysis failed: {err}</p>;
  if (!data) return <div className="grid h-full place-items-center"><RefreshCw className="size-5 animate-spin text-muted" aria-label="Loading analysis" /></div>;
  const s = data.symbol, m = data.market;

  async function buy() {
    setBusy(true);
    try { toast((await post<{ message: string }>('/api/trade/buy', { symbol })).message); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  }

  return (
    <div className="grid gap-4 p-4 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      {s ? (
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-mono text-base font-semibold">{s.symbol}</h3>
            <span className={`rounded px-2 py-0.5 text-xs font-bold uppercase ${BIAS_CLS[s.bias]}`}>{s.bias}</span>
            <span className="tabular font-mono text-xs text-muted">score {s.score > 0 ? '+' : ''}{s.score} · ${num(s.price)} {pct(s.changePct)}</span>
            <button disabled={busy} onClick={buy} className="ml-auto min-h-9 rounded-lg border border-up/50 px-3 text-xs font-semibold text-up-ink hover:bg-up/10 disabled:opacity-50">{busy ? 'Buying…' : `Paper buy ${s.symbol} (auto-size)`}</button>
          </div>
          <ul className="mt-2 space-y-1">{s.points.map((p, i) => <Reason key={i} p={p} />)}</ul>
          <p className="mt-3 rounded-md bg-bg p-2.5 text-[13px] leading-snug text-ink-2"><span className="font-semibold text-ink">What to do: </span>{s.plan}</p>
          <dl className="tabular mt-3 grid grid-cols-3 gap-2 font-mono text-xs sm:grid-cols-6">
            {[
              ['VWAP', num(s.levels.vwap)], ['OR high', num(s.levels.orHigh)], ['OR low', num(s.levels.orLow)],
              ['Yday high', num(s.levels.prevHigh)], ['5 days', s.daily ? pct(s.daily.chg5, 1) : '–'], ['20 days', s.daily ? pct(s.daily.chg20, 1) : '–'],
            ].map(([k, v]) => <div key={k}><dt className="text-[10px] text-muted uppercase">{k}</dt><dd>{v}</dd></div>)}
          </dl>
          {s.news.length > 0 && (
            <div className="mt-3">
              <h4 className="text-xs font-semibold text-muted uppercase">News 48h · {s.newsCounts.positive} positive · {s.newsCounts.negative} negative</h4>
              <ul className="mt-1 space-y-1 text-[13px]">
                {s.news.slice(0, 4).map((n) => (
                  <li key={n.url}><a href={n.url} target="_blank" rel="noreferrer" className="hover:underline"><span className={n.tone === 'positive' ? 'text-up-ink' : n.tone === 'negative' ? 'text-down-ink' : 'text-muted'}>●</span> {n.headline}</a></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : <p className="text-sm text-muted">No data for {symbol}.</p>}
      <div className="rounded-lg border border-line p-3">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">Whole market</h3>
          <span className={`rounded px-2 py-0.5 text-xs font-bold uppercase ${BIAS_CLS[m.regime]}`}>{m.regime}</span>
        </div>
        <ul className="mt-2 space-y-1">{m.points.map((p, i) => <Reason key={i} p={p} />)}</ul>
        <p className="mt-2 text-xs text-muted">Leaders: <span className="font-mono text-ink-2">{m.leaders.map((x) => `${x.symbol} ${pct(x.changePct, 1)}`).join(' · ')}</span></p>
        <p className="text-xs text-muted">Laggards: <span className="font-mono text-ink-2">{m.laggards.map((x) => `${x.symbol} ${pct(x.changePct, 1)}`).join(' · ')}</span></p>
        <p className="mt-2 text-[13px] leading-snug text-ink-2">{m.advice}</p>
      </div>
    </div>
  );
}

function Reason({ p }: { p: Point }) {
  return (
    <li className="flex gap-2 text-[13px] leading-snug">
      <span aria-hidden className={`mt-px w-3 shrink-0 text-center font-bold ${p.w > 0 ? 'text-up-ink' : p.w < 0 ? 'text-down-ink' : 'text-muted'}`}>{p.w > 0 ? '+' : p.w < 0 ? '−' : '·'}</span>
      <span className="sr-only">{p.w > 0 ? 'Bullish:' : p.w < 0 ? 'Bearish:' : 'Note:'}</span>
      <span className="text-ink-2">{p.text}</span>
    </li>
  );
}

// ---------- Chat (same commands as Telegram) ----------
type Msg = { from: 'me' | 'desk'; html: string; buttons?: { text: string; callback_data: string }[][] | null };

/** Render the server's Telegram-style HTML safely: only b/i/code/a(http) survive. */
function SafeHtml({ html }: { html: string }) {
  const nodes: React.ReactNode[] = [];
  const doc = new DOMParser().parseFromString(`<div>${html.replace(/\n/g, '<br>')}</div>`, 'text/html');
  const walk = (n: Node, key: string): React.ReactNode => {
    if (n.nodeType === Node.TEXT_NODE) return n.textContent;
    if (n.nodeType !== Node.ELEMENT_NODE) return null;
    const el = n as Element; const kids = [...el.childNodes].map((c, i) => walk(c, `${key}.${i}`));
    switch (el.tagName.toLowerCase()) {
      case 'b': return <b key={key}>{kids}</b>;
      case 'i': return <i key={key} className="text-muted">{kids}</i>;
      case 'code': return <code key={key} className="rounded bg-bg px-1 font-mono text-xs">{kids}</code>;
      case 'br': return <br key={key} />;
      case 'a': { const href = el.getAttribute('href') || ''; return /^https?:\/\//.test(href) ? <a key={key} href={href} target="_blank" rel="noreferrer" className="underline decoration-muted">{kids}</a> : <span key={key}>{kids}</span>; }
      default: return <span key={key}>{kids}</span>;
    }
  };
  doc.body.firstChild?.childNodes.forEach((c, i) => nodes.push(walk(c, String(i))));
  return <>{nodes}</>;
}

export function ChatTab({ toast }: { toast: (m: string, bad?: boolean) => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([{ from: 'desk', html: 'Type like you would in Telegram: <code>market</code>, <code>analyze NVDA</code>, <code>buy 10 AAPL</code>, <code>sell all</code>, <code>results</code>, <code>help</code>' }]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs]);

  async function send(t: string) {
    if (!t.trim()) return;
    setMsgs((m) => [...m, { from: 'me', html: t.replace(/</g, '&lt;') }]);
    setText(''); setBusy(true);
    try { const r = await post<{ html: string; buttons: Msg['buttons'] }>('/api/chat', { text: t }); setMsgs((m) => [...m, { from: 'desk', html: r.html, buttons: r.buttons }]); }
    catch (e) { setMsgs((m) => [...m, { from: 'desk', html: `⚠️ ${(e as Error).message}` }]); }
    finally { setBusy(false); }
  }
  async function press(cb: string) {
    const [kind, id] = cb.split(':');
    try {
      if (kind === 'close') toast((await post<{ message: string }>(`/api/trades/${id}/close`)).message);
      else if (kind === 'mbuy') toast((await post<{ message: string }>('/api/trade/buy', { symbol: id })).message);
      else if (kind === 'buy' || kind === 'skip') toast((await post<{ message: string }>(`/api/signals/${id}/${kind === 'buy' ? 'approve' : 'skip'}`)).message);
    } catch (e) { toast((e as Error).message, true); }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="scroll-thin min-h-0 flex-1 space-y-2 overflow-y-auto p-3" aria-live="polite">
        {msgs.map((m, i) => (
          <div key={i} className={`max-w-[85%] rounded-lg px-3 py-2 text-[13px] leading-snug ${m.from === 'me' ? 'ml-auto bg-accent/20 text-ink' : 'bg-surface-2 text-ink-2'}`}>
            <SafeHtml html={m.html} />
            {m.buttons && <div className="mt-2 flex flex-wrap gap-2">{m.buttons.flat().map((b) => <button key={b.callback_data} onClick={() => press(b.callback_data)} className="min-h-9 rounded-md border border-line px-3 text-xs text-ink hover:bg-surface-3">{b.text}</button>)}</div>}
          </div>
        ))}
        <div ref={end} />
      </div>
      <form onSubmit={(e) => { e.preventDefault(); send(text); }} className="flex gap-2 border-t border-line p-2">
        <label htmlFor="chat-in" className="sr-only">Message the desk</label>
        <input id="chat-in" value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. buy 10 NVDA · analyze AMD · results" autoComplete="off"
          className="min-h-10 min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 text-sm placeholder:text-muted" />
        <button disabled={busy || !text.trim()} aria-label="Send" className="inline-flex min-h-10 items-center rounded-lg bg-accent px-3 text-white disabled:opacity-40"><Send className="size-4" /></button>
      </form>
    </div>
  );
}
