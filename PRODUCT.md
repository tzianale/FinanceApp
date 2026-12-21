# Product

<!-- impeccable:product-schema 1 -->

> Written without an interview: the owner asked to work without questions.
> Facts come from the codebase and the owner's requests in the build session;
> lines marked *(inferred)* are assumptions to confirm.

## Platform

web

(Rust desktop app on Tauri 2 for Windows, macOS and Linux; the UI is HTML/CSS in the system web view.)

## Users

The owner: an Interactive Brokers account holder following a handful of US and Swiss stocks. *(inferred)* Uses it alongside work during European hours, glancing at prices and the portfolio a few times a day rather than trading actively. Secondary audience: people visiting the public GitHub repo, who judge the project from its screenshots and may run the demo.

## Product Purpose

A personal desktop window onto an IBKR account: a watchlist with live prices, historical charts, price alerts, and the portfolio with balances and profit/loss. Success is a quick, trustworthy read of "how are my stocks and my account doing right now" without opening TWS.

## Positioning

A calm, read-only companion to TWS: it shows what matters from the account and never places orders, so it can stay open all day and run in the tray. Swiss-market aware (SIX listings, CHF positions) alongside US stocks.

## Operating Context

- Requires TWS or IB Gateway running locally with the API enabled (Read-Only API recommended).
- Prices may be real-time or 15-minute delayed depending on the account's market data subscriptions; delayed data must always be marked.
- Mixed currencies (USD, CHF, others) are common; totals are per currency, never silently converted.
- Lives in the system tray; alerts arrive as desktop notifications.
- Demo mode with simulated data exists for people without an account and for screenshots.

## Capabilities and Constraints

- Watchlist with live/delayed prices, day change, sparkline, symbol search (IBKR), alerts.
- Chart dialog: 1D–5Y history, crosshair, bid/ask, day and 52-week range, dividends.
- Portfolio: account net liquidation, today's P/L, cash, buying power; positions with unrealized P/L.
- Settings: TWS host/port/client ID; tray and start-at-login preferences.
- Strict CSP (no inline scripts or style attributes in HTML); no network fonts or CDNs; assets must be bundled.
- Read-only by design: no order entry.

## Brand Commitments

- Name: Firn AI (formerly Finance App). Existing chart-arrow app icon in `assets/` (may be redrawn to match a new identity).
- The owner judged the previous look (blue gradient, glassy white cards) as "screaming AI" and asked for a distinctive identity. *(binding)*

## Evidence on Hand

- Demo data is synthetic and labelled "Demo data" in the UI; no real performance claims anywhere.
- Screenshots in `docs/` are from demo mode.

## Product Principles

1. Trust first: every number says where it comes from, how fresh it is, and in which currency.
2. Glanceable: the state of the watchlist and account reads in one look.
3. Read-only and calm: nothing in the interface invites impulsive action.
4. Honest about limits: missing permissions, delayed data and disconnections are explained plainly.

## Accessibility & Inclusion

WCAG AA contrast; full keyboard operation (search combobox, chart crosshair, dialogs); gains and losses never conveyed by colour alone (signs and words accompany red/green). *(inferred standard)*
