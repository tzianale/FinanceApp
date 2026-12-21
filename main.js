import path from "path";
import { fileURLToPath } from "url";
import { app, BrowserWindow, ipcMain, Notification, shell } from "electron";
import squirrelStartup from "electron-squirrel-startup";
import StockManager from "./src/stockmanager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === "darwin";
const isDemo = process.env.FINANCEAPP_DEMO === "1";
const PAGES = new Set(["index.html", "portfolio.html", "settings.html", "about.html"]);

let manager;

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload);
  }
}

function createMainWindow() {
  const win = new BrowserWindow({
    title: "Finance App",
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
  win.webContents.on("will-navigate", (event, url) => {
    const target = new URL(url);
    const page = path.basename(target.pathname);
    if (target.protocol !== "file:" || !PAGES.has(page)) {
      event.preventDefault();
      if (target.protocol === "https:") shell.openExternal(url);
    }
  });

  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  return win;
}

function showAlert({ symbol, kind, threshold, price, currency }) {
  if (!Notification.isSupported()) return;
  const money = (v) => `${v.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  const notification = new Notification({
    title: `${symbol} is ${kind} ${money(threshold)}`,
    body: `Now ${money(price)}.`,
  });
  notification.on("click", () => {
    const [win] = BrowserWindow.getAllWindows();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  notification.show();
}

function registerIpc() {
  ipcMain.handle("get-state", () => ({
    stocks: manager.getStocks(),
    status: manager.status,
    settings: manager.getSettings(),
  }));
  ipcMain.handle("add-stock", (_event, symbol) => manager.addStock(symbol));
  ipcMain.handle("remove-stock", (_event, symbol) => manager.removeStock(symbol));
  ipcMain.handle("update-settings", (_event, changes) => manager.updateSettings(changes));
  ipcMain.handle("get-portfolio", () => manager.getPortfolio());
  ipcMain.handle("set-alert", (_event, symbol, alert) => manager.setAlert(symbol, alert));
}

// The Windows installer launches the app while creating shortcuts.
if (squirrelStartup || !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    manager = new StockManager({ demo: isDemo });
    manager.on("updated", (stocks) => broadcast("stock-update", stocks));
    manager.on("status", (state) => broadcast("status", state));
    manager.on("portfolio", (portfolio) => broadcast("portfolio-update", portfolio));
    manager.on("alert", showAlert);
    registerIpc();
    manager.start();
    createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on("before-quit", () => manager?.stop());

  app.on("window-all-closed", () => {
    if (!isMac) app.quit();
  });
}
