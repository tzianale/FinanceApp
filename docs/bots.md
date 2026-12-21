# Bots (planned)

Order tickets can come from more than Claude. A bot is anything that decides on trades: a rule set, a script, or a model of your own (it doesn't have to be an LLM).

Every source goes through the same path, so a bot gets no more power than Claude has:

```
bot  ──propose()──▶  guard (your limits)  ──▶  ticket  ──your click──▶  broker
```

- `ProposalBook.propose(source, order)` in `src/trading/proposals.mjs` is the only entry point.
  - `source`: `{ kind: "bot", name: "Momentum v1" }`
  - `order`: `{ symbol, side: "buy" | "sell", quantity, limitPrice, tif: "DAY" | "GTC", reason }`
- It returns `{ ok: true, proposal }` or `{ ok: false, error, problems }` with the checks that failed.
- Proposals wait for you on the Portfolio page and expire after 15 minutes. A bot can't confirm, send or cancel.
- Checks (`src/trading/guard.mjs`): paper account, limit order, value per order and per day, limit price close to the last price, no short selling, stock on your watchlist or in your portfolio.

Still to build: loading bots (for example a folder of scripts, or a local HTTP endpoint for external models), giving them market data, and per-bot limits.

## Option orders

A source can also propose an option order: `{ kind: "option", symbol, strategy, legs, quantity, limitPrice }`.
Only strategies with a known maximum loss are accepted (`long_call`, `long_put`, `bull_call_spread`,
`bear_put_spread`, `cash_secured_put`, `covered_call`), and the guard checks the limit against a fresh
chain and the maximum loss against your order limits. See `parseOptionOrder` in `src/trading/guard.mjs`.
