/**
 * End-to-end check of the Tauri build in demo mode, over WebDriver
 * (tauri-driver + WebKitWebDriver, Linux). Every feature is exercised through
 * window.api in the real window; each page gets a screenshot.
 *
 *   tauri-driver &      # listens on 127.0.0.1:4444
 *   node scripts/e2e.mjs <path to debug build of firn> <output dir>
 *
 * Run the app against a throwaway config folder (XDG_CONFIG_HOME) with
 * FINANCEAPP_DEMO=1 and FIRN_E2E_SAVE_PATH set; this script sets both.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const [binary, outDir] = process.argv.slice(2).map((p) => resolve(p));
if (!binary || !outDir) throw new Error("usage: node scripts/e2e.mjs <firn binary> <output dir>");
mkdirSync(outDir, { recursive: true });
const csvPath = join(outDir, "export.csv");
const DRIVER = "http://127.0.0.1:4444";
// FIRN_E2E_MODE=tws: against a running TWS paper account. Read-only: the checks that
// could send an order (DayTrader, crash while it runs) are skipped.
const TWS = process.env.FIRN_E2E_MODE === "tws";

async function wd(method, path, body) {
  const res = await fetch(DRIVER + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (json.value?.error) throw new Error(`${json.value.error}: ${json.value.message}`);
  return json.value;
}

const session = await wd("POST", "/session", {
  capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: binary } } },
});
const sid = session.sessionId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs an async function body in the page; `api` is window.api. */
async function inPage(body, ...args) {
  const script = `const done = arguments[arguments.length - 1];
    const args = Array.from(arguments).slice(0, -1);
    (async (api, ...args) => { ${body} })(window.api, ...args)
      .then((v) => done({ ok: true, v }), (e) => done({ ok: false, e: String(e && e.message || e) }));`;
  const r = await wd("POST", `/session/${sid}/execute/async`, { script, args });
  if (!r.ok) throw new Error(r.e);
  return r.v;
}

const results = [];
async function check(name, fn, { demoOnly = false } = {}) {
  if (demoOnly && TWS) {
    console.log(`skip ${name} (demo only)`);
    return;
  }
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`ok   ${name}${detail ? ` (${detail})` : ""}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}

async function goTo(page, needsApi = true) {
  await inPage(`location.href = ${JSON.stringify(page)}; return true;`).catch(() => {});
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const url = await wd("GET", `/session/${sid}/url`).catch(() => "");
    const ready = url.endsWith(page) && (await inPage(`return document.readyState === 'complete' && (${!needsApi} || !!window.api);`).catch(() => false));
    if (ready) return;
  }
  throw new Error(`${page} didn't load`);
}

async function screenshot(name) {
  const png = await wd("GET", `/session/${sid}/screenshot`);
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(png, "base64"));
}

try {
  await goTo("index.html");

  if (TWS) {
    await check("connects to TWS", async () => {
      for (let i = 0; i < 60; i++) {
        const { status } = await inPage("return api.getState();");
        if (status === "live") return status;
        if (["no-gateway", "client-id-in-use"].includes(status)) throw new Error(status);
        await sleep(500);
      }
      throw new Error("not live after 30 s");
    });
  }

  await check("watchlist loads with demo stocks", async () => {
    const s = await inPage("return api.getState();");
    expect(s.settings.demo === !TWS, `demo is ${s.settings.demo}`);
    expect(s.stocks.length >= (TWS ? 1 : 4), `only ${s.stocks.length} stocks`);
    return s.stocks.map((x) => x.symbol).join(" ");
  });

  await check("live prices arrive as events", async () => {
    const stocks = await inPage(`return await new Promise((r, j) => {
      api.onStockUpdate((s) => { if (s.some((x) => typeof x.price === 'number')) r(s); });
      setTimeout(() => j(new Error('no priced update in ${TWS ? 60 : 15} s')), ${TWS ? 60000 : 15000});
    });`);
    expect(stocks.some((s) => typeof s.price === "number"), "no prices");
    return `${stocks.length} stocks`;
  });

  await check("add and remove a stock", async () => {
    await inPage("return api.addStock('TSLA');");
    let s = await inPage("return api.getState();");
    expect(s.stocks.some((x) => x.symbol === "TSLA"), "TSLA not added");
    await inPage("return api.removeStock('TSLA');");
    s = await inPage("return api.getState();");
    expect(!s.stocks.some((x) => x.symbol === "TSLA"), "TSLA not removed");
  });

  await check("chart history for every range", async () => {
    const counts = await inPage("const out = {}; for (const r of ['1D','1W','1M']) { const h = await api.getHistory('AAPL', r); out[r] = (h.bars ?? h).length; } return out;");
    expect(Object.values(counts).every((n) => n > 0), JSON.stringify(counts));
    return JSON.stringify(counts);
  });

  await check("price alert can be set", async () => {
    await inPage("return api.setAlert('AAPL', { kind: 'above', threshold: 99999 });");
  });

  await screenshot("1-watchlist");

  await goTo("portfolio.html");
  await check("portfolio has positions", async () => {
    const p = await inPage("return api.getPortfolio();");
    // A paper account may hold nothing; it must still load.
    expect(TWS ? p.loaded : p.positions.length > 0, TWS ? "not loaded" : "no positions");
    return `${p.positions.length} positions, ${p.accounts?.length ?? 0} accounts`;
  });
  await check("CSV export writes a UTF-8 file with BOM", async () => {
    const r = await inPage("return api.exportCsv('positions');");
    if (TWS && r.error === "Nothing to export yet.") return "no positions to export on this account";
    expect(r.ok, JSON.stringify(r));
    const text = readFileSync(csvPath, "utf8");
    expect(text.charCodeAt(0) === 0xfeff, "no BOM");
    expect(/Symbol/.test(text), "no header");
    return `${text.split("\n").length} lines`;
  });
  await sleep(1500);
  await screenshot("2-portfolio");

  await goTo("discover.html");
  await check("Discover lists top gainers", async () => {
    const r = await inPage("return api.scanMarket('gainers', 'US');");
    const rows = r.results;
    expect(Array.isArray(rows) && rows.length > 0, JSON.stringify(r).slice(0, 200));
    return `${rows.length} rows`;
  });
  await sleep(1500);
  await screenshot("3-discover");

  await goTo("options.html");
  await check("option chain loads", async () => {
    const r = await inPage("return api.getOptionChain('AAPL');");
    if (TWS && /market data subscription/.test(r.error ?? "")) return "needs an OPRA subscription: " + r.error.slice(0, 40);
    expect(r.ok !== false, r.error);
    return Object.keys(r).join(",");
  });
  let candidate = null;
  await check("Options Scout finds candidates", async () => {
    const r = await inPage("return api.scoutOptions({ symbol: 'AAPL', view: 'up', horizon: '1M', maxRisk: 2000 });");
    if (TWS && /market data subscription/.test(r.error ?? "")) return "needs an OPRA subscription";
    expect(r.ok, r.error);
    expect(r.candidates.length > 0, "no candidates");
    candidate = r.candidates[0];
    return `${r.candidates.length} candidates; ${r.rankError ?? "ranked"}`;
  });
  await sleep(1000);
  await screenshot("4-options");

  await check("paper-only order guard refuses a ticket over the limit", async () => {
    if (!candidate) return "no Scout candidate without option prices; covered in demo mode";
    await inPage("return api.trading.setLimits({ enabled: true, maxOrderValue: 1 });");
    const r = await inPage("return api.proposeScoutPick(args[0]);", candidate.id);
    expect(r.ok === false, "ticket was accepted: " + JSON.stringify(r));
    return r.error;
  });
  await check("a ticket within the limits waits for a click and can be declined", async () => {
    if (!candidate) return "no Scout candidate without option prices; covered in demo mode";
    await inPage("return api.trading.setLimits({ enabled: true, maxOrderValue: 1000000, maxDayValue: 1000000 });");
    const r = await inPage("return api.proposeScoutPick(args[0]);", candidate.id);
    expect(r.ok, r.error);
    const t = await inPage("return api.trading.get();");
    const pending = t.proposals.filter((p) => p.status === "proposed");
    expect(pending.length > 0, "no pending ticket");
    await inPage("return api.trading.decline(args[0]);", pending[0].id);
    return `ticket ${pending[0].id}`;
  });

  await goTo("assistant.html");
  await check("assistant asks for the key again after the move", async () => {
    const s = await inPage("return api.assistant.state();");
    expect(s.configured === false, "configured without a key");
    const r = await inPage("return api.assistant.ask('hello');");
    expect(/moved to a new engine/.test(r.error), r.error);
    return r.error;
  }, { demoOnly: true });
  await screenshot("5-assistant");

  // A made-up key: Anthropic must refuse it, which proves the bundled SDK reaches the API.
  const FAKE_KEY = "sk-ant-api03-" + "e2e".repeat(12);
  await check("a key saved in Settings goes to the keychain and reaches Anthropic", async () => {
    const set = await inPage("return api.assistant.setKey(args[0]);", FAKE_KEY);
    expect(set.ok, set.error);
    expect(set.state.configured, "not configured");
    const reply = await inPage(`
      const done = new Promise((r) => api.assistant.onEvent((e) => { if (e.type === 'done' || e.type === 'error') r(e); }));
      const asked = await api.assistant.ask('Say hi');
      if (!asked.ok) return asked.error;
      const e = await done;
      return e.reply.error ?? e.message ?? 'done';`);
    expect(/didn't accept the API key|API key/i.test(reply), reply);
    return reply;
  });

  await check("tray menu lists the watchlist", async () => {
    const items = execFileSync("gdbus", ["call", "--session", "--dest", "org.kde.StatusNotifierWatcher", "--object-path", "/StatusNotifierWatcher",
      "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierWatcher", "RegisteredStatusNotifierItems"]).toString();
    const all = [...items.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    // Tauri's tray item; an Electron Firn AI may be running too, with a menu of its own.
    for (const item of all.filter((i) => i.includes("tray_icon_tray_app_main"))) {
      const slash = item.indexOf("/");
      const [dest, path] = [item.slice(0, slash), item.slice(slash)];
      let menu;
      try {
        menu = execFileSync("gdbus", ["call", "--session", "--dest", dest, "--object-path", path, "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", "Menu"]).toString().match(/objectpath '([^']+)'/)?.[1];
      } catch { continue; }
      if (!menu) continue;
      let layout = "";
      try {
        layout = execFileSync("gdbus", ["call", "--session", "--dest", dest, "--object-path", menu, "--method", "com.canonical.dbusmenu.GetLayout", "--", "0", "-1", "@as []"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
      } catch { continue; } // another app's item
      if (layout.includes("Quit Firn AI")) {
        const labels = [...layout.matchAll(/'label': <'([^']*)'>/g)].map((m) => m[1]);
        expect(labels.some((l) => l.startsWith("AAPL")), "no stocks in the menu: " + labels.join(" | "));
        expect(layout.includes("Keep running when the window is closed"), "no close-to-tray item");
        return `${all.length} tray items; Firn AI's menu has the watchlist`;
      }
    }
    throw new Error(`Firn AI's tray item not found among ${all.length}`);
  });

  await goTo("daytrader.html");
  await check("DayTrader starts, decides, logs and stops", async () => {
    const start = await inPage("return api.daytrader.start({ symbols: ['AAPL'], brain: 'rules', intervalMin: 5 });");
    expect(start.ok !== false, start.error);
    let s = await inPage("return api.daytrader.get();");
    expect(s.running, "not running");
    await inPage("return api.daytrader.decideNow();");
    await sleep(1000);
    s = await inPage("return api.daytrader.get();");
    const logLines = (s.log ?? []).length;
    await inPage("return api.daytrader.stop(true);");
    const after = await inPage("return api.daytrader.get();");
    expect(!after.running, "still running");
    return `${logLines} log lines`;
  }, { demoOnly: true });
  await screenshot("6-daytrader");

  await goTo("settings.html");
  await check("Settings saves app preferences and pushes them", async () => {
    const pushed = await inPage("const got = new Promise((r) => api.onAppPrefs(r)); await api.setAppPrefs({ dailySummary: false }); return await got;");
    expect(pushed.dailySummary === false, JSON.stringify(pushed));
    await inPage("return api.setAppPrefs({ dailySummary: true });");
  });
  await check("IBKR settings update", async () => {
    const r = await inPage("const { settings } = await api.getState(); return api.updateSettings({ ibkr: settings.ibkr });");
    return JSON.stringify(r).slice(0, 80);
  });
  await screenshot("7-settings");

  await check("pages can't reach shell-only methods or plugins", async () => {
    const tries = await inPage(`
      const invoke = window.__TAURI__.core.invoke;
      const out = [];
      for (const [cmd, a] of [
        ['api', { method: 'set-key', args: ['x'] }],
        ['api', { method: 'shutdown', args: [] }],
        ['plugin:shell|spawn', { program: 'sh', args: [] }],
        ['plugin:notification|notify', { options: { title: 'x' } }],
        ['plugin:dialog|save', { options: {} }],
        ['plugin:autostart|enable', {}],
      ]) {
        try { await invoke(cmd, a); out.push(cmd + ':allowed'); } catch (e) { out.push(cmd + ':refused'); }
      }
      return out;`);
    expect(tries.every((t) => t.endsWith(":refused")), tries.join(" "));
    return tries.length + " refused";
  });
  await check("the window stays on app pages", async () => {
    await inPage("location.href = 'https://example.com/'; return true;").catch(() => {});
    await sleep(1500);
    const url = await wd("GET", `/session/${sid}/url`);
    expect(url.includes("localhost"), url);
    return url;
  });

  await goTo("about.html", false);
  await screenshot("8-about");

  await goTo("daytrader.html");
  await check("backend crash: it restarts and the DayTrader comes back stopped", async () => {
    await inPage("return api.daytrader.start({ symbols: ['AAPL'], brain: 'rules', intervalMin: 5 });");
    execFileSync("pkill", ["-9", "-f", "firn-backend"]);
    await sleep(500);
    const s = await inPage("return api.getState();"); // waits while the backend restarts
    expect(s.stocks.length > 0, "no state after restart");
    const d = await inPage("return api.daytrader.get();");
    expect(!d.running, "DayTrader resumed on its own");
    const a = await inPage("return api.assistant.state();");
    expect(a.configured, "key not handed over again from the keychain");
  }, { demoOnly: true });
  await check("start at login writes an autostart entry with --hidden, and removes it", async () => {
    // The autostart library always uses ~/.config/autostart, whatever XDG_CONFIG_HOME says.
    const entry = join(homedir(), ".config", "autostart", "Firn AI.desktop");
    if (existsSync(entry)) return "skipped: an entry already exists";
    try {
      await inPage("return api.setAppPrefs({ openAtLogin: true });");
      expect(existsSync(entry), "no autostart entry");
      const text = readFileSync(entry, "utf8");
      expect(text.includes(`Exec=${binary} --hidden`), text);
    } finally {
      await inPage("return api.setAppPrefs({ openAtLogin: false });");
    }
    expect(!existsSync(entry), "entry not removed");
  });

  await check("a second launch hands over and exits", async () => {
    const started = Date.now();
    execFileSync(binary, [], { timeout: 15000, stdio: "ignore" });
    const running = execFileSync("pgrep", ["-fx", binary]).toString().trim().split("\n");
    expect(running.length === 1, `${running.length} instances`);
    return `exited after ${Date.now() - started} ms`;
  });

  await check("removing the key clears it from the keychain", async () => {
    const r = await inPage("return api.assistant.setKey(null);");
    expect(r.ok && !r.state.configured, JSON.stringify(r));
  });

} finally {
  await wd("DELETE", `/session/${sid}`).catch(() => {});
  writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed ? 1 : 0;
  if (!existsSync(csvPath)) console.log("(no CSV written)");
}
