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
