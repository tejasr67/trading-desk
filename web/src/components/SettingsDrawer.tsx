import { useEffect, useRef, useState } from 'react';
import { X, Send, ShieldCheck, Bell, Wallet, KeyRound, Zap } from 'lucide-react';
import type { DeskState, Settings } from '../lib/types';
import { post } from '../lib/desk';

export function SettingsDrawer({ s, onClose, toast }: { s: DeskState; onClose: () => void; toast: (m: string, bad?: boolean) => void }) {
  const st = s.settings;
  const [form, setForm] = useState({
    accountSize: st.accountSize, cryptoAccountSize: st.cryptoAccountSize, goldAccountSize: st.goldAccountSize ?? 1000, riskPct: st.riskPct, maxPositionPct: st.maxPositionPct, maxTradesPerDay: st.maxTradesPerDay,
    dailyLossLimitPct: st.dailyLossLimitPct, maxLosingStreak: st.maxLosingStreak,
  });
  const [saving, setSaving] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async (patch: Partial<Settings> & Record<string, unknown>, msg = 'Saved') => {
    setSaving(true);
    try { await post('/api/settings', patch); toast(msg); } catch (e) { toast((e as Error).message, true); } finally { setSaving(false); }
  };
  const riskUsd = (form.accountSize * form.riskPct) / 100;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button aria-label="Close settings" onClick={onClose} className="absolute inset-0 bg-black/55" />
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="set-h"
        className="scroll-thin relative h-full w-full max-w-md overflow-y-auto border-l border-line bg-surface p-5 outline-none">
        <div className="mb-5 flex items-center justify-between">
          <h2 id="set-h" className="text-lg font-semibold">Settings</h2>
          <button onClick={onClose} className="rounded-lg p-2 hover:bg-surface-2" aria-label="Close"><X className="size-5" /></button>
        </div>

        <Section icon={ShieldCheck} title="Risk rules" hint="These protect you. The engine sizes every trade from them and blocks new buys when a limit is hit.">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Stocks paper account ($)" value={form.accountSize} onChange={(v) => setForm({ ...form, accountSize: v })} step={500} />
            <Field label="Crypto paper account ($)" value={form.cryptoAccountSize} onChange={(v) => setForm({ ...form, cryptoAccountSize: v })} step={500} />
            <Field label="Gold paper account ($)" value={form.goldAccountSize} onChange={(v) => setForm({ ...form, goldAccountSize: v })} step={500} />
            <Field label="Risk per trade (%)" value={form.riskPct} onChange={(v) => setForm({ ...form, riskPct: v })} step={0.25} help={`= $${riskUsd.toFixed(0)} max loss per trade`} />
            <Field label="Max in one stock (%)" value={form.maxPositionPct} onChange={(v) => setForm({ ...form, maxPositionPct: v })} step={5} />
            <Field label="Max trades a day" value={form.maxTradesPerDay} onChange={(v) => setForm({ ...form, maxTradesPerDay: v })} step={1} />
            <Field label="Daily loss limit (%)" value={form.dailyLossLimitPct} onChange={(v) => setForm({ ...form, dailyLossLimitPct: v })} step={0.5} />
            <Field label="Stop after N losses" value={form.maxLosingStreak} onChange={(v) => setForm({ ...form, maxLosingStreak: v })} step={1} />
          </div>
          <button disabled={saving} onClick={() => save(form, 'Risk rules saved')} className="mt-3 min-h-10 w-full rounded-lg bg-accent text-sm font-semibold text-white disabled:opacity-50">Save risk rules</button>
          <label className="mt-3 flex min-h-10 items-center justify-between gap-3 rounded-lg bg-surface-2 px-3 text-sm">
            Pause all new buy signals
            <input type="checkbox" className="size-4 accent-[#3b82f6]" checked={st.paused} onChange={(e) => save({ paused: e.target.checked }, e.target.checked ? 'Paused' : 'Resumed')} />
          </label>
        </Section>

        <Section icon={Send} title="Telegram alerts" hint="Alerts arrive with Paper buy / Close buttons. Only your paired chat can use the bot.">
          {!st.hasTelegram ? (
            <ol className="list-decimal space-y-1.5 pl-5 text-sm text-ink-2">
              <li>In Telegram, open <b>@BotFather</b>, send <code className="font-mono">/newbot</code>, pick a name.</li>
              <li>Copy the token it gives you into <code className="font-mono">trading-desk\.env</code> as <code className="font-mono">TELEGRAM_BOT_TOKEN=…</code></li>
              <li>Restart the desk, then come back here to pair.</li>
            </ol>
          ) : !st.telegramChatId ? (
            <div className="space-y-2 text-sm">
              <p className="text-ink-2">Open <b>@{st.botName ?? 'your bot'}</b> in Telegram and send:</p>
              <p className="rounded-lg bg-bg px-3 py-3 text-center font-mono text-lg tracking-widest">/pair {st.pairingCode}</p>
              {s.telegram.error && <p className="text-xs text-down-ink">Bot error: {s.telegram.error}</p>}
            </div>
          ) : (
            <div className="space-y-3 text-sm">
              <p className="text-up-ink">Paired with @{st.botName}.</p>
              <fieldset>
                <legend className="mb-1.5 text-xs text-muted">Send these signal strengths</legend>
                <div className="flex gap-2">
                  {(['strong', 'medium'] as const).map((lv) => (
                    <label key={lv} className="flex min-h-10 flex-1 items-center gap-2 rounded-lg bg-surface-2 px-3 capitalize">
                      <input type="checkbox" className="size-4 accent-[#3b82f6]" checked={st.telegramLevels.includes(lv)}
                        onChange={(e) => save({ telegramLevels: e.target.checked ? [...st.telegramLevels, lv] : st.telegramLevels.filter((x) => x !== lv) })} />
                      {lv}
                    </label>
                  ))}
                </div>
              </fieldset>
              <Check label="News alerts (positive / negative)" checked={st.newsAlerts} onChange={(v) => save({ newsAlerts: v })} />
              <Check label="Pre-market brief + end-of-day summary" checked={st.premarketBrief} onChange={(v) => save({ premarketBrief: v })} />
              <div className="flex gap-2">
                <button onClick={() => post('/api/telegram/test').then(() => toast('Test alert sent')).catch((e) => toast(e.message, true))} className="min-h-10 flex-1 rounded-lg border border-line text-sm hover:bg-surface-2"><Bell className="mr-1.5 inline size-4" />Send test</button>
                <button onClick={() => save({ unpairTelegram: true }, 'Telegram unpaired')} className="min-h-10 rounded-lg border border-down/50 px-3 text-sm text-down-ink hover:bg-down/10">Unpair</button>
              </div>
            </div>
          )}
        </Section>

        <Section icon={Zap} title="Quick trades (crypto + gold)" hint="Long or short on 15-minute candles, 1.5R target, auto-close after 90 min, 0.1% fee each way. Tested as roughly break-even after fees: practice, not profit.">
          <div className="space-y-3">
            <Check label="Scan for quick trades" checked={st.scalpMode !== false} onChange={(v) => save({ scalpMode: v })} />
            <Check label="Auto-trade Strong quick trades (paper money)" checked={Boolean(st.scalpAuto)} onChange={(v) => save({ scalpAuto: v })} />
            <Check label="Send Medium ones to Telegram too" checked={st.scalpAlertLevel !== 'strong'} onChange={(v) => save({ scalpAlertLevel: v ? 'medium' : 'strong' })} />
          </div>
        </Section>

        <Section icon={Wallet} title="Paper broker" hint="Local = built-in simulator (fills at the latest price, auto stop/target). Alpaca = your Alpaca paper account with real bracket orders.">
          <div className="flex gap-2">
            {(['local', 'alpaca'] as const).map((b) => (
              <button key={b} disabled={b === 'alpaca' && !st.hasAlpaca} onClick={() => save({ broker: b }, `Broker: ${b}`)} aria-pressed={st.broker === b}
                className={`min-h-10 flex-1 rounded-lg border text-sm capitalize disabled:opacity-40 ${st.broker === b ? 'border-accent bg-accent/15 text-ink' : 'border-line text-ink-2 hover:bg-surface-2'}`}>
                {b === 'local' ? 'Local simulator' : 'Alpaca paper'}
              </button>
            ))}
          </div>
          {!st.hasAlpaca && <p className="mt-2 text-xs text-muted">Add <code className="font-mono">ALPACA_KEY_ID</code> and <code className="font-mono">ALPACA_SECRET_KEY</code> to .env for live IEX prices, Benzinga news and Alpaca paper orders.</p>}
        </Section>

        <Section icon={KeyRound} title="Connections" hint="Keys live in trading-desk\.env on this PC only.">
          <ul className="space-y-1 text-sm">
            <Conn ok={st.hasAlpaca} label="Alpaca (live prices, news, paper orders)" />
            <Conn ok={st.hasTelegram} label="Telegram bot" />
            <Conn ok={st.hasFmp} label="FMP (earnings calendar)" />
          </ul>
        </Section>
        <p className="mt-6 text-xs leading-relaxed text-muted">Signals are rule-based and educational. They are not financial advice. Practise on paper until your journal shows a consistent edge over 50+ trades.</p>
      </div>
    </div>
  );
}

function Section({ icon: Icon, title, hint, children }: { icon: typeof X; title: string; hint: string; children: React.ReactNode }) {
  return (
    <section className="mb-6">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><Icon className="size-4 text-accent-ink" />{title}</h3>
      <p className="mt-1 mb-3 text-xs text-muted">{hint}</p>
      {children}
    </section>
  );
}

function Field({ label, value, onChange, step, help }: { label: string; value: number; onChange: (v: number) => void; step: number; help?: string }) {
  const id = label.replace(/\W+/g, '-').toLowerCase();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs text-ink-2">{label}</label>
      <input id={id} type="number" inputMode="decimal" min={0} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))}
        className="tabular min-h-10 w-full rounded-lg border border-line bg-bg px-3 font-mono text-sm" />
      {help && <p className="mt-1 text-[11px] text-muted">{help}</p>}
    </div>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex min-h-10 items-center justify-between gap-3 rounded-lg bg-surface-2 px-3">
      {label}<input type="checkbox" className="size-4 accent-[#3b82f6]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function Conn({ ok, label }: { ok: boolean; label: string }) {
  return <li className="flex items-center gap-2"><span className={`size-2 rounded-full ${ok ? 'bg-up' : 'bg-muted'}`} aria-hidden /><span className={ok ? 'text-ink' : 'text-muted'}>{label}</span><span className="ml-auto text-xs text-muted">{ok ? 'connected' : 'not set'}</span></li>;
}
