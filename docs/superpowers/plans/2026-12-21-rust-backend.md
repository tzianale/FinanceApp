# Rust backend (milestones 2–6) plan

**Goal:** every `window.api` call is handled in Rust; the Node sidecar and Node leave the Tauri build. Milestones 2–6 in TODO.md.

**Architecture:** a new crate `firn-backend` in `src-tauri/backend/` (no Tauri dependency, so `cargo test` runs on the host without WebKitGTK). It ports `src/` module by module with its tests. `Backend::start(config, emit)` returns a handle with `call(method, args) -> Result<Value, String>`, the same methods and events as `sidecar/server.mjs`. The shell calls it in process instead of over HTTP; routes.rs keeps the method table.

- State: `Manager` (watchlist, feed, portfolio, proposals) behind a std `Mutex`, never held across `.await`. Feeds run as tokio tasks and send `FeedEvent`s over a channel; one task applies them and emits app events.
- Events to the shell: `emit(channel, payload)`, the same channels as the sidecar (`stock-update`, `status`, `portfolio-update`, `trading-update`, `assistant-event`, `daytrader-update`, `app-prefs`, `notify`, `tray`).
- Storage: the same JSON files (`config.json`, `demo.json`) in the data folder, mode 0600, written atomically. Same keys as conf/electron-store, so the data carries over from milestone 1.
- IBKR: the `ibapi` crate (6.2, async). Claude: Anthropic's official Rust SDK (`anthropic` 0.3; streaming, tool use, structured outputs, mock transport for tests).
- Pages unchanged. JSON shapes match the Node backend (camelCase, nulls).

## Milestones

- [x] **M2 storage and simple parts:** storage, symbol, stock, history, sessions/timezone, portfolio, accountlog, activity, options, scanner, summary, trayformat, csv, notices; demo feed; feed trait; manager (watchlist, settings, prefs, history, search, scan, portfolio, chains). Tests ported.
- [x] **M3 trading:** guard and proposal book (tests first), scout maths, trading context in the manager.
- [x] **M4 IBKR feed:** `ibapi`-based feed with the same behaviour as `src/feeds/ibkr.mjs` (status, quotes with delayed fallback, bar polling, details, positions, P&L, account, activity, search, history, scanner, option chains, orders). Checked read-only against TWS paper.
- [x] **M5 Claude:** on the Rust SDK (streaming, tool use, JSON schema), assistant, assistant host, Options Scout ranking, DayTrader (indicators, mandate, brains, session).
- [x] **M6 switch:** shell uses the Rust backend; sidecar, its build step, Node SEA and `externalBin` removed; e2e (demo) passes; docs, README, TODO, measurements. Tauri replaces Electron on main: Electron files removed, release workflow on `v*` tags.

## Checks

- `cargo test -p firn-backend` (host) and `cargo test` in the `firn-dev` toolbox for the shell.
- `scripts/e2e.mjs` against the debug build in demo mode, and read-only against TWS paper (`FIRN_E2E_MODE=tws`).
