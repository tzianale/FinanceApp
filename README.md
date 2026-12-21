# Firn AI

An AI trading desk for Interactive Brokers: watchlist, portfolio, charts and option chains, with Claude as assistant, options scout and day trader on your paper account. Styled like an alpine lift status board; built in Rust on Tauri 2, with Tailwind CSS.

See it at [tzialexis.ch/projects/firn-ai](https://tzialexis.ch/projects/firn-ai/).

![Firn AI watchlist](docs/screenshot.png)

## Download

Get the latest version from [Releases](https://github.com/tzianale/FinanceApp/releases/latest):

- **Windows:** `Firn.AI_…_x64-setup.exe` or the `.msi`
- **macOS:** `Firn.AI_…_aarch64.dmg` for Apple Silicon, `x64.dmg` for Intel. The app isn't signed, so right-click it and choose **Open** the first time.
- **Linux:** `Firn.AI_…_amd64.deb` for Debian and Ubuntu, or the `.AppImage` for any distribution

Settings carry over from the earlier Electron versions. Paste your Claude API key once more; it's now kept in the system keychain.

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

No IBKR account? Start it with `FINANCEAPP_DEMO=1` for simulated prices and a sample portfolio.

For the Assistant, paste an Anthropic API key (from the [Claude Console](https://platform.claude.com)) under Settings. Your questions and the data Claude looks up are sent to Anthropic; nothing is sent until you ask.

## Run from source

Needs Rust 1.94 or later and, on Linux, WebKitGTK 4.1 (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`).

```bash
cd src-tauri
cargo run                          # connects to TWS or IB Gateway
FINANCEAPP_DEMO=1 cargo run        # simulated data
cargo test --workspace
cargo install tauri-cli --locked && cargo tauri build
```

Pushing a `v*` tag builds installers for all three platforms and publishes a release. No Node needed: `scripts/css.sh` rebuilds the stylesheet with Tailwind's standalone binary, and the page tests and end-to-end checks are Rust too. Details and measurements: [docs/tauri.md](docs/tauri.md).

## How it works

- **Backend** (`src-tauri/backend`): the watchlist, alerts and the IBKR connection, over the TWS API with [ibapi](https://crates.io/crates/ibapi). Prices are buffered per symbol and sent to the window every 2 seconds.
- **Shell** (`src-tauri/src`): the window, tray, notifications and the API key in the system keychain. The pages (`renderer/`) can call only one command, `api`.
- **Claude** (`backend/src/claude`): the Assistant runs a streaming tool-use loop over read-only tools on Anthropic's [Rust SDK](https://crates.io/crates/anthropic).
- **Orders** go through one path (`backend/src/trading`): a source proposes, the guard checks it against your limits (paper account, value per order and per day, price near the market, no short selling), and it's sent only when you confirm. Claude, the Options Scout and the DayTrader use the same path. See [docs/bots.md](docs/bots.md).

## License

MIT
