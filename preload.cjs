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
