// Loads secrets from .env (never committed) and falls back to Windows user env vars.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

export const PORT = Number(process.env.PORT || 5240);

export const env = {
  get alpacaKey() { return process.env.ALPACA_KEY_ID || ''; },
  get alpacaSecret() { return process.env.ALPACA_SECRET_KEY || ''; },
  get telegramToken() { return process.env.TELEGRAM_BOT_TOKEN || ''; },
  get fmpKey() { return process.env.FMP_API_KEY || ''; },
};

export const hasAlpaca = () => Boolean(env.alpacaKey && env.alpacaSecret);
export const hasTelegram = () => Boolean(env.telegramToken);

export const DEFAULT_SETTINGS = {
  watchlist: ['SPY', 'QQQ', 'NVDA', 'AAPL', 'TSLA', 'AMD', 'META', 'MSFT', 'AMZN', 'PLTR'],
  accountSize: 10000,      // starting paper money (local simulator)
  riskPct: 1,              // % of equity risked per trade (sets the size)
  fixedLossUsd: 10,        // stop placed so a stop-out loses this many dollars, fees included (0 = use the chart stop)
  maxPositionPct: 25,      // never put more than this % of equity in one stock
  maxTradesPerDay: 4,
  dailyLossLimitPct: 3,    // circuit breaker: stop new buys after this % daily loss
  maxLosingStreak: 3,      // circuit breaker: stop new buys after N losses in a day
  telegramLevels: ['strong', 'medium'], // which signal strengths go to Telegram
  telegramChatId: '',
  newsAlerts: true,
  premarketBrief: true,
  paused: false,
  broker: 'local',         // 'local' simulator or 'alpaca' paper
  // Crypto desk (24/7, Binance data, always the local paper simulator)
  cryptoWatchlist: ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD', 'DOGE-USD'],
  cryptoAccountSize: 1000,
  tgMode: 'stocks',        // which desk the Telegram Buy / Market / News buttons use: stocks | crypto | gold
  cryptoFeePct: 0.1,       // simulated exchange fee per side (Binance spot ~0.1%)
  // Quick trades (crypto, 15-minute candles, long + short)
  scalpMode: true,
  scalpAuto: false,        // true = Strong quick trades are paper-traded automatically
  scalpAlertLevel: 'medium', // 'medium' = all quick-trade alerts, 'strong' = only when Bitcoin agrees
  scalpRiskPct: 0.5,       // % of crypto equity risked per scalp
  scalpMaxPerDay: 10,
  scalpHoldMin: 0,         // 0 = no time stop: quick trades run until stop or target
  // Fast mode: 1-minute quick-trade alerts (crypto + gold), capped at fastPer30 alerts per 30 minutes
  fastMode: true,
  fastPer30: 10,           // max fast alerts in any 30-minute window
  fastCooldownMin: 4,      // min minutes between fast alerts on the same symbol
  fastRiskPct: 0.25,       // % of equity risked per fast trade
  fastHoldMin: 0,          // 0 = no time stop for fast trades either
  fastMaxPerDay: 40,
  scalpMaxLosingStreak: 5, // quick trades pause after this many quick-trade losses in a row
  minStopUsd: { 'XAU-USD': 10, 'BTC-USD': 10 }, // smallest allowed stop distance in $ per symbol
  goldFeePct: 0.02,        // simulated cost per side for gold (spot XAU spreads are much tighter than crypto fees)
  // Gold desk (XAU/USD, live via Binance PAXG, own paper account; signals + quick trades like crypto)
  goldWatchlist: ['XAU-USD'],
  goldAccountSize: 1000,
};
