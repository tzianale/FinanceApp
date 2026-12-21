import path from "path";
import { fileURLToPath } from "url";
import { app, BrowserWindow, dialog, ipcMain, Notification, safeStorage, session, shell } from "electron";
import AssistantHost from "./src/assistanthost.mjs";
import DayTrader from "./src/daytrader/session.mjs";
import { rulesBrain, httpBrain } from "./src/daytrader/brains.mjs";
import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { exportCsv } from "./src/csv.mjs";
import { describeFill } from "./src/summary.mjs";
import squirrelStartup from "electron-squirrel-startup";
import StockManager from "./src/stockmanager.mjs";
import AppTray from "./src/tray.mjs";
import Store from "electron-store";
import { safeStorageKeyStore } from "./src/keystore.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === "darwin";
const isDemo = process.env.FINANCEAPP_DEMO === "1";
const PAGES = new Set(["index.html", "portfolio.html", "discover.html", "options.html", "assistant.html", "daytrader.html", "settings.html", "about.html"]);
const ASSETS = path.join(__dirname, "assets");
const RENDERER = path.join(__dirname, "renderer");

/** True only for the app's own pages, by full path, not just file name. */
function isAppPage(url) {
  try {
    const target = new URL(url);
    if (target.protocol !== "file:") return false;
    const file = fileURLToPath(target);
    // Windows paths ignore case, and a file URL's drive letter may differ from __dirname's.
    const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    return PAGES.has(path.basename(file)) && same(path.dirname(file), RENDERER);
  } catch {
    return false;
  }
}
// Electron can register login items on Windows and macOS only.
const loginItemsSupported = process.platform === "win32" || isMac;

/**
 * Login item for "Start at login". On Windows, Squirrel installs each version
 * in its own folder, so point at Squirrel's launcher one folder up, which always
 * starts the newest version.
 */
function loginItem(openAtLogin) {
  if (process.platform !== "win32") return { openAtLogin };
  const exe = path.basename(process.execPath);
  return { openAtLogin, path: path.resolve(path.dirname(process.execPath), "..", exe), args: ["--hidden"] };
}

/** Started at login: stay in the tray instead of opening the window. */
function wasStartedAtLogin() {
  if (process.argv.includes("--hidden")) return true;
  return isMac && app.getLoginItemSettings().wasOpenedAtLogin === true;
}

let manager;
let assistant;
let daytrader;
let tray = null;
let mainWindow = null;
let quitting = false;

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload);
  }
}

/** Shows the window, creating it if it was closed. */
function openWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quit() {
  quitting = true;
  app.quit();
}

function createMainWindow() {
  const win = new BrowserWindow({
    title: "Firn AI",
    icon: path.join(ASSETS, "icon.png"),
    width: 1100,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: "#eef4fb",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenu(null);

  // Keep the window on the app's own pages; open web links in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  const guardNavigation = (event, url) => {
    if (isAppPage(url)) return;
    event.preventDefault();
    if (url.startsWith("https://")) shell.openExternal(url);
  };
  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);

  // With the tray on, closing the window hides it so prices and alerts keep running.
  win.on("close", (event) => {
    if (quitting || !tray || !manager.getAppPrefs().closeToTray) return;
    event.preventDefault();
    win.hide();
    showTrayHintOnce();
  });

  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  return win;
}

function showTrayHintOnce() {
  if (manager.getAppPrefs().trayHintShown || !Notification.isSupported()) return;
  manager.setAppPrefs({ trayHintShown: true });
  const where = isMac ? "menu bar" : "system tray";
  const hint = new Notification({
    title: "Firn AI is still running",
    body: `Prices and alerts keep updating. Open it again or quit from the ${where} icon.`,
  });
  hint.on("click", openWindow);
  hint.show();
}

/** Saves app preferences and applies the ones that need the OS. */
function setAppPrefs(changes) {
  const prefs = manager.setAppPrefs(changes);
  if (loginItemsSupported && "openAtLogin" in changes) {
    app.setLoginItemSettings(loginItem(prefs.openAtLogin));
  }
  tray?.refreshPrefs();
  broadcast("app-prefs", prefs);
  return prefs;
}

function notify({ title, body }) {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  notification.on("click", openWindow);
  notification.show();
}

function showAlert({ symbol, kind, threshold, price, currency, dayChange }) {
  if (!Notification.isSupported()) return;
  const money = (v) => `${v.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  const pct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
  const titles = {
    above: `${symbol} is above ${money(threshold)}`,
    below: `${symbol} is below ${money(threshold)}`,
    move: `${symbol} moved ${dayChange !== null ? pct(dayChange) : `${threshold}%`} today`,
    high52: `${symbol} hit a 52-week high`,
    low52: `${symbol} hit a 52-week low`,
  };
  const notification = new Notification({
    title: titles[kind] ?? `${symbol} alert`,
    body: `Now ${money(price)}${dayChange !== null && kind !== "move" ? `, ${pct(dayChange)} today` : ""}.`,
  });
  notification.on("click", openWindow);
  notification.show();
}

function registerIpc() {
  // Only the app's own pages, in a top-level frame, may call into the main process.
  const handle = (channel, listener) =>
    ipcMain.handle(channel, (event, ...args) => {
      const frame = event.senderFrame;
      if (!frame || frame.parent || !isAppPage(frame.url)) throw new Error("Blocked: not an app page.");
      return listener(event, ...args);
    });

  handle("get-state", () => ({
    stocks: manager.getStocks(),
    status: manager.status,
    settings: manager.getSettings(),
    appPrefs: manager.getAppPrefs(),
    loginItemsSupported,
  }));
  handle("set-app-prefs", (_event, changes) => setAppPrefs(changes));
  handle("add-stock", (_event, symbol) => manager.addStock(symbol));
  handle("remove-stock", (_event, symbol) => manager.removeStock(symbol));
  handle("update-settings", (_event, changes) => manager.updateSettings(changes));
  handle("get-portfolio", () => manager.getPortfolio());
  handle("export-csv", async (event, kind) => {
    const file = exportCsv(String(kind), manager.getPortfolio());
    if (!file) return { ok: false, error: "Nothing to export yet." };
    const owner = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePath } = await dialog.showSaveDialog(owner, {
      defaultPath: join(app.getPath("documents"), file.filename),
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    // A byte-order mark so Excel reads the file as UTF-8.
    await writeFile(filePath, "\uFEFF" + file.text, "utf8");
    return { ok: true, filePath };
  });
  handle("set-alert", (_event, symbol, alert) => manager.setAlert(symbol, alert));
  handle("get-history", (_event, symbol, range) => manager.getHistory(symbol, range));
  handle("search-symbols", (_event, query) => manager.searchSymbols(query));
  handle("get-option-chain", (_event, symbol, expiry) => manager.getOptionChain(symbol, expiry));
  handle("get-trading", () => manager.getTrading());
  handle("set-trading-limits", (_event, changes) => manager.setTradingLimits(changes));
  // Only the window's Send button reaches this; the assistant has no path to it.
  handle("confirm-proposal", (_event, id) => manager.confirmProposal(id));
  handle("decline-proposal", (_event, id) => manager.declineProposal(id));
  handle("cancel-proposal", (_event, id) => manager.cancelProposal(id));
  handle("assistant-state", () => assistant.state());
  handle("daytrader-state", () => daytrader.state());
  handle("daytrader-start", (_event, mandate) => daytrader.start(mandate && typeof mandate === "object" ? mandate : {}));
  handle("daytrader-stop", (_event, flatten) => daytrader.stop("Stopped by you.", { flatten: flatten !== false }));
  handle("daytrader-decide-now", () => daytrader.runCycle().then(() => ({ ok: true })));
  handle("scout-options", (_event, request) => assistant.scout(request && typeof request === "object" ? request : {}));
  handle("scout-propose", (_event, id) => assistant.proposeScoutPick(String(id)));
  handle("assistant-ask", (_event, question) => assistant.ask(question));
  handle("assistant-stop", () => assistant.stop());
  handle("assistant-reset", () => assistant.reset());
  handle("assistant-set-key", (_event, key) => assistant.setKey(key === null ? null : String(key)));
  handle("assistant-set-model", (_event, model) => assistant.setModel(String(model)));
  handle("scan-market", (_event, kind, market) => manager.scanMarket(String(kind), String(market)));
}

// The Windows installer launches the app while creating shortcuts.
// The app was called "Finance App" before; keep using that settings folder
// (watchlist, settings, API key, order history) when it exists.
const LEGACY_DATA = path.join(app.getPath("appData"), "Finance App");
if (existsSync(LEGACY_DATA)) app.setPath("userData", LEGACY_DATA);

if (squirrelStartup || !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", openWindow);

  app.whenReady().then(() => {
    // The pages need no camera, location, clipboard or other web permissions; notifications come from here.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    manager = new StockManager({ demo: isDemo, Store });
    manager.on("updated", (stocks) => {
      broadcast("stock-update", stocks);
      tray?.update({ stocks });
    });
    manager.on("status", (state) => {
      broadcast("status", state);
      tray?.update({ status: state });
    });
    manager.on("portfolio", (portfolio) => broadcast("portfolio-update", portfolio));
    manager.on("alert", showAlert);
    manager.on("fill", (trade) => {
      if (manager.getAppPrefs().notifyFills) notify(describeFill(trade));
    });
    manager.on("trading", (state) => {
      broadcast("trading-update", state);
      const p = state.change?.proposal;
      // A new ticket while the window is hidden: say so, and open it on click.
      // The DayTrader sends its own orders within its mandate; no ticket waits for you.
      const auto = p?.source?.name?.startsWith("DayTrader");
      if (state.change?.what === "proposed" && p && !auto && !BrowserWindow.getFocusedWindow()) {
        notify({ title: `Order ticket to review: ${p.side === "sell" ? "Sell" : "Buy"} ${p.quantity} ${p.symbol}`, body: `Proposed by ${p.source.name}. Nothing is sent until you confirm.` });
      }
    });
    manager.on("summary", (summary) => {
      if (manager.getAppPrefs().dailySummary) notify(summary);
    });
    assistant = new AssistantHost({
      storage: manager.storage,
      manager,
      keyStore: safeStorageKeyStore(safeStorage, manager.storage),
      send: (event) => broadcast("assistant-event", event),
    });
    daytrader = new DayTrader({
      manager,
      storage: manager.storage,
      marketHours: !manager.demo,
      brainFor: (mandate) => {
        if (mandate.brain === "rules") return rulesBrain;
        if (mandate.brain === "http") return httpBrain(mandate.url);
        return assistant.claudeBrain();
      },
    });
    daytrader.on("change", (state) => broadcast("daytrader-update", state));
    daytrader.on("stopped", ({ reason, review }) => {
      if (BrowserWindow.getFocusedWindow()) return;
      const pnl = `${review.pnlBase >= 0 ? "+" : ""}${review.pnlBase.toFixed(2)} ${review.baseCurrency ?? ""}`;
      notify({ title: `DayTrader stopped · ${pnl}`, body: reason });
    });
    registerIpc();
    manager.start();

    try {
      tray = new AppTray({
        assetsDir: ASSETS,
        onOpen: openWindow,
        onQuit: quit,
        getPrefs: () => manager.getAppPrefs(),
        setPrefs: setAppPrefs,
        loginItemsSupported,
      });
      tray.update({ stocks: manager.getStocks(), status: manager.status });
    } catch (error) {
      // Some Linux desktops have no tray; the app then works like a normal window app.
      console.warn("Tray unavailable:", error.message);
      tray = null;
    }

    if (!tray || !wasStartedAtLogin()) openWindow();

    app.on("activate", openWindow);
  });

  app.on("before-quit", () => {
    quitting = true;
    manager?.stop();
    tray?.destroy();
  });

  app.on("window-all-closed", () => {
    // Reached only when the window really closed (tray off, or quitting).
    if (!isMac || !tray) app.quit();
  });
}
