export type Strength = 'strong' | 'medium' | 'weak';
export type Action = 'BUY' | 'SELL' | 'WATCH' | 'SHORT';

export interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }

export interface Metrics {
  date: string; price: number; lastBarT: number; prevClose: number | null; changePct: number | null;
  dayHigh: number; dayLow: number; dayVolume: number; prevHigh: number | null; prevLow: number | null;
  vwap: number; ema9: number | null; ema21: number | null; rsi: number | null; atr: number | null;
  or: { high: number; low: number; complete: boolean } | null; rvol: number | null; sessionBars: number; hi4h?: number | null; lo4h?: number | null;
}

export interface MarketStatus {
  state: 'open' | 'pre' | 'after' | 'closed'; nyDate: string; nyMinutes: number; trading: boolean;
  earlyClose: boolean; holiday: boolean; openAt: number | null; closeAt: number | null; nextOpen: number | null;
  minutesToClose: number | null; minutesSinceOpen: number | null;
}

export interface Account {
  broker: 'local' | 'alpaca'; equity: number; cash: number; realized?: number; realizedToday: number | null;
  unrealized: number | null; dayPnl: number; start: number; market?: 'stocks' | 'crypto' | 'gold';
}
export type Mode = 'stocks' | 'crypto' | 'gold';
export interface FearGreed { value: number | null; label: string | null; prev?: number | null; at: number }

export interface Breaker { blocked: boolean; reason: string | null; streak: number; lossPct: number; tradesToday: number }

export interface Plan {
  entry: number; stop: number; target: number; qty: number; riskUsd: number; rewardUsd: number;
  positionUsd: number; rr: number; capped: boolean; note: string | null;
  side?: 'long' | 'short'; feesUsd?: number; holdMin?: number;
}

export interface Signal {
  id: string; ts: number; symbol: string; action: Action; strength: Strength; setup: string; score: number;
  price: number; barTime: number | null; reasons: { text: string; good: boolean }[]; matters: string;
  plan: Plan | null; blockers: string[]; tradeId: string | null; expiresAt: number;
  snapshot: { vwap?: number; rsi?: number | null; rvol?: number | null; atr?: number; changePct?: number | null };
  status: 'new' | 'taken' | 'skipped' | 'expired'; kind?: 'scalp' | null;
}

export interface NewsItem {
  id: string; ts: number; symbols: string[]; headline: string; summary: string; source: string; url: string;
  tone: 'positive' | 'negative' | 'neutral';
}

export interface DeskEvent { id: number; ts: number; kind: string; symbol: string | null; message: string }

export interface Trade {
  id: string; symbol: string; qty: number; entry: number; stop: number; target: number; opened_at: number;
  closed_at: number | null; exit: number | null; pnl: number | null; reason: string | null; signal_id: string | null;
  broker: string; status: 'open' | 'closed';
  side?: 'long' | 'short'; kind?: 'scalp' | null; fee_rate?: number; max_until?: number | null;
}

export interface Settings {
  watchlist: string[]; accountSize: number; riskPct: number; maxPositionPct: number; maxTradesPerDay: number;
  dailyLossLimitPct: number; maxLosingStreak: number; telegramLevels: ('strong' | 'medium')[]; telegramChatId: string;
  newsAlerts: boolean; premarketBrief: boolean; paused: boolean; broker: 'local' | 'alpaca';
  pairingCode: string; botName: string | null; hasAlpaca: boolean; hasTelegram: boolean; hasFmp: boolean;
  cryptoWatchlist: string[]; cryptoAccountSize: number; tgMode: Mode;
  goldWatchlist?: string[]; goldAccountSize?: number;
  scalpMode?: boolean; scalpAuto?: boolean; scalpAlertLevel?: 'strong' | 'medium'; scalpRiskPct?: number; scalpHoldMin?: number; scalpMaxPerDay?: number;
}

export interface TelegramState { connected: boolean; botName: string | null; error: string | null; configured: boolean; paired: boolean }

export interface MarketPayload {
  status: MarketStatus; source: 'alpaca-iex' | 'yahoo-delayed'; metrics: Record<string, Metrics>; account: Account | null;
  breaker: Breaker | null; watchlist: string[]; lastRun: number; errors: Record<string, string | null>; telegram: TelegramState;
  cryptoWatchlist: string[]; cryptoAccount: Account | null; cryptoBreaker: Breaker | null; fearGreed: FearGreed | null;
  cryptoSource: string; cryptoLastRun: number;
  goldWatchlist?: string[]; goldAccount?: Account | null; goldBreaker?: Breaker | null; goldSource?: string; goldSpotOpen?: boolean;
}

export interface Earning { symbol: string; date: string; epsEstimated: number | null; revenueEstimated: number | null }

export interface DeskState extends MarketPayload {
  mode?: Mode;
  settings: Settings; signals: Signal[]; news: NewsItem[]; events: DeskEvent[]; trades: Trade[];
  earnings: { rows: Earning[]; note: string | null };
}

export interface ChartResponse {
  symbol: string; tf: string; bars: Bar[];
  overlays: { vwap: { time: number; value: number }[]; ema9: { time: number; value: number }[]; ema21: { time: number; value: number }[] };
  metrics: Metrics | null; signals: Signal[]; trades: Trade[]; todayDate: string | null;
}
