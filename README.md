# Trading Desk

Personal US-stock day-trading dashboard (paper trading) for evening sessions in the UAE.
Runs on this PC at http://localhost:5240. Double-click **Start Trading Desk.bat**.

## What it does
- **Watchlist** with live price, % change, VWAP position, relative volume, HELD / earnings / signal badges
- **Chart** (1m / 5m / 15m / daily) with VWAP, EMA 9/21, opening range, signal markers, your entry/stop/target lines. Times in UAE.
- **Signal engine** on every completed 5-minute candle:
  - BUY: opening-range breakout, VWAP pullback bounce (long only)
  - SELL: lost VWAP, negative news on a stock you hold, 15 min before the close
  - WATCH: big movers on unusual volume
  - Strength from a confluence score: **Strong ≥ 6**, **Medium 4–5**, weak = dashboard only
  - Every signal lists *why* (each reason marked for/against), *why it matters*, and a sized paper plan (1% risk, 2R target)
- **Risk guard**: daily loss limit, losing-streak stop, max trades/day, pause switch. Blocked signals are downgraded to weak.
- **Paper broker**: built-in simulator (auto stop/target) or your Alpaca paper account (bracket orders).
- **News** (Yahoo RSS, or Alpaca/Benzinga with keys) with keyword tone; **earnings** from FMP.
- **Telegram**: alerts with *Paper buy* / *Close* buttons, pre-market brief (9:15 ET), end-of-day summary, `/status /positions /signals /watchlist /pause /resume`.
- **Two-way chat** (Telegram and the dashboard Chat tab): `buy NVDA`, `buy 10 AAPL stop 340`, `sell NVDA`, `sell all`, `results`, `market`, `analyze AMD` (or just `AMD`), `news META`, `price PLTR`, `help`. Buys are fake money, sized by your risk rules, and only fill while the US market is open.
- **Analysis** (tab + chat): bias (Bullish/Bearish/Neutral) from VWAP, EMAs, RSI, volume, daily 20/50-day trend, market, news tone and earnings, with key levels and a plain-English plan. Market read: Risk-on / Mixed / Risk-off.
- **Journal & stats** (win rate, avg win/loss, avg R) and a full **activity log**.

## Also
- **Three paper accounts**: US stocks, crypto (Binance prices, 24/7) and gold (XAU/USD via PAXG), each $1,000 with its own risk limits. Long and short for crypto and gold.
- **Quick trades**: 15-minute VWAP reclaim/reject and breakout-retest setups, plus an optional 1-minute fast mode (trend-only, Strong only, fee-aware). Practice tools: replays showed them roughly break-even after fees.
- **Fixed-dollar stops**: `fixedLossUsd` (default $10) places the stop so a stop-out costs exactly that, fees included.
- **All accounts view**: every account's balance, today and total P&L, and each open trade from stop to target, on one screen.
- **Phone**: mobile layout with a bottom tab bar, and a private link through a Cloudflare quick tunnel (`bin/cloudflared.exe`, not in the repo). Remote visits need the secret key the Telegram bot sends; send `link` to get it again.

> Paper trading only. Not financial advice.

## Setup
Copy `.env.example` to `.env` and fill in what you have:
- `TELEGRAM_BOT_TOKEN`: from @BotFather → then Settings → Telegram → send `/pair CODE` to your bot
- `ALPACA_KEY_ID` / `ALPACA_SECRET_KEY`: Alpaca **paper** keys → live IEX prices, Benzinga news, Alpaca paper orders
- `FMP_API_KEY`: read from your Windows user environment

Data lives in `data/desk.db` (SQLite). Dev mode: `npm run dev` (UI on 5241).

Signals are rule-based and educational, not financial advice.

## Crypto desk (24/7)

Switch **US Stocks / Crypto** in the header (dashboard) or tap **🪙 Switch to Crypto** in Telegram.

- Prices: Binance public API (real-time, no key), Coinbase as backup. Symbols are stored as `BTC-USD`.
- Separate paper account (`cryptoAccountSize`, default $1,000) and separate daily risk counters. Day = 00:00 UTC (4:00 am UAE); VWAP resets then.
- Signals: 4-hour breakout, VWAP bounce, lost-VWAP exit, big 24h mover; Bitcoin is the market benchmark. No closing-bell exit.
- Alerts: fast move (2% BTC/ETH, 3% others in 30 min) with the likely headlines; positive/negative coin news; negative news on a held coin → SELL.
- News: Cointelegraph + Decrypt RSS, tagged to your coins by keyword. Mood: Fear & Greed index (alternative.me).
- Telegram: `buy BTC`, `buy 0.5 SOL`, `buy ETH stop 1400`, `sell BTC`, `BTC`, `crypto market`, `crypto news`, `crypto` / `stocks`.
