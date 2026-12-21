# TODO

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

## Later

- [ ] Push local commits and tag a release (fixes Dependabot alert #213, cross-spawn)
- [ ] Rename the GitHub repo to match Firn AI
- [ ] Consider Tauri instead of Electron for a smaller app (not for speed)
