const form = document.getElementById("settings-form");
const ibkrFields = document.getElementById("ibkr-fields");
const finnhubFields = document.getElementById("finnhub-fields");
const target = document.getElementById("ibkr-target");
const host = document.getElementById("ibkr-host");
const port = document.getElementById("ibkr-port");
const clientId = document.getElementById("ibkr-client");
const keyInput = document.getElementById("api-key");
const toggleKey = document.getElementById("toggle-key");
const keyState = document.getElementById("key-state");
const saveState = document.getElementById("save-state");

const PRESET_PORTS = ["7497", "7496", "4002", "4001"];

function provider() {
  return form.elements.provider.value;
}

function showProviderFields() {
  ibkrFields.classList.toggle("hidden", provider() !== "ibkr");
  finnhubFields.classList.toggle("hidden", provider() !== "finnhub");
}

function syncTargetFromPort() {
  target.value = PRESET_PORTS.includes(String(port.value)) ? String(port.value) : "custom";
}

function fill(settings) {
  form.elements.provider.value = settings.provider;
  host.value = settings.ibkr.host;
  port.value = settings.ibkr.port;
  clientId.value = settings.ibkr.clientId;
  syncTargetFromPort();
  keyState.textContent = settings.hasKey ? "A key is saved. Enter a new one to replace it." : "No key saved yet.";
  document.getElementById("demo-note").classList.toggle("hidden", !settings.demo);
  showProviderFields();
}

form.addEventListener("change", (event) => {
  if (event.target.name === "provider") showProviderFields();
  saveState.textContent = "";
});

target.addEventListener("change", () => {
  if (target.value === "custom") port.focus();
  else port.value = target.value;
});
port.addEventListener("input", syncTargetFromPort);

toggleKey.addEventListener("click", () => {
  const hidden = keyInput.type === "password";
  keyInput.type = hidden ? "text" : "password";
  toggleKey.textContent = hidden ? "Hide" : "Show";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (provider() === "finnhub" && !keyInput.value.trim() && keyState.textContent.startsWith("No key")) {
    saveState.textContent = "Paste your Finnhub key first.";
    keyInput.focus();
    return;
  }
  const saved = await window.api.updateSettings({
    provider: provider(),
    ibkr: { host: host.value, port: port.value, clientId: clientId.value },
    apiKey: keyInput.value,
  });
  keyInput.value = "";
  fill(saved);
  saveState.textContent = "Saved. Connecting…";
});

window.api.getState().then(({ settings }) => fill(settings));

// App preferences save on change and stay in sync with the tray menu.
const closeToTray = document.getElementById("close-to-tray");
const openAtLogin = document.getElementById("open-at-login");

function fillAppPrefs(prefs) {
  closeToTray.checked = prefs.closeToTray;
  openAtLogin.checked = prefs.openAtLogin;
}

closeToTray.addEventListener("change", () => window.api.setAppPrefs({ closeToTray: closeToTray.checked }));
openAtLogin.addEventListener("change", () => window.api.setAppPrefs({ openAtLogin: openAtLogin.checked }));
window.api.onAppPrefs(fillAppPrefs);
window.api.getState().then(({ appPrefs, loginItemsSupported }) => {
  fillAppPrefs(appPrefs);
  document.getElementById("login-row").classList.toggle("hidden", !loginItemsSupported);
});
