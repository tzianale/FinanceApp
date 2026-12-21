const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getState: () => ipcRenderer.invoke("get-state"),
  addStock: (symbol) => ipcRenderer.invoke("add-stock", symbol),
  removeStock: (symbol) => ipcRenderer.invoke("remove-stock", symbol),
  updateSettings: (changes) => ipcRenderer.invoke("update-settings", changes),
  onStockUpdate: (callback) => ipcRenderer.on("stock-update", (_event, stocks) => callback(stocks)),
  onStatus: (callback) => ipcRenderer.on("status", (_event, state) => callback(state)),
  getPortfolio: () => ipcRenderer.invoke("get-portfolio"),
  exportCsv: (kind) => ipcRenderer.invoke("export-csv", kind),
  getOptionChain: (symbol, expiry) => ipcRenderer.invoke("get-option-chain", symbol, expiry),
  scoutOptions: (request) => ipcRenderer.invoke("scout-options", request),
  daytrader: {
    get: () => ipcRenderer.invoke("daytrader-state"),
    start: (mandate) => ipcRenderer.invoke("daytrader-start", mandate),
    stop: (flatten) => ipcRenderer.invoke("daytrader-stop", flatten),
    decideNow: () => ipcRenderer.invoke("daytrader-decide-now"),
    onUpdate: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("daytrader-update", listener);
      return () => ipcRenderer.removeListener("daytrader-update", listener);
    },
  },
  proposeScoutPick: (id) => ipcRenderer.invoke("scout-propose", id),
  trading: {
    get: () => ipcRenderer.invoke("get-trading"),
    setLimits: (changes) => ipcRenderer.invoke("set-trading-limits", changes),
    confirm: (id) => ipcRenderer.invoke("confirm-proposal", id),
    decline: (id) => ipcRenderer.invoke("decline-proposal", id),
    cancel: (id) => ipcRenderer.invoke("cancel-proposal", id),
    onUpdate: (callback) => ipcRenderer.on("trading-update", (_event, state) => callback(state)),
  },
  assistant: {
    state: () => ipcRenderer.invoke("assistant-state"),
    ask: (question) => ipcRenderer.invoke("assistant-ask", question),
    stop: () => ipcRenderer.invoke("assistant-stop"),
    reset: () => ipcRenderer.invoke("assistant-reset"),
    setKey: (key) => ipcRenderer.invoke("assistant-set-key", key),
    setModel: (model) => ipcRenderer.invoke("assistant-set-model", model),
    onEvent: (callback) => ipcRenderer.on("assistant-event", (_event, payload) => callback(payload)),
  },
  onPortfolio: (callback) => ipcRenderer.on("portfolio-update", (_event, portfolio) => callback(portfolio)),
  setAlert: (symbol, alert) => ipcRenderer.invoke("set-alert", symbol, alert),
  getHistory: (symbol, range) => ipcRenderer.invoke("get-history", symbol, range),
  searchSymbols: (query) => ipcRenderer.invoke("search-symbols", query),
  scanMarket: (kind, market) => ipcRenderer.invoke("scan-market", kind, market),
  setAppPrefs: (changes) => ipcRenderer.invoke("set-app-prefs", changes),
  onAppPrefs: (callback) => ipcRenderer.on("app-prefs", (_event, prefs) => callback(prefs)),
});
