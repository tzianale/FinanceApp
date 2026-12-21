# Milestone 1: Tauri shell with a temporary Node sidecar

## Intent

The goal is a Firn AI written entirely in Rust on Tauri 2, with no Electron, no Node and no sidecar. The owner likes Rust and wants Electron gone. Milestone 1 replaces Electron with a Tauri shell and leaves the existing Node backend running behind it as a sidecar. Later milestones (TODO.md) port the backend one module at a time and then delete the sidecar. This milestone has to make those ports cheap: each `window.api` call goes through one routing table in Rust, so porting a module means writing a Rust handler and changing that module's route.

## Goals

- A Tauri 2 app on the `tauri` branch with every feature on the must-keep list working: watchlist with live and bar prices, charts, portfolio, Discover, the Options page and Scout, assistant chat with order tickets, DayTrader start/stop/log, tray, notifications, CSV export, Settings, the paper-only order guard and demo mode. Each is checked in demo mode, and against TWS paper when it is running.
- Linux deb and AppImage built and run on this machine. Windows (msi, nsis) and macOS (dmg) configured. The GitHub release workflow updated.
- Settings, watchlist, order proposals and the DayTrader log carried over from the old electron-store files on first start.
- The Claude API key kept in the OS keychain (keyring crate). The old key is not migrated: the user is asked for it once, with a clear message.
- Before/after measurements: installer size, idle RAM, startup time.
- docs/tauri.md lists the decisions and anything not working. The README gets a concise update.
- `npm test` (129 tests) keeps passing. Electron stays buildable on main.

## Non-goals

- Porting any backend logic to Rust (milestones 2–6).
- Changing the pages beyond the shim and their CSP line.
- An updater, code signing, or recovering the old safeStorage key.

## Anti-goals

- Weakening security compared with Electron. Specifically: a page that is not the app's own page reaching the backend; any local process reaching the sidecar without the token; the JS getting shell, fs or other plugin permissions it doesn't need; the API key written to disk in plain text.
- A sidecar boundary so tangled that later ports require redesign.

## Approaches considered

- **A. Tauri shell + Node sidecar, port later.** The fastest way to drop Electron, but nothing prepares the later ports.
- **B. Rewrite the backend in Rust now.** Gets to the goal soonest, but means a 5,700-line rewrite plus porting the tests, with a quiet-breakage risk in the order guard and the DayTrader.
- **C. Sidecar built to shrink (chosen).** Same as A, plus Rust owns the shell and the keychain and a single routing table. Picked because it removes Electron now without breaking anything, and every later step is a contained Rust port.

UI: the HTML/JS pages stay (the owner didn't pick an option; the builder's call). "All Rust" refers to everything behind the pages.

## Design

### Layout

```
src-tauri/            Rust app (Cargo.toml, tauri.conf.json, capabilities/, src/)
  binaries/           firn-backend-<target-triple>  (built, git-ignored)
sidecar/server.mjs    Node entry replacing main.js's IPC
scripts/build-sidecar.mjs   bundle (esbuild, CJS) + Node SEA + rename to target triple
renderer/tauri-api.js window.api shim
```

`main.js`, `preload.cjs` and `forge.config.js` stay as they are, so the branch can still run Electron for comparison until Tauri is proven.

### Sidecar process and authentication

- Rust creates 32 random bytes for the token (hex) on each launch and spawns the sidecar through tauri-plugin-shell's `sidecar()`, called from Rust only.
- The token, data directory, demo flag and ports go to the sidecar as one JSON line on **stdin**, not in argv (argv is visible to other users through `ps`).
- The sidecar listens on `127.0.0.1:0` (a random port) and prints `{"ready":true,"port":N}` on stdout. No other output goes to stdout: `console.log` is redirected to stderr.
- HTTP API: `POST /call` with body `{method, args}` returns `{ok:true,value}` or `{ok:false,error}`. `GET /events` is an NDJSON stream of `{channel,payload}`. Every request needs `Authorization: Bearer <token>`, compared in constant time; anything without it gets a 401 with no body. A Host header other than `127.0.0.1:<port>` is rejected (DNS-rebinding guard). Only one events stream at a time.
- The sidecar exits when its stdin closes (the parent died) and on `SIGTERM`. Rust kills it on app exit.

### Rust side

- A single command, `api(method: String, args: Vec<Value>)`. It is the only app command, restricted with `AppManifest::commands(&["api"])` and granted to the `main` window by the capability. A routing table maps each method to `Rust(handler)` or `Sidecar`. Unknown methods are rejected. The method names are the existing IPC channels (`get-state`, `add-stock`, …).
- Methods handled in Rust in M1: `export-csv` (asks the sidecar for `{filename,text}`, shows the save dialog with `blocking_save_file` off the main thread, writes with a BOM), `set-app-prefs` (forwards, then applies autostart and refreshes the tray), the assistant key methods (keyring), plus `get-state` augmentation (`loginItemsSupported: true`).
- Event pump: a task reads `/events` and either re-emits each line as a Tauri event to the `main` window, using the same channel name, or handles it in Rust (`notify`, `tray`).
- Window: built in `setup` with `on_navigation`, which allows only the app's own pages (the eight names in `PAGES`) on the app origin. `https://` links open in the default browser through the opener crate, called from Rust; everything else is blocked. `on_new_window` denies the request and opens `https://` links externally.
- Close to tray: on `CloseRequested`, if `closeToTray` is on and the tray exists, hide the window and show the one-time hint notification.
- Tray: a Rust `TrayIconBuilder` and menu. The sidecar sends a `tray` event with the formatted lines from `trayformat.mjs` (`{tooltip, title, lines, statusLabel}`). Rust rebuilds the menu at most every 3 s, and only when the content changed (the same rule as `src/tray.mjs`). The checkboxes call `set-app-prefs`. If no tray is available, the app works as a normal window app.
- Notifications: the sidecar sends `notify` events `{title, body, onlyIfUnfocused}`. Rust checks window focus and shows them with tauri-plugin-notification. Clicking a notification to open the window needs checking per platform; if it doesn't work, docs/tauri.md says so.
- Autostart: tauri-plugin-autostart with `--hidden`. It now works on Linux too, so `loginItemsSupported` is true everywhere. When started with `--hidden` and a tray exists, the window starts hidden.
- Single instance: tauri-plugin-single-instance, registered first; a second launch shows and focuses the window.
- Demo: `FINANCEAPP_DEMO=1` is read by Rust and passed on to the sidecar.

### Pages

- `renderer/tauri-api.js` builds the same `window.api` shape as `preload.cjs` from `window.__TAURI__.core.invoke('api', …)` and `window.__TAURI__.event.listen`, using `withGlobalTauri` because there is no bundler. `daytrader.onUpdate` returns an unsubscribe function, like the preload does.
- Each page gets one `<script src="./tauri-api.js">` before its own scripts. Each page's meta CSP gains `connect-src ipc: http://ipc.localhost` (Tauri's IPC transport), and `tauri.conf.json` carries the same strict CSP. `script-src 'self'` is unchanged.
- Capability for `main`: only `core:event:allow-listen`, `core:event:allow-unlisten` and the app's `api` command. No shell, fs, dialog, notification or opener permissions for JS.

### Backend changes in Node (small)

- `DataStorage`: electron-store is swapped for `conf` (the library electron-store is built on, with the same JSON format), with `cwd` set to the data directory Rust passes in. Mode 0600 is kept.
- `AssistantHost`: `safeStorage` is replaced by a `keyStore` interface `{ get(), set(key|null), available, protection }`. In the sidecar it is backed by an in-memory key that Rust provides: Rust reads the keychain at startup and on `assistant-set-key`, and sends an internal `set-key` call. The key is never written by Node. An Electron adapter over safeStorage keeps main.js working. New unit tests cover DataStorage on `conf`, AssistantHost with a fake keyStore, and the server's token check.
- `sidecar/server.mjs` wires up StockManager, AssistantHost and DayTrader exactly as main.js does, and turns main.js's notification and tray logic into `notify` and `tray` events.

### Data carry-over

- New data directory: Tauri's app config dir for identifier `ai.firn.desktop`.
- On first start (no `config.json` in the new directory), Rust copies `config.json` and `demo.json` from the Electron userData folder: `<appData>/Finance App` if it exists, otherwise `<appData>/Firn AI`. It removes `values.assistantKey` and, only if a key was there, sets `values.keyMoved = true`, which the Assistant and Settings pages surface as: "Firn AI moved to a new engine and can't read your saved API key. Paste it once more; it's now kept in your system keychain." The old folder is left untouched, so the Electron build keeps working.
- If the keychain is unavailable (for example Linux without a Secret Service), `canStoreKey` is false and the existing UI message applies.
- *Builder's call (keeps the pages untouched):* no page code reads `keyMoved`. Instead the message reaches the user in two places the pages already show. First, a one-time notification at the first start. Second, while `keyMoved` is set and no key exists, the errors `assistant.ask`, `scout` and the Claude DayTrader brain already return use the "moved" text in place of the generic "add your key" one. A successful `set-key` clears `keyMoved`. The Settings wording "encrypted with your system keychain" stays true. `keyProtection` is always `keychain`.

### Sidecar crash (builder's call)

- If the sidecar exits unexpectedly, Rust restarts it with a new token and port, at most 3 times in 5 minutes. On restart it re-runs the keychain hand-off and reconnects the event pump. While the sidecar is down, `api` calls fail with "Backend restarting…". After the third failure, the app shows a notification and keeps failing calls with "Backend stopped; restart Firn AI".
- A DayTrader that was running comes back **stopped**. Its running state isn't persisted (only its log, mandate and review are), so it never resumes on its own. The restart notification says so. Order tickets are persisted and come back pending, and nothing is sent without a click, as before. The assistant conversation is lost.

### Electron and Tauri side by side (builder's call)

- They use separate data folders and separate instance locks, and both default to TWS clientId 17. That is accepted and documented in docs/tauri.md: run one build at a time against TWS. Measurements and checks run one build at a time. No guard is added because Electron leaves after milestone 6.

### Build and release

- Bundle targets: `deb`, `appimage`, `msi`, `nsis`, `dmg`. `externalBin: ["binaries/firn-backend"]`.
- Sidecar build: esbuild bundles `sidecar/server.mjs` to one CJS file, which is injected into the platform's Node with postject (SEA); on macOS, codesign is removed and re-applied ad hoc. The output is named with the target triple.
- Local Linux builds run in a Fedora toolbox with the WebKitGTK and appindicator dev packages, because the host lacks them and there is no sudo.
- Release workflow: a matrix over ubuntu-22.04, windows-latest and macos-latest (arm64 and x64). Each job runs `npm ci`, `npm test`, builds the sidecar, then `npx tauri build`, and uploads the deb, AppImage, msi, nsis exe and dmg. The publish job is unchanged apart from the file patterns. A `v*` tag on main still builds Electron until Tauri replaces it; the Tauri workflow runs on `tauri-v*` tags meanwhile.

### Measurements

- Electron baseline from main (`npm run make`, the deb) and the Tauri build, on this machine, in demo mode:
  - installer size (deb and AppImage, compared with the Electron deb and zip)
  - idle RAM: total PSS of the whole process tree, 60 s after launch
  - startup time: launch until the first `get-state` is answered, logged with a timestamp, median of 5 runs
- Recorded in docs/tauri.md.

## Left to the builder

- Exact crate versions; how the HTTP client in Rust is built (reqwest or hyper).
- The shape of the routing table.
- Whether `export-csv`'s file content comes from a separate internal sidecar method.
- How to verify the GUI on this machine (toolbox GUI passthrough or the AppImage).
