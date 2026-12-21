# Firn AI on Tauri

Firn AI is one Rust app on Tauri 2: no Electron, no Node, no sidecar. The pages stay HTML/JS.

## How it fits together

- **Pages** (`renderer/`): `tauri-api.js` builds `window.api` on Tauri's global API. The CSP allows `connect-src ipc: http://ipc.localhost`.
- **Shell** (`src-tauri/src`): the window, navigation guard, tray, notifications, start at login, single instance, CSV save dialog, API key in the OS keychain, and the settings carry-over.
  - The pages may call one command, `api(method, args)`. `routes.rs` decides whether the shell handles a method or passes it to the backend.
- **Backend** (`src-tauri/backend`, crate `firn-backend`, no Tauri dependency):
  - `Backend::call(method, args)` with the pages' method names; events on named channels (`stock-update`, `status`, `portfolio-update`, `trading-update`, `assistant-event`, `daytrader-update`, `app-prefs`, `notify`, `tray`).
  - `manager.rs` holds the watchlist, alerts, portfolio, history, scans, option chains and the trading context.
  - `feed/ibkr.rs` uses the TWS API through [ibapi](https://crates.io/crates/ibapi) 6.2.
  - `feed/demo.rs` simulates prices for demo mode.
  - `trading/`: the paper-only guard and the proposal book.
  - `claude/`: the assistant, the Scout ranking and the key host, on Anthropic's Rust SDK.
  - `daytrader/`: indicators, mandate and risk gate, brains, session.

## Build and run

```bash
# Linux: libwebkit2gtk-4.1-dev, libayatana-appindicator3-dev (or libappindicator-gtk3), librsvg2-dev
cd src-tauri
FINANCEAPP_DEMO=1 cargo run
cargo test --workspace                  # backend tests run without WebKitGTK: cargo test -p firn-backend
cargo install tauri-cli --locked
cargo tauri build --bundles deb,appimage
```

- `renderer/output.css` is committed. After changing classes, rebuild it with `scripts/css.sh` (`--watch` to keep rebuilding). It downloads Tailwind's standalone binary once into `.tools/` and checks its hash. CI checks that the committed file is current.
- **Page tests:** `cargo test -p firn-pages` runs the pages' own scripts (`markets.js`, `chartmath.js`, `markdown.js`) in [Boa](https://crates.io/crates/boa_engine), a JavaScript engine in Rust. Boa has no time zones, so the harness supplies `Intl.DateTimeFormat` from chrono-tz.
- **End-to-end checks** (Linux; needs `tauri-driver` and `WebKitWebDriver`): `cargo build && cargo run -p firn-e2e -- target/debug/firn <out>`.
  - It starts tauri-driver itself, with a throwaway config folder in `<out>`, so your own settings are never touched. Screenshots and `results.json` go to `<out>`.
  - `FIRN_E2E_MODE=tws` runs it read-only against TWS paper on 7497, with client ID 27 and a watchlist of its own.
  - The keychain is the real one: with a key already saved, the key checks are skipped.
- **TWS check of the feed alone:** `FIRN_TWS_TEST=127.0.0.1:7497 cargo test -p firn-backend tws -- --ignored --nocapture` (client ID 27, read-only).
- **Releases:** push a `v*` tag (`.github/workflows/release.yml`). It builds deb and AppImage, msi and nsis, and dmg for arm64 and x64.

## Decisions

- **Pages:** they stay HTML/JS. "All Rust" means everything behind them.
- **Backend in-process:** state sits behind std mutexes that are never held across an `.await`. Feeds send events over a channel to one pump task. Listeners are called after the locks are released.
- **JSON shapes:** the backend returns exactly what the Node backend did (camelCase, `null` where it had `null`), so the pages are unchanged.
- **Claude:** Anthropic's official Rust SDK (beta).
  - The assistant streams each turn with eager tool-input streaming and checks every tool input before running it.
  - All tool results go back in one message.
  - Opus 5.5 and Sonnet 5.5 requests opt into server-side fallbacks. Blocks from a model that declined are dropped from the history.
  - The Scout and the DayTrader's Claude brain use structured outputs.
- **What the pages may do:** the capability grants only `api`, `event.listen` and `event.unlisten` to the `main` window. `api` also checks that the caller is an app page. `on_navigation` and `on_new_window` keep the window on the app pages; `https://` links open in the browser.
- **API key:** kept in the OS keychain (service `ai.firn.desktop`, user `anthropic-api-key`). The shell hands it to the backend, which only keeps it in memory. Without a working keychain, `canStoreKey` is false.
- **Settings carry-over:** on first start, `config.json` and `demo.json` are copied from `<config>/Finance App` (or `Firn AI`) to `<config>/ai.firn.desktop`. The encrypted Electron key is removed from the copy and `keyMoved` is set, so the user is asked for the key once.
- **Storage:** the electron-store JSON format (tab indent, `values.*`), written atomically with mode 0600.
- **Start at login:** tauri-plugin-autostart with `--hidden`. On Linux the entry is `~/.config/autostart/Firn AI.desktop`.
- **Tray:** the backend formats the lines; the shell rebuilds the menu at most every 3 s, and only when its text changed.

## Measured (Linux, demo mode, this machine)

| | Electron | Tauri + Node sidecar (milestone 1) | All Rust |
|---|---|---|---|
| deb installer | 92.4 MiB | 45.0 MiB | 6.7 MiB |
| AppImage / zip | 124 MiB zip | 137 MiB AppImage | 103 MiB AppImage (includes WebKitGTK) |
| Installed size | 310 MB | 129 MB + system WebKitGTK | 19 MB + system WebKitGTK |
| Idle RAM after 60 s (PSS, process tree) | 481 MiB, 8 processes | 394 MiB, 4 processes | 299 MiB, 3 processes: app 111, WebKit web 160, WebKit network 27 |
| Startup to the first `get-state` answered (median of 5) | 276 ms | 419 ms | 407 ms |

- **Startup method:** launch to the first `get-state` answer, stamped by `FIRN_STARTUP_PROBE=1`.
- **Startup:** it barely changed, because the time goes to WebKit loading the page, not to the backend.
- **RAM method:** sum of `Pss` from `/proc/<pid>/smaps_rollup` over the process tree.

## Verified

- **Tests:** 87 backend tests (`cargo test -p firn-backend`), ported from the Node tests, 8 shell tests and 10 page-script tests (`firn-pages`).
  - Backend: storage, symbols, stocks, history, portfolio, activity, options, scanner, summaries, CSV, the paper-only guard and proposal book, Scout maths, the demo feed, the manager end to end, the assistant (request shape, tool loop, errors, refusals) on the SDK's mock, the Scout ranking, the key host, the DayTrader (gate, fills, P&L, loss stop, failing brain, live account refused), the brains and the facade.
- **Demo mode end to end** (`firn-e2e`, 23 checks): watchlist, live prices, add/remove, chart history, alerts, portfolio, CSV export with BOM, Discover, option chain, Options Scout, the paper-only guard refusing an oversized ticket, a ticket waiting for a click, the moved-key message, the key round trip through the keychain to Anthropic, the tray menu, the DayTrader starting, deciding, logging and stopping, Settings and app prefs, IBKR settings, the security checks, start at login, single instance, removing the key.
- **TWS paper** (read-only, client ID 27):
  - The e2e passes 22 of 22 checks: it connects live, with prices, chart history, Discover, portfolio, alerts, settings and tray.
  - The feed's own test sees delayed quotes for AAPL and SIX:NESN, account data, details, 1M history, search and the scanner.

## Not working yet / not verified

- **On TWS paper:**
  - option chain and Scout: the account has no OPRA subscription, so both show the subscription message;
  - sending orders and the DayTrader: kept read-only on purpose;
  - portfolio numbers: the account had no positions.
- **Claude with a real key:** the assistant, Scout ranking and the DayTrader's Claude brain were tested against the SDK's mock and reached Anthropic with a fake key, not with a real one.
- **macOS and Windows:** configured, but not built or run; the first `v*` tag will tell. Unsigned apps need right-click → Open on macOS.
- **Clicking a notification doesn't open the window.** On Linux the plugin reports no clicks; on macOS and Windows its click events aren't wired up.
- **Linux tray:** a left click shows the menu (an appindicator limit), so "Open Firn AI" is the first item.
- **Old API key:** not recovered (by design); paste it once.
