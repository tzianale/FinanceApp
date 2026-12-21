const form = document.getElementById("settings-form");
const target = document.getElementById("ibkr-target");
const host = document.getElementById("ibkr-host");
const port = document.getElementById("ibkr-port");
const clientId = document.getElementById("ibkr-client");
const saveState = document.getElementById("save-state");

const PRESET_PORTS = ["7497", "7496", "4002", "4001"];

function syncTargetFromPort() {
  target.value = PRESET_PORTS.includes(String(port.value)) ? String(port.value) : "custom";
}

function fill(settings) {
  host.value = settings.ibkr.host;
  port.value = settings.ibkr.port;
  clientId.value = settings.ibkr.clientId;
  syncTargetFromPort();
  document.getElementById("demo-note").classList.toggle("hidden", !settings.demo);
}

form.addEventListener("input", () => {
  saveState.textContent = "";
});

target.addEventListener("change", () => {
  if (target.value === "custom") port.focus();
  else port.value = target.value;
});
port.addEventListener("input", syncTargetFromPort);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const saved = await window.api.updateSettings({
    ibkr: { host: host.value, port: port.value, clientId: clientId.value },
  });
  fill(saved);
  saveState.textContent = "Saved. Connecting…";
});

window.api.getState().then(({ settings }) => fill(settings));

// App preferences save on change and stay in sync with the tray menu.
const closeToTray = document.getElementById("close-to-tray");
const openAtLogin = document.getElementById("open-at-login");
const notifyFills = document.getElementById("notify-fills");
const dailySummary = document.getElementById("daily-summary");

function fillAppPrefs(prefs) {
  closeToTray.checked = prefs.closeToTray;
  openAtLogin.checked = prefs.openAtLogin;
  notifyFills.checked = prefs.notifyFills;
  dailySummary.checked = prefs.dailySummary;
}

notifyFills.addEventListener("change", () => window.api.setAppPrefs({ notifyFills: notifyFills.checked }));
dailySummary.addEventListener("change", () => window.api.setAppPrefs({ dailySummary: dailySummary.checked }));

closeToTray.addEventListener("change", () => window.api.setAppPrefs({ closeToTray: closeToTray.checked }));
openAtLogin.addEventListener("change", () => window.api.setAppPrefs({ openAtLogin: openAtLogin.checked }));
window.api.onAppPrefs(fillAppPrefs);
window.api.getState().then(({ appPrefs, loginItemsSupported }) => {
  fillAppPrefs(appPrefs);
  document.getElementById("login-row").classList.toggle("hidden", !loginItemsSupported);
});

// Claude assistant: the key is sent to the main process once and never read back.
const keyForm = document.getElementById("key-form");
const keyInput = document.getElementById("claude-key");
const keyState = document.getElementById("key-state");
const keyRemove = document.getElementById("key-remove");
const modelSelect = document.getElementById("claude-model");

function fillAssistant(state) {
  keyRemove.classList.toggle("hidden", !state.configured);
  keyInput.placeholder = state.configured ? "Saved. Paste a new key to replace it." : "sk-ant-…";
  keyInput.removeAttribute("aria-invalid");
  if (!state.canStoreKey) {
    keyState.textContent = "This system has no secure storage for the key, so the assistant is unavailable.";
  } else if (state.configured) {
    keyState.textContent =
      state.keyProtection === "weak"
        ? "Key saved. No system keyring was found, so it's only obscured on disk, not encrypted."
        : "Key saved, encrypted with your system keychain.";
  } else {
    keyState.textContent = "Create a key in the Claude Console under API keys.";
  }
  modelSelect.replaceChildren(
    ...state.models.map((m) => {
      const option = document.createElement("option");
      option.value = m.id;
      option.textContent = m.label;
      return option;
    })
  );
  modelSelect.value = state.model;
}

keyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!keyInput.value.trim()) return;
  const result = await window.api.assistant.setKey(keyInput.value);
  if (!result.ok) {
    keyInput.setAttribute("aria-invalid", "true");
    keyState.textContent = result.error;
    return;
  }
  keyInput.value = "";
  fillAssistant(result.state);
});
keyRemove.addEventListener("click", async () => {
  const result = await window.api.assistant.setKey(null);
  fillAssistant(result.state);
  keyInput.focus();
});
modelSelect.addEventListener("change", async () => {
  const result = await window.api.assistant.setModel(modelSelect.value);
  if (result.ok) fillAssistant(result.state);
});
window.api.assistant.state().then(fillAssistant);

// Trading limits. The kill switch saves at once; the amounts on Save.
const limitsForm = document.getElementById("limits-form");
const tradingEnabled = document.getElementById("trading-enabled");
const maxOrder = document.getElementById("max-order");
const maxDay = document.getElementById("max-day");
const maxGap = document.getElementById("max-gap");
const limitsState = document.getElementById("limits-state");

function fillTrading(state) {
  tradingEnabled.checked = state.limits.enabled;
  maxOrder.value = state.limits.maxOrderValue;
  maxDay.value = state.limits.maxDayValue;
  maxGap.value = state.limits.maxPriceGap;
  const account = state.account;
  document.getElementById("limits-currency").textContent = account
    ? `Amounts in ${account.currency ?? "the account's base currency"}. Account ${account.id}${account.paper ? " (paper)" : ": live accounts can't be sent orders"}.`
    : "Amounts in your account's base currency.";
}

tradingEnabled.addEventListener("change", async () => {
  fillTrading(await window.api.trading.setLimits({ enabled: tradingEnabled.checked }));
  limitsState.textContent = tradingEnabled.checked ? "Order tickets on." : "Order tickets off.";
});
limitsForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  fillTrading(await window.api.trading.setLimits({ maxOrderValue: maxOrder.value, maxDayValue: maxDay.value, maxPriceGap: maxGap.value }));
  limitsState.textContent = "Saved.";
});
limitsForm.addEventListener("input", () => (limitsState.textContent = ""));
window.api.trading.get().then(fillTrading);
