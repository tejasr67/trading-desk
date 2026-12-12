// Telegram bot via long polling (works on a home PC, no public URL needed).
// Only the paired chat can receive alerts or press buttons. Pair with /pair CODE from the dashboard.
import { randomInt } from 'node:crypto';
import { env, hasTelegram } from './config.mjs';

let offset = 0;
let running = false;
let handlers = null;
export const pairing = { code: String(randomInt(100000, 999999)) };
export const tgState = { connected: false, botName: null, error: null };

const api = async (method, body) => {
  const res = await fetch(`https://api.telegram.org/bot${env.telegramToken}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(method === 'getUpdates' ? 40000 : 15000),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
};

/** Bottom button bar. The third row switches the desk the Buy/Market/News buttons work on. */
export const keyboardFor = (mode = 'stocks') => ({
  keyboard: [
    [{ text: '🟢 Buy' }, { text: '🔴 Sell' }, { text: '📊 Results' }],
    [{ text: '🌍 Market' }, { text: '📈 Signals' }, { text: '📰 News' }],
    // Switch row: the two desks you're not on right now.
    [{ text: '🇺🇸 Switch to US Stocks' }, { text: '🪙 Switch to Crypto' }, { text: '🥇 Switch to Gold' }]
      .filter((b) => !b.text.toLowerCase().includes({ stocks: 'stocks', crypto: 'crypto', gold: 'gold' }[mode] ?? 'stocks')),
  ],
  resize_keyboard: true, is_persistent: true,
  input_field_placeholder: mode === 'gold' ? 'Gold mode · e.g. buy gold, short gold, gold market' : mode === 'crypto' ? 'Crypto mode · e.g. buy BTC, analyze ETH' : 'Stocks mode · e.g. buy 10 NVDA',
});

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function send(chatId, html, buttons, withKeyboard = false) {
  if (!hasTelegram() || !chatId) return null;
  const reply_markup = buttons ? { inline_keyboard: buttons } : withKeyboard ? keyboardFor(handlers?.getMode?.()) : undefined;
  return api('sendMessage', {
    chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true,
    ...(reply_markup ? { reply_markup } : {}),
  });
}

export async function start(h) {
  handlers = h;
  if (!hasTelegram() || running) return;
  try {
    const me = await api('getMe');
    tgState.connected = true; tgState.botName = me.username; tgState.error = null;
    await api('setMyCommands', { commands: [
      { command: 'market', description: 'Market analysis right now' },
      { command: 'crypto', description: 'Switch buttons to Crypto (BTC, ETH…)' },
      { command: 'stocks', description: 'Switch buttons to US Stocks' },
      { command: 'gold', description: 'Switch buttons to Gold (XAU/USD)' },
      { command: 'results', description: 'Paper P&L, positions and stats' },
      { command: 'status', description: 'Market, account and risk status' },
      { command: 'positions', description: 'Open paper positions' },
      { command: 'signals', description: 'Latest signals' },
      { command: 'watchlist', description: 'Prices for your watchlist' },
      { command: 'help', description: 'What you can type' },
      { command: 'pause', description: 'Stop new buy alerts' },
      { command: 'resume', description: 'Resume buy alerts' },
    ] }).catch(() => {});
  } catch (e) {
    tgState.connected = false; tgState.error = e.message;
    console.warn('[telegram]', e.message);
    return;
  }
  running = true;
  loop();
}

async function loop() {
  while (running) {
    try {
      const updates = await api('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        await handle(u).catch((e) => console.warn('[telegram] handler:', e.message));
      }
      tgState.error = null;
    } catch (e) {
      tgState.error = e.message;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function handle(u) {
  const paired = handlers.getChatId();
  if (u.callback_query) {
    const q = u.callback_query;
    const chatId = String(q.message?.chat?.id);
    if (chatId !== paired) return api('answerCallbackQuery', { callback_query_id: q.id, text: 'Not authorised.' });
    const [kind, id] = q.data.split(':');
    let reply = 'Done';
    try {
      if (kind === 'buy') reply = await handlers.approveSignal(id, 'telegram');
      else if (kind === 'skip') reply = await handlers.skipSignal(id);
      else if (kind === 'close') reply = await handlers.closeTrade(id, 'Closed from Telegram');
      else if (kind === 'mbuy') reply = await handlers.manualBuy(id);
      else if (kind === 'sellall') reply = await handlers.sellAll();
      else if (kind === 'an') reply = await handlers.analyze(id);
    } catch (e) { reply = `Failed: ${e.message}`; }
    const short = typeof reply === 'object' ? reply.short : reply;
    await api('answerCallbackQuery', { callback_query_id: q.id, text: short.slice(0, 190) });
    await api('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    return typeof reply === 'object' ? send(chatId, reply.html, reply.buttons) : send(chatId, esc(reply));
  }
  const msg = u.message;
  if (!msg?.text) return;
  const chatId = String(msg.chat.id);
  const [cmd, arg] = msg.text.trim().split(/\s+/);
  if (cmd === '/pair') {
    if (arg === pairing.code) {
      handlers.setChatId(chatId);
      pairing.code = String(randomInt(100000, 999999));
      return send(chatId, '✅ Paired. Trading Desk alerts will come to this chat.\nUse the buttons below, or type e.g. <code>buy 10 NVDA</code>.', null, true);
    }
    return send(chatId, 'Wrong code. Open the dashboard → Settings → Telegram to see the current pairing code.');
  }
  if (chatId !== paired) {
    return send(chatId, 'This bot is private. To connect, open your Trading Desk dashboard → Settings → Telegram and send <b>/pair CODE</b> here.');
  }
  await api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  let reply;
  try { reply = await handlers.text(msg.text.trim()); } catch (e) { reply = `⚠️ ${esc(e.message)}`; }
  if (reply) return send(chatId, reply.html ?? reply, reply.buttons, reply.keyboard);
}

export function stop() { running = false; }
