// window.api for the Tauri build: the same shape as preload.cjs, on top of
// Tauri's global API (@tauri-apps/api, exposed by withGlobalTauri). Every call
// goes to the one `api` command; push events arrive as Tauri events.
// In Electron the preload already set window.api, and this does nothing.
(() => {
  if (window.api || !window.__TAURI__) return;
  const { core, event } = window.__TAURI__;

  const call = (method) => (...args) =>
    core.invoke("api", { method, args: args.map((a) => (a === undefined ? null : a)) }).catch((error) => {
      throw error instanceof Error ? error : new Error(String(error));
    });
  // Returns a function that stops listening, like daytrader.onUpdate in the preload.
  const on = (channel) => (callback) => {
    const pending = event.listen(channel, (e) => callback(e.payload));
    return () => pending.then((unlisten) => unlisten());
  };

  window.api = Object.freeze({
    getState: call("get-state"),
    addStock: call("add-stock"),
    removeStock: call("remove-stock"),
    updateSettings: call("update-settings"),
    onStockUpdate: on("stock-update"),
    onStatus: on("status"),
    getPortfolio: call("get-portfolio"),
    exportCsv: call("export-csv"),
    getOptionChain: call("get-option-chain"),
    scoutOptions: call("scout-options"),
    daytrader: Object.freeze({
      get: call("daytrader-state"),
      start: call("daytrader-start"),
      stop: call("daytrader-stop"),
      decideNow: call("daytrader-decide-now"),
      onUpdate: on("daytrader-update"),
    }),
    proposeScoutPick: call("scout-propose"),
    trading: Object.freeze({
      get: call("get-trading"),
      setLimits: call("set-trading-limits"),
      confirm: call("confirm-proposal"),
      decline: call("decline-proposal"),
      cancel: call("cancel-proposal"),
      onUpdate: on("trading-update"),
    }),
    assistant: Object.freeze({
      state: call("assistant-state"),
      ask: call("assistant-ask"),
      stop: call("assistant-stop"),
      reset: call("assistant-reset"),
      setKey: call("assistant-set-key"),
      setModel: call("assistant-set-model"),
      onEvent: on("assistant-event"),
    }),
    onPortfolio: on("portfolio-update"),
    setAlert: call("set-alert"),
    getHistory: call("get-history"),
    searchSymbols: call("search-symbols"),
    scanMarket: call("scan-market"),
    setAppPrefs: call("set-app-prefs"),
    onAppPrefs: on("app-prefs"),
  });
})();
