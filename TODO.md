# TODO

## All-Rust app

Goal: Firn AI ships as a single Rust app on Tauri 2: no Electron, no Node, no sidecar. Every `window.api` call is handled by Rust; the must-keep features work in demo mode and on TWS paper; the Node tests become cargo tests. The pages stay HTML/JS.

1. [x] **Tauri shell** with the Node backend as a temporary sidecar ([design](docs/superpowers/specs/2026-12-21-tauri-shell-design.md))
2. [x] **Storage and simple parts in Rust:** settings and watchlist, CSV export, symbol formatting, demo feed
3. [x] **Trading in Rust:** paper-only order guard and order proposals (port their tests first)
4. [x] **IBKR feed in Rust:** on the ibapi crate
5. [x] **Claude in Rust:** assistant, Options Scout, DayTrader brains (streaming tool-use loop)
6. [x] **Delete the sidecar** and Node from the build; Tauri replaces Electron on main
7. [x] **No Node at all:** standalone Tailwind, page tests on Boa, end-to-end checks in Rust

## AI roadmap (in order)

1. **Backtester and scoreboard:** replay past IBKR bars through any DayTrader brain (Claude, trend rules, my model); compare P&L, win rate, drawdown and API cost.
2. **News-aware Claude:** IBKR news headlines and web search for the assistant and the DayTrader (earnings dates, company news).
3. **AI trade journal:** after the close, Claude reviews the DayTrader's decisions and keeps lessons for the next day.
4. **Own ML models:** Python worker that pulls IBKR history, trains LightGBM models and serves them as "My model"; leaderboard against Claude.
5. **Watchful agent:** alerts that explain a move and suggest an order ticket.
6. **Cost control:** prompt caching, Haiku for routine decisions, Opus for hard ones; show cost per day.

## Open checks

- [ ] DayTrader on the real paper account during US hours
- [ ] Real-time US quotes reach the paper account (share market data with paper, restart TWS)
- [ ] Option and spread orders on real TWS (needs OPRA for option prices)
- [ ] Options Scout with real Claude and real option data
- [ ] Assistant and the DayTrader's Claude brain with a real API key on the Rust SDK
- [ ] macOS and Windows builds from the first `v*` tag

## Later

- [ ] Push local commits and tag a release (fixes Dependabot alert #213, cross-spawn)
- [ ] Rename the GitHub repo to match Firn AI
