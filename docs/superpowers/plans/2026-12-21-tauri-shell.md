# Tauri Shell (Milestone 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Electron shell with Tauri 2 while the existing Node backend runs as an authenticated localhost sidecar, with every `window.api` call going through one Rust routing table.

**Architecture:** Rust (src-tauri/) owns the window, tray, notifications, autostart, single instance, save dialog, keychain and data carry-over. It spawns `firn-backend` (a Node SEA built from sidecar/server.mjs) and gives it a token over stdin. The pages call one command, `api(method, args)`, which Rust either handles or forwards to the sidecar over HTTP. Sidecar events stream back as NDJSON and are re-emitted as Tauri events.

**Tech Stack:** Tauri 2, tauri-plugin-{shell,notification,autostart,single-instance,dialog}, keyring, reqwest, opener, tokio; Node 22 SEA, esbuild, postject, conf.

**Spec:** docs/superpowers/specs/2026-12-21-tauri-shell-design.md

## Global Constraints

- Work on branch `tauri`; commit locally in small steps; never push; no Claude co-author lines.
- `npm test` keeps passing (129 existing tests plus the new ones).
- main.js, preload.cjs, forge.config.js keep working (Electron still runs from this branch).
- Pages change only by one `<script src="./tauri-api.js">` and `connect-src ipc: http://ipc.localhost` in the meta CSP.
- JS gets only `core:event:allow-listen`, `core:event:allow-unlisten`, and the app `api` command.
- The sidecar rejects any request without `Authorization: Bearer <token>` (401) or with a wrong Host header.
- The API key is never written to disk by Node; it lives in the OS keychain (service `ai.firn.desktop`, user `anthropic-api-key`).
- Identifier `ai.firn.desktop`; product name `Firn AI`; binary `firn`.

## Review Focus

1. Sidecar crash mid-session: calls fail cleanly, it restarts, and the DayTrader comes back stopped (Task 5: kill test).
2. A legacy config with a safeStorage `assistantKey` is copied without the key, with `keyMoved` set (Task 4: Rust test).
3. A request to the sidecar with a missing or wrong token, or a foreign Host header, gets a 401/403 (Task 2: tests).
4. Navigation to a non-app URL or a `window.open` call never loads in the window (Task 4: unit test of `is_app_page`).
5. Starting with `--hidden` when no tray is available still shows the window (Task 5: manual check, noted in docs/tauri.md).

---

### Task 1: Electron-free storage and key store

**Files:** Modify `src/datastorage.mjs`, `src/assistanthost.mjs`, `main.js`, `package.json`. Create `src/keystore.mjs`. Test: `test/datastorage.test.mjs`, `test/assistanthost.test.mjs`.

**Interfaces:**
- Produces: `new DataStorage(name = "config", { cwd } = {})`. Without `cwd` it uses electron-store (Electron); with `cwd` it uses `conf` (projectName "firn", `cwd`, `configName: name`, `configFileMode: 0o600`). Imports are dynamic so the sidecar never loads electron.
  - Simpler variant chosen: `DataStorage.create(name, { cwd })` is async, picks the backend and returns an instance; the constructor takes a ready `store`.
- Produces: `memoryKeyStore()` → `{ get(): string|null, set(key|null), available: true, protection: "keychain" }`. `safeStorageKeyStore(safeStorage, storage)` keeps the Electron behaviour.
- Produces: `new AssistantHost({ storage, manager, keyStore, send })`. `keyMoved` comes from `storage.getValue("keyMoved")`. The no-key errors use `KEY_MOVED_MESSAGE` while it is set; `setKey` with a key clears it.

- [ ] Tests: DataStorage round-trips the watchlist and appPrefs in a temporary dir, and the file mode is 0600. AssistantHost with a memoryKeyStore: `state().configured` false → `setKey("sk-ant-" + "x".repeat(30))` → true. With `keyMoved` set, `ask()` returns `KEY_MOVED_MESSAGE` and `setKey` clears it. A bad key is rejected.
- [ ] Run them: they fail. Implement. Run `npm test`: all pass. Run `npm run demo` briefly: Electron still starts.
- [ ] Commit.

### Task 2: Sidecar server

**Files:** Create `sidecar/server.mjs`, `sidecar/http.mjs` (auth + routing, no app imports), `sidecar/events.mjs` (notify/tray formatting moved from main.js). Test: `test/sidecar.test.mjs`.

**Interfaces:**
- stdin: the first line is JSON `{ token, dataDir, demo }`. stdout: exactly one line, `{"ready":true,"port":N}`. Logs go to stderr. The process exits when stdin ends.
- `createServer({ token, handlers, events })`. `POST /call {method,args}` → `{ok,value}|{ok:false,error}`. `GET /events` → NDJSON `{channel,payload}`.
- Methods: every channel from main.js `registerIpc()`, plus internal methods: `set-key(key|null)`, `csv-file(kind)` → `{filename,text}|null`, `get-app-prefs`.
- Events: the existing broadcast channels, plus `notify {title, body, onlyIfUnfocused}` and `tray {tooltip, title, lines, statusLabel}`.
- [ ] Tests (spawn `node sidecar/server.mjs` with demo and a temp dataDir): no token → 401; wrong token → 401; Host `evil.com` → 403; with the token, `get-state` returns stocks; an unknown method → `ok:false`; `/events` delivers a `status` event; closing stdin exits the process.
- [ ] Implement, `npm test`, commit.

### Task 3: Sidecar binary

**Files:** Create `scripts/build-sidecar.mjs`; modify `package.json` (`build:sidecar`, devDeps esbuild and postject); `.gitignore` gains `src-tauri/binaries/`, `src-tauri/target/`, `dist-sidecar/`.
- [ ] esbuild bundles `sidecar/server.mjs` to CJS (platform node, target node22). Then `node --experimental-sea-config`, copy `process.execPath`, inject the blob with postject (sentinel fuse `NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`; on macOS `--macho-segment-name NODE_SEA` plus codesign remove and ad-hoc sign), and write `src-tauri/binaries/firn-backend-<rustc --print host-tuple>[.exe]`.
- [ ] Verify: the binary answers the stdin handshake and `get-state` (re-run the Task 2 tests with `FIRN_SIDECAR_BIN` pointing at it). Commit.

### Task 4: Tauri app core

**Files:** `src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/main.json}`, `src-tauri/src/{main.rs,lib.rs,sidecar.rs,routes.rs,migrate.rs,keys.rs,pages.rs}`; `package.json` devDep `@tauri-apps/cli`.

**Interfaces:**
- `routes::route(method) -> Option<Route>` with `Route::{Sidecar, Rust}`. Unknown → error.
- `sidecar::Sidecar` with `call(method, args) -> Result<Value,String>`, plus an event channel and restart.
- `migrate::carry_over(new_dir, app_data_dir) -> Result<bool>`.
- `keys::{get, set}` via keyring.
- `pages::is_app_page(url) -> bool`.
- [ ] Rust tests: `carry_over` copies config.json and demo.json, strips `values.assistantKey`, sets `values.keyMoved` only when a key existed, prefers "Finance App" over "Firn AI", and does nothing when the new config exists. `is_app_page` accepts `tauri://localhost/index.html` and `http://tauri.localhost/settings.html` and rejects `https://x.com`, `file:///…` and unknown pages. Every routes test channel from preload.cjs resolves.
- [ ] Implement; `cargo test`; `cargo build` in the toolbox. Commit.

### Task 5: Desktop integration

**Files:** `src-tauri/src/{tray.rs,notify.rs,lib.rs}`.
- [ ] Tray menu from `tray` events, throttled to 3 s and rebuilt only on change. Close to tray with a one-time hint. Autostart with `--hidden`. Single instance focuses the window. Save dialog plus BOM write for `export-csv`. `set-app-prefs` applies autostart and refreshes the tray. Notifications respect `onlyIfUnfocused`. Sidecar restart: at most 3 in 5 minutes, with a notification. The `keyMoved` notification shows once.
- [ ] Verify by hand and by WebDriver (Task 7). Kill the sidecar with `kill` while running: the app recovers and the DayTrader is stopped. Commit.

### Task 6: Page shim and CSP

**Files:** Create `renderer/tauri-api.js`; modify the 8 `renderer/*.html`.
- [ ] The shim reproduces the `preload.cjs` shape exactly. Each `on*` uses `listen(channel, e => cb(e.payload))`; `daytrader.onUpdate` returns an unlisten function.
- [ ] The script tag goes before the page scripts; the CSP adds `connect-src ipc: http://ipc.localhost`. Electron ignores the shim when `window.api` already exists (the shim returns early). Commit.

### Task 7: Build, verify, measure, release, docs

- [ ] `npx tauri build --bundles deb,appimage` in the toolbox. Install webkit2gtk-driver and tauri-driver, and run `scripts/e2e.mjs` (raw WebDriver over fetch) in demo mode. It visits every page and checks: watchlist prices change, a chart draws, portfolio rows, Discover lists, the option chain, Scout runs, assistant setup is shown, DayTrader starts/stops with log lines, Settings saves, and an oversized order ticket is refused by the guard. CSV export, tray and notifications are checked by hand with a screenshot. TWS paper only if port 7497 is open.
- [ ] Measure Electron (main, `npm run make`) against Tauri: installer size, idle PSS of the process tree at 60 s, startup to the first `get-state` (median of 5).
- [ ] `.github/workflows/release-tauri.yml` on `tauri-v*`. docs/tauri.md (decisions, measurements, not working, Phase 2 evaluation). A short README section. Commit each.
