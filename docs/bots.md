# Bots (planned)

Order tickets can come from more than Claude. A bot is anything that decides on trades: a rule set, a script, or a model of your own (it doesn't have to be an LLM).

Every source goes through the same path, so a bot gets no more power than Claude has:

```
bot  ──propose()──▶  guard (your limits)  ──▶  ticket  ──your click──▶  broker
```

- `ProposalBook::propose(source, order)` in `src-tauri/backend/src/trading/proposals.rs` is the only entry point.
  - `source`: `{ kind: "bot", name: "Momentum v1" }`
  - `order`: `{ symbol, side: "buy" | "sell", quantity, limitPrice, tif: "DAY" | "GTC", reason }`
- It returns `{ ok: true, proposal }` or `{ ok: false, error, problems }` with the checks that failed.
- Proposals wait for you on the Portfolio page and expire after 15 minutes. A bot can't confirm, send or cancel.
- Checks (`src-tauri/backend/src/trading/guard.rs`): paper account, limit order, value per order and per day, limit price close to the last price, no short selling, stock on your watchlist or in your portfolio.

Still to build: loading bots (for example a folder of scripts, or a local HTTP endpoint for external models), giving them market data, and per-bot limits.

## Option orders

A source can also propose an option order: `{ kind: "option", symbol, strategy, legs, quantity, limitPrice }`.
Only strategies with a known maximum loss are accepted (`long_call`, `long_put`, `bull_call_spread`,
`bear_put_spread`, `cash_secured_put`, `covered_call`), and the guard checks the limit against a fresh
chain and the maximum loss against your order limits. See `parse_option_order` in `src-tauri/backend/src/trading/guard.rs`.

## DayTrader brains

The DayTrader (Assistant → DayTrader) asks a brain about each stock on a timer. A brain answers
a snapshot with a decision (`src-tauri/backend/src/daytrader/brains.rs`); three ship with the app: Claude, simple trend rules, and
**My model**, which POSTs the snapshot to an address on this computer. A runnable example is
`examples/mymodel.py`.

Snapshot (version 1):

```json
{
  "version": 1, "time": "2026-12-21T15:30:00.000Z", "symbol": "AAPL", "currency": "USD", "price": 230.41,
  "position": { "shares": 4, "avgCost": 229.8, "unrealized": 2.44, "realized": 0 },
  "dayPnl": { "value": 2.44, "currency": "CHF", "lossStop": 200 },
  "limits": { "maxPositionValue": 2000, "tradesLeft": 5, "minutesToClose": 270, "intervalMin": 15 },
  "indicators": { "last": 230.41, "dayOpen": 228.1, "dayHigh": 231, "dayLow": 227.6, "changeFromOpenPct": 1.01,
                  "vwap": 229.7, "aboveVwap": true, "ema9": 230.1, "ema21": 229.5, "trend": "up",
                  "rsi14": 58.2, "atr14": 0.61, "bars": 78 },
  "bars": [["15:25", 230.1, 230.5, 230.0, 230.41, 0]],
  "barFormat": ["time UTC", "open", "high", "low", "close", "volume"],
  "recentDecisions": [{ "time": "15:15", "action": "buy", "quantity": 4, "limitPrice": 229.8, "outcome": "Sent: buy 4 at 229.8" }]
}
```

Answer: `{ "action": "buy" | "sell" | "hold", "quantity": 4, "limitPrice": 230.5, "reason": "…" }`.

Whatever the brain says, the risk gate decides what is sent: long only, the position limit per
stock, the order count per day, limits within 1% of the price, no buys near the close, one
working order per stock, then the order checks every order passes (paper account, your order
limits). The DayTrader closes its positions before the close and stops at the daily loss limit.
