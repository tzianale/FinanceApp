import path from "path";
import { Tray, Menu, nativeImage } from "electron";
import { menuStockLines, tooltip, menuBarTitle, STATUS_LABELS } from "./trayformat.mjs";

const isMac = process.platform === "darwin";
const MIN_REFRESH_MS = 3000;

/**
 * Tray (menu bar) icon with the watchlist at a glance.
 * Keeps the app reachable, and alerts running, while the window is closed.
 */
export default class AppTray {
  /**
   * @param {{
   *   assetsDir: string,
   *   onOpen: () => void,
   *   onQuit: () => void,
   *   getPrefs: () => { closeToTray: boolean, openAtLogin: boolean },
   *   setPrefs: (changes: object) => void,
   *   loginItemsSupported: boolean,
   * }} options
   */
  constructor(options) {
    this.options = options;
    this.stocks = [];
    this.status = "connecting";
    this.lastMenuKey = "";
    this.refreshTimer = null;
    this.lastRefresh = 0;

    // macOS tints "Template" images to match the menu bar; elsewhere use the coloured icon.
    const file = isMac ? "trayTemplate.png" : "tray.png";
    const image = nativeImage.createFromPath(path.join(options.assetsDir, file));
    if (isMac) image.setTemplateImage(true);
    this.tray = new Tray(image);

    // Left click opens the window on Windows and Linux; macOS shows the menu.
    if (!isMac) this.tray.on("click", options.onOpen);
    this.#render(true);
  }

  update({ stocks, status }) {
    if (stocks) this.stocks = stocks;
    if (status) this.status = status;
    this.#scheduleRender();
  }

  /** Rebuild after a settings change made elsewhere, e.g. on the Settings page. */
  refreshPrefs() {
    this.#render(true);
  }

  destroy() {
    clearTimeout(this.refreshTimer);
    this.tray.destroy();
  }

  // Rebuilding the menu while it is open can close it on some desktops,
  // so refresh at most every few seconds, and only when the text changed.
  #scheduleRender() {
    const wait = Math.max(0, MIN_REFRESH_MS - (Date.now() - this.lastRefresh));
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.#render(false);
    }, wait);
  }

  #render(force) {
    this.lastRefresh = Date.now();
    const statusLabel = STATUS_LABELS[this.status] ?? "";
    this.tray.setToolTip(tooltip(this.stocks, statusLabel));
    if (isMac) this.tray.setTitle(menuBarTitle(this.stocks), { fontType: "monospacedDigit" });

    const lines = menuStockLines(this.stocks);
    const prefs = this.options.getPrefs();
    const key = JSON.stringify([lines, statusLabel, prefs]);
    if (!force && key === this.lastMenuKey) return;
    this.lastMenuKey = key;

    const { onOpen, onQuit, setPrefs, loginItemsSupported } = this.options;
    const stockItems = lines.length
      ? lines.map((label) => ({ label, click: onOpen }))
      : [{ label: "No stocks on your watchlist", enabled: false }];

    const template = [
      { label: "Open Finance App", click: onOpen },
      { type: "separator" },
      ...stockItems,
      { type: "separator" },
      { label: statusLabel, enabled: false },
      { type: "separator" },
      {
        label: "Keep running when the window is closed",
        type: "checkbox",
        checked: prefs.closeToTray,
        click: (item) => setPrefs({ closeToTray: item.checked }),
      },
    ];
    if (loginItemsSupported) {
      template.push({
        label: "Start at login",
        type: "checkbox",
        checked: prefs.openAtLogin,
        click: (item) => setPrefs({ openAtLogin: item.checked }),
      });
    }
    template.push({ type: "separator" }, { label: "Quit Finance App", click: onQuit });
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }
}
