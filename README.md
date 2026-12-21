# Finance App

A desktop stock watchlist and portfolio tracker with live prices from Interactive Brokers or Finnhub. Built with Electron and Tailwind CSS.

![Finance App watchlist](docs/screenshot.png)

## Download

Get the latest version from [Releases](https://github.com/tzianale/FinanceApp/releases/latest):

- **Windows:** `Finance.App-…Setup.exe`
- **macOS:** `Finance.App-darwin-arm64-….zip` for Apple Silicon, `darwin-x64` for Intel. The app isn't signed, so right-click it and choose **Open** the first time.
- **Linux:** `financeapp_…_amd64.deb` for Debian and Ubuntu, or `Finance.App-linux-x64-….zip` for any distribution

## Features

- **Live prices** from Interactive Brokers through TWS or IB Gateway: US stocks plus SIX, LSE, Xetra and Tokyo
- **Day change** against the previous close, and a price chart per stock
- **Historical charts:** click a stock for 1 day to 5 years of prices, with a crosshair to read any point
- **Portfolio** of your IBKR positions with market value and unrealized profit/loss, totalled per currency
- **Price alerts** as desktop notifications when a stock rises or falls past your price
- **Tray icon** with your watchlist at a glance; closing the window keeps prices and alerts running
- Delayed prices without a market data subscription, clearly marked
- **Finnhub** as an alternative feed: free API key, US stocks and crypto
- Open or closed status for New York, London, Zurich and Tokyo
- Read-only: the app requests prices and positions, never orders

![Price chart](docs/chart.png)

![Portfolio page](docs/portfolio.png)

## Run from source

Needs Node.js 22.13 or later.

```bash
npm install
npm run demo    # simulated prices and portfolio, no account needed
npm start       # live prices
```

For IBKR, log in to TWS or IB Gateway, turn on **Enable ActiveX and Socket Clients** and **Read-Only API** under API settings, then pick the matching port in the app's Settings. For Finnhub, paste a free key from [finnhub.io](https://finnhub.io) instead.

Symbols are `AAPL` for US stocks and `MARKET:TICKER` elsewhere, e.g. `SIX:NESN`.

`npm test` runs the tests. `npm run make` builds installers for your platform. Pushing a `v*` tag builds them for all three platforms and publishes a release.

## How it works

The main process (`src/`) holds the watchlist, alerts and one price feed (`src/feeds/`: IBKR over the TWS API, Finnhub over WebSocket, or the demo). Feeds buffer prices per symbol and send updates to the window every 2 seconds. The window (`renderer/`) talks to the main process only through a small, sandboxed preload bridge.

## License

MIT
