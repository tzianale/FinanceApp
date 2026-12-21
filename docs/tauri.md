# Firn AI on Tauri

Branch `tauri`. Goal: one Rust app on Tauri 2 with no Electron, Node or sidecar (milestones in [TODO.md](../TODO.md)). Milestone 1 is done: a Tauri shell runs the existing Node backend as a sidecar. Electron still builds and runs from `main` and from this branch.

## How it fits together

- **Pages** (`renderer/`): unchanged apart from `tauri-api.js`, which builds the same `window.api` as `preload.cjs` on Tauri's global API, and `connect-src ipc: http://ipc.localhost` in the CSP.
- **Rust** (`src-tauri/`): handles the window, navigation guard, tray, notifications, start at login, single instance, CSV save dialog, API key in the OS keychain, settings carry-over, and the sidecar's lifecycle.
  - The pages may call one command, `api(method, args)`. `routes.rs` sends each method either to Rust or to the sidecar.
- **Sidecar** (`sidecar/server.mjs`): main.js's handlers behind `127.0.0.1:<random port>`. The token is new for each launch and handed over on stdin. Events stream back as NDJSON, and Rust re-emits them as Tauri events. It is packaged as a Node single executable (`scripts/build-sidecar.mjs`).

## Build and run

```bash
# Linux: libwebkit2gtk-4.1-dev, libayatana-appindicator3-dev (or libappindicator-gtk3), librsvg2-dev
npm install
npm run build:sidecar          # needs an official Node build; set SEA_NODE=/path/to/node if yours links libnode.so (Fedora)
npx tauri build --bundles deb,appimage
FINANCEAPP_DEMO=1 src-tauri/target/release/firn
cargo test --manifest-path src-tauri/Cargo.toml
```

- Debug builds run the backend from source with `FIRN_SIDECAR=node`.
- End-to-end checks (Linux, WebDriver): start `tauri-driver`, then run `node scripts/e2e.mjs src-tauri/target/debug/firn <out dir>`. Use `XDG_CONFIG_HOME` for a throwaway config, `FINANCEAPP_DEMO=1`, and `FIRN_E2E_SAVE_PATH` for the CSV. `FIRN_E2E_MODE=tws` runs it read-only against TWS paper.
- Releases: push a `tauri-v*` tag (`.github/workflows/release-tauri.yml`). It builds deb and AppImage, msi and nsis, and dmg for arm64 and x64, and publishes a pre-release. `v*` tags still build Electron.

## Decisions

- **Path to all-Rust:** keep the sidecar for now and route every call through one table, so modules can be ported one at a time.
- **Pages:** they stay HTML/JS. "All Rust" means everything behind them.
- **Sidecar transport:** HTTP on 127.0.0.1 with a random port.
  - Every request needs `Bearer <token>`, compared in constant time; requests without it get 401.
  - A Host header other than `127.0.0.1:<port>` gets 403 (DNS-rebinding guard).
  - The token travels on stdin, not in argv.
  - The sidecar prints only the ready line on stdout; logs go to stderr.
  - It exits when stdin closes.
- **What the pages may do:** the capability grants only `api`, `event.listen` and `event.unlisten` to the `main` window. `api` also checks that the caller is an app page. No shell, fs, dialog, notification or opener permissions are granted to JS. `on_navigation` and `on_new_window` keep the window on the eight pages, and `https://` links open in the browser.
- **API key:**
  - It is kept in the OS keychain (keyring crate: service `ai.firn.desktop`, user `anthropic-api-key`). Node only holds it in memory and never writes it.
  - The old safeStorage key is not migrated. The user is asked once, by a notification and in the Assistant, Scout and DayTrader errors. The pages are unchanged.
  - Without a working keychain, `canStoreKey` is false.
- **Settings carry-over:** on first start, `config.json` and `demo.json` are copied from `<config>/Finance App` (or `Firn AI`) to `<config>/ai.firn.desktop`. The encrypted key is removed from the copy and `keyMoved` is set. The old folder is left untouched, so Electron keeps working.
- **Storage:** `conf` (the library electron-store is built on, same JSON format) in the folder Rust passes in, with mode 0600.
- **Backend crash:**
  - Rust restarts it at most 3 times in 5 minutes, with a notification.
  - A running DayTrader comes back stopped, because its running state isn't saved. Order tickets are saved and still wait for a click. The assistant conversation is lost.
  - Calls wait for the restart; after the third failure they fail with "Backend stopped; restart Firn AI."
- **Start at login:** tauri-plugin-autostart with `--hidden`, which now works on Linux too. On Linux the entry is `~/.config/autostart/Firn AI.desktop`.
- **Notifications:** the backend sends `notify` events. Rust shows them, and skips "only if unfocused" ones while the window has focus.
- **Tray:** the sidecar formats the lines (`trayformat.mjs`). Rust rebuilds the menu at most every 3 s, and only when its text changed.
- **Releases:** `tauri-v*` tags, published as pre-releases, so `v*` keeps building Electron until Tauri replaces it.

## Measured (Linux, demo mode, this machine)

| | Electron (main) | Tauri (milestone 1) |
|---|---|---|
| deb installer | 92.4 MiB | 45.0 MiB |
| AppImage / zip | 124 MiB zip | 137 MiB AppImage (includes WebKitGTK) |
| Installed size | 310 MB | 129 MB (shell 8 MB + Node sidecar 121 MB) + system WebKitGTK |
| Idle RAM after 60 s (PSS, whole process tree) | 481 MiB, 8 processes | 394 MiB, 4 processes: shell 93, WebKit web 149, WebKit network 26, sidecar 103 |
| Startup to the first `get-state` answered (median of 5) | 276 ms | 419 ms |

- **Startup is slower** because the page waits for Node to boot inside the sidecar.
- **Startup method:** launch to the first `get-state` answer, stamped by `FIRN_STARTUP_PROBE=1`.
- **RAM method:** sum of `Pss` from `/proc/<pid>/smaps_rollup` over the process tree.
- **Expected after the last milestone:** dropping the sidecar should save about 120 MB installed, about 100 MiB of RAM and most of the startup gap.

## Verified

- **Demo mode** (`scripts/e2e.mjs`, 24 checks): watchlist, live prices, add/remove, chart history (1D/1W/1M), alerts, portfolio, CSV export with BOM, Discover, option chain, Options Scout, the paper-only guard refusing an oversized ticket, a ticket waiting for a click, the assistant's moved-key message, the DayTrader starting, deciding, logging and stopping, Settings and app prefs, IBKR settings, start at login, single instance, and the tray menu (read over D-Bus).
- **Key round trip:** a key saved in Settings goes to the keychain, the bundled SDK reaches Anthropic (which rejects the fake key), and the key is restored from the keychain after a crash, then removed.
- **Security checks:** the pages can't call `set-key`, `shutdown` or any plugin, and the window doesn't leave the app pages.
- **Crash recovery:** killing the sidecar → restart, DayTrader stopped, state back.
- **Window:** closing it hides the app to the tray with the one-time hint, and `--hidden` starts without a window (real window-manager close via XWayland and wmctrl).
- **Notifications** captured on D-Bus: key moved, order ticket, DayTrader stopped, backend restarted, still running.
- **TWS paper** (read-only, client ID 27): connects live; prices, chart history, Discover scanner, portfolio and settings work.
- **Packaging:** the release AppImage runs on a host without WebKitGTK installed.

## Not working yet / not verified

- **Clicking a notification doesn't open the window.** The notification plugin reports no clicks on Linux; on macOS and Windows its click events aren't wired up yet.
- **Notification app name:** notifications from the debug build showed "firn" as the sender, not "Firn AI".
- **macOS and Windows** are configured (dmg, msi, nsis, SEA signing steps) but not built or run; the first `tauri-v*` tag will tell. On macOS the sidecar is ad-hoc signed; unsigned apps still need right-click → Open.
- **Not checked on TWS paper:**
  - option chain and Scout: the account has no OPRA subscription;
  - sending orders and the DayTrader: kept read-only on purpose;
  - portfolio numbers: the account had no positions.
- **Linux tray:** a left click shows the menu (an appindicator limit), so "Open Firn AI" is the first menu item.
- **Side by side:**
  - The Electron and Tauri debs both install `/usr/bin/firn`, so only one can be installed.
  - Both default to TWS client ID 17: run one at a time against TWS.
- **Old API key:** not recovered (by design); paste it once.

## Phase 2: moving the backend to Rust (evaluation)

Worth doing, in the order in TODO.md: each step removes code from the sidecar and the last one removes Node.

| Area | Size today | Rust plan | Risk |
|---|---|---|---|
| Storage, settings, carry-over | `datastorage.mjs` | serde + JSON in the same format; carry-over is already Rust | low |
| CSV, symbols, formatting, tray text, summaries | ~400 lines, well tested | plain Rust, port the tests | low |
| Demo feed | 400 lines | plain Rust; needed for e2e without TWS | low |
| Trading guard and proposals | 420 lines | plain Rust; port the tests first, then the code | medium: money |
| IBKR feed | 1,200 lines | [ibapi](https://crates.io/crates/ibapi) 6.2 (unofficial, async on tokio; market data, orders, account). Check scanner, option chains, historical bars and market-data-type fallback before committing; `@stoqey/ib` is the reference | high: most behaviour, needs TWS to test |
| Claude: assistant, Scout ranking, DayTrader brain | ~1,000 lines | [anthropic](https://crates.io/crates/anthropic) 0.3, Anthropic's official Rust SDK (public beta). Confirm streaming and tool use match what `assistant.mjs` uses; otherwise reqwest + SSE by hand | medium: beta API surface |
| DayTrader session, indicators, mandate | ~700 lines | plain Rust on tokio timers; port its tests | medium |

What it buys:

- no Node binary in the installer (about −120 MB installed, −40 MiB deb);
- one process less (about −100 MiB RAM);
- the backend starts with the window;
- everything is in one language you like working in.

What it costs:

- the tests have to be ported along with the code;
- the TWS client needs real-account testing, during US hours for the DayTrader.
