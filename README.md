# Finance App

A desktop stock watchlist with live prices from Interactive Brokers or Finnhub. Built with Electron and Tailwind CSS.

![Finance App watchlist](docs/screenshot.png)

## Features

- Live prices from **Interactive Brokers** through TWS or IB Gateway: US stocks plus SIX, LSE, Xetra and Tokyo
- Falls back to 15-minute delayed prices without a market data subscription, and marks them
- **Finnhub** as an alternative feed: free API key, US stocks and crypto
- A price chart and change since the app started for each stock
- Open or closed status for New York, London, Zurich and Tokyo, adjusted for daylight saving time
- Read-only: the app requests prices and never sends orders
- Demo mode with simulated prices, so you can try it without an account

## Run it

Needs Node.js 22.13 or later.

```bash
npm install
npm run demo    # simulated prices, no account needed
npm start       # live prices
```

For IBKR, log in to TWS or IB Gateway, turn on **Enable ActiveX and Socket Clients** and **Read-Only API** under API settings, then pick the matching port in the app's Settings. For Finnhub, paste a free key from [finnhub.io](https://finnhub.io) instead.

Symbols are `AAPL` for US stocks and `MARKET:TICKER` elsewhere, e.g. `SIX:NESN`.

`npm test` runs the tests. `npm run make` builds an installer for your platform.

## How it works

The main process (`src/`) holds the watchlist and one price feed (`src/feeds/`: IBKR over the TWS API, Finnhub over WebSocket, or the demo). Each feed buffers prices per symbol and sends updates to the window every 2 seconds. The window (`renderer/`) only talks to the main process through a small, sandboxed preload bridge.

## License

MIT
