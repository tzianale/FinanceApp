# Firn AI

An AI trading desk for Interactive Brokers: watchlist, portfolio, charts and option chains, with Claude as assistant, options scout and day trader on your paper account. Styled like an alpine lift status board; built with Electron and Tailwind CSS.

![Firn AI watchlist](docs/screenshot.png)

## Download

Get the latest version from [Releases](https://github.com/tzianale/FinanceApp/releases/latest):

- **Windows:** `Firn.AI-…Setup.exe`
- **macOS:** `Firn.AI-darwin-arm64-….zip` for Apple Silicon, `darwin-x64` for Intel. The app isn't signed, so right-click it and choose **Open** the first time.
- **Linux:** `firn_…_amd64.deb` for Debian and Ubuntu, or `Firn.AI-linux-x64-….zip` for any distribution

## Features

- **Live prices** from IBKR for US stocks and SIX, LSE, Xetra, Euronext, Milan, Tokyo, Hong Kong, ASX and Toronto
- **Market hours from IBKR**, including holidays and early closes, for every market on your watchlist
- **Symbol search:** type a company name and pick the listing
- **Charts** from 1 day to 5 years, with bid/ask, day and 52-week range, and dividends
- **Portfolio:** net liquidation, cash per currency, buying power, today's P/L per position, totals in your base currency, open orders and recent trades with commissions
- **Account value over time** and **allocation** by position, currency and industry
- **CSV export** of positions, orders and trades
- **Assistant:** ask Claude about your watchlist and account, with your own Anthropic API key
- **Order tickets (paper only):** Claude drafts a limit order, the app checks it against your limits, and only your click sends it
- **Options:** a stock's option chain by expiry, with bid/ask, volume, open interest, implied volatility and delta, plus total call and put volume
- **Options Scout:** say up, down or sideways, a time frame and what you'll risk; the app prices calls, puts, spreads, cash-secured puts and covered calls, Claude ranks them, and a pick becomes an order ticket
- **DayTrader (paper only):** pick up to five stocks and limits; Claude, trend rules or your own model decides every few minutes, and orders within the limits go out on their own. It never shorts, closes everything before the market closes and stops at a daily loss
- **Discover:** top gainers, losers and most active stocks in the US, Zurich, London, Frankfurt and Tokyo, from IBKR's market scanner
- **Alerts** for a price, a day move of X% or a new 52-week high or low
- **Notifications** when an order fills, and a summary after the markets close
- **Tray icon** with your watchlist; closing the window keeps prices and alerts running
- Delayed prices without a market data subscription, clearly marked
- Read-only unless you turn on order tickets; it never sends an order you didn't confirm, and never to a live account

![Price chart](docs/chart.png)

![Portfolio page](docs/portfolio.png)

![Discover page](docs/discover.png)

![Options](docs/options.png)

![Options Scout](docs/scout.png)

![DayTrader](docs/daytrader.png)

![Assistant](docs/assistant.png)

![Order ticket](docs/ticket.png)

## Setup

1. Log in to TWS or IB Gateway.
2. Under API settings, turn on **Enable ActiveX and Socket Clients** and **Read-Only API**.
3. In the app's Settings, pick the matching port (TWS paper 7497, live 7496; IB Gateway paper 4002, live 4001).

No IBKR account? `npm run demo` shows the app with simulated prices and a sample portfolio.

For the Assistant, paste an Anthropic API key (from the [Claude Console](https://platform.claude.com)) under Settings. Your questions and the data Claude looks up are sent to Anthropic; nothing is sent until you ask.

## Run from source

Needs Node.js 22.13 or later.

```bash
npm install
npm start       # connects to TWS or IB Gateway
npm run demo    # simulated data
npm test
```

`npm run make` builds installers for your platform. Pushing a `v*` tag builds them for all three platforms and publishes a release.

### Tauri build

This branch also builds Firn AI on Tauri 2 (Rust shell, the backend as a Node sidecar for now, on the way to an all-Rust app). Needs Rust and, on Linux, WebKitGTK 4.1:

```bash
npm run build:sidecar
npx tauri build --bundles deb,appimage
```

Settings carry over from the Electron app; the Claude API key is asked for once and then kept in the system keychain. Details, measurements and open points: [docs/tauri.md](docs/tauri.md).

## How it works

The main process (`src/`) holds the watchlist, alerts and the IBKR connection (`src/feeds/ibkr.mjs`, over the TWS API with [@stoqey/ib](https://github.com/stoqey/ib)). Prices are buffered per symbol and sent to the window every 2 seconds. The window (`renderer/`) talks to the main process only through a small, sandboxed preload bridge.

The Assistant (`src/assistant.mjs`) runs in the main process with the [Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript): a streaming tool-use loop over read-only tools (watchlist, portfolio, orders and trades, price history, search, scanner). The key is encrypted with the system keychain through Electron's `safeStorage`.

Orders go through one path (`src/trading/`): a source proposes, `guard.mjs` checks the proposal against your limits (paper account, value per order and per day, price near the market, no short selling), and `proposals.mjs` sends it only when you confirm. Claude is the first source; your own bots or models will plug into the same `propose()` call, so they get the same checks and the same confirmation step. See [docs/bots.md](docs/bots.md).

## License

MIT
