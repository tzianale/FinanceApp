/**
 * Firn AI backend, run by the Tauri shell as a sidecar. Replaces main.js's IPC:
 * the same handlers, reached over an authenticated localhost HTTP API.
 *
 * stdin, first line: {"token", "dataDir", "demo", "keychain"} (keychain: whether the OS keychain works); the process exits when stdin closes.
 * stdout: exactly one line, {"ready": true, "port": N}. Logs go to stderr.
 */
import { createInterface } from "node:readline";
import StockManager from "../src/stockmanager.mjs";
import AssistantHost from "../src/assistanthost.mjs";
import DayTrader from "../src/daytrader/session.mjs";
import { rulesBrain, httpBrain } from "../src/daytrader/brains.mjs";
import { fileStore } from "../src/datastorage.mjs";
import { memoryKeyStore } from "../src/keystore.mjs";
import { exportCsv } from "../src/csv.mjs";
import { menuStockLines, tooltip, menuBarTitle, STATUS_LABELS } from "../src/trayformat.mjs";
import { createServer } from "./http.mjs";
import { alertNotice, fillNotice, proposalNotice, daytraderStoppedNotice } from "./notices.mjs";

// stdout carries only the ready line.
const toStderr = (...args) => console.error(...args);
console.log = console.info = console.debug = toStderr;

// FIRN_STARTUP_PROBE=1: stderr gets the time the first get-state was answered (startup measurement).
let startupProbed = !process.env.FIRN_STARTUP_PROBE;
function startupProbe() {
  if (startupProbed) return;
  startupProbed = true;
  process.stderr.write(`startup-probe ${Date.now()}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

// Async in a function, not at the top level: the packaged build is CommonJS.
async function main() {
  const config = await readConfig();
  const keyStore = memoryKeyStore(null, { available: config.keychain });
  const manager = new StockManager({ demo: config.demo, Store: fileStore(config.dataDir) });
  const server = createServer({ token: config.token, call });
  const emit = server.emit;
  const notify = (notice, onlyIfUnfocused = false) => notice && emit("notify", { ...notice, onlyIfUnfocused });
  const trayState = () => {
    const statusLabel = STATUS_LABELS[manager.status] ?? "";
    const stocks = manager.getStocks();
    return { tooltip: tooltip(stocks, statusLabel), title: menuBarTitle(stocks), lines: menuStockLines(stocks), statusLabel, prefs: manager.getAppPrefs() };
  };

  manager.on("updated", (stocks) => {
    emit("stock-update", stocks);
    emit("tray", trayState());
  });
  manager.on("status", (state) => {
    emit("status", state);
    emit("tray", trayState());
  });
  manager.on("portfolio", (portfolio) => emit("portfolio-update", portfolio));
  manager.on("alert", (alert) => notify(alertNotice(alert)));
  manager.on("fill", (trade) => {
    if (manager.getAppPrefs().notifyFills) notify(fillNotice(trade));
  });
  manager.on("trading", (state) => {
    emit("trading-update", state);
    notify(proposalNotice(state), true);
  });
  manager.on("summary", (summary) => {
    if (manager.getAppPrefs().dailySummary) notify(summary);
  });

  const assistant = new AssistantHost({ storage: manager.storage, manager, keyStore, send: (event) => emit("assistant-event", event) });
  const daytrader = new DayTrader({
    manager,
    storage: manager.storage,
    marketHours: !manager.demo,
    brainFor: (mandate) => {
      if (mandate.brain === "rules") return rulesBrain;
      if (mandate.brain === "http") return httpBrain(mandate.url);
      return assistant.claudeBrain();
    },
  });
  daytrader.on("change", (state) => emit("daytrader-update", state));
  daytrader.on("stopped", (event) => notify(daytraderStoppedNotice(event), true));

  const isObject = (v) => v && typeof v === "object";
  const HANDLERS = {
    "get-state": () => {
      startupProbe();
      return {
        stocks: manager.getStocks(),
        status: manager.status,
        settings: manager.getSettings(),
        appPrefs: manager.getAppPrefs(),
        loginItemsSupported: true, // the shell's autostart works on every platform
      };
    },
    "set-app-prefs": (changes) => {
      const prefs = manager.setAppPrefs(changes);
      emit("app-prefs", prefs);
      emit("tray", trayState());
      return prefs;
    },
    "add-stock": (symbol) => manager.addStock(symbol),
    "remove-stock": (symbol) => manager.removeStock(symbol),
    "update-settings": (changes) => manager.updateSettings(changes),
    "get-portfolio": () => manager.getPortfolio(),
    "set-alert": (symbol, alert) => manager.setAlert(symbol, alert),
    "get-history": (symbol, range) => manager.getHistory(symbol, range),
    "search-symbols": (query) => manager.searchSymbols(query),
    "get-option-chain": (symbol, expiry) => manager.getOptionChain(symbol, expiry),
    "get-trading": () => manager.getTrading(),
    "set-trading-limits": (changes) => manager.setTradingLimits(changes),
    // Only the window's Send button reaches this; the assistant has no path to it.
    "confirm-proposal": (id) => manager.confirmProposal(id),
    "decline-proposal": (id) => manager.declineProposal(id),
    "cancel-proposal": (id) => manager.cancelProposal(id),
    "assistant-state": () => assistant.state(),
    "daytrader-state": () => daytrader.state(),
    "daytrader-start": (mandate) => daytrader.start(isObject(mandate) ? mandate : {}),
    "daytrader-stop": (flatten) => daytrader.stop("Stopped by you.", { flatten: flatten !== false }),
    "daytrader-decide-now": () => daytrader.runCycle().then(() => ({ ok: true })),
    "scout-options": (request) => assistant.scout(isObject(request) ? request : {}),
    "scout-propose": (id) => assistant.proposeScoutPick(String(id)),
    "assistant-ask": (question) => assistant.ask(question),
    "assistant-stop": () => assistant.stop(),
    "assistant-reset": () => assistant.reset(),
    "assistant-set-model": (model) => assistant.setModel(String(model)),
    "scan-market": (kind, market) => manager.scanMarket(String(kind), String(market)),
    // Shell-only: the shell keeps the key in the OS keychain and hands it over here.
    "set-key": (key) => assistant.setKey(key === null ? null : String(key)),
    // Shell-only: the shell shows the save dialog and writes the file.
    "csv-file": (kind) => exportCsv(String(kind), manager.getPortfolio()),
    "tray-state": () => trayState(),
    // Shell-only: quitting.
    shutdown: () => {
      setTimeout(shutdown, 0);
      return true;
    },
  };

  async function call(method, args) {
    if (!Object.hasOwn(HANDLERS, method)) throw new Error(`Unknown method: ${method}`);
    return HANDLERS[method](...args);
  }

  const port = await server.listen();
  manager.start();
  process.stdout.write(JSON.stringify({ ready: true, port }) + "\n");

  function shutdown() {
    manager.stop();
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  }
  process.stdin.on("end", shutdown);
  process.stdin.resume();
  process.on("SIGTERM", shutdown);
}

function readConfig() {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: process.stdin });
    lines.once("line", (line) => {
      lines.close();
      try {
        const { token, dataDir, demo, keychain } = JSON.parse(line);
        if (typeof token !== "string" || token.length < 32) throw new Error("token missing");
        if (typeof dataDir !== "string" || !dataDir) throw new Error("dataDir missing");
        resolve({ token, dataDir, demo: demo === true, keychain: keychain !== false });
      } catch (error) {
        reject(error);
      }
    });
  });
}
