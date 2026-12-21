//! End-to-end checks of the built app over WebDriver (Linux: tauri-driver and
//! WebKitWebDriver). Every feature is exercised through `window.api` in the
//! real window; each page gets a screenshot.
//!
//!   cargo run -p firn-e2e -- <firn binary> <output dir>          demo mode
//!   FIRN_E2E_MODE=tws cargo run -p firn-e2e -- <binary> <out>    read-only, TWS paper on 7497
//!
//! It starts tauri-driver itself, so the app always runs on a throwaway
//! config folder inside <output dir>, never on your own settings. The TWS
//! run uses client ID 27 and skips everything that could send an order.

use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

const DRIVER: &str = "http://127.0.0.1:4444";
/// A made-up key: Anthropic must refuse it, which proves the app reaches the API.
const FAKE_KEY: &str = "sk-ant-api03-e2ee2ee2ee2ee2ee2ee2ee2ee2ee2ee2ee2ee2e";

struct Driver {
    http: reqwest::blocking::Client,
    sid: String,
}

impl Driver {
    fn wd(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let url = format!("{DRIVER}{path}");
        let req = match method {
            "GET" => self.http.get(url),
            "DELETE" => self.http.delete(url),
            _ => self.http.post(url).json(&body.unwrap_or(json!({}))),
        };
        let res: Value = req.send().map_err(|e| e.to_string())?.json().map_err(|e| e.to_string())?;
        let value = res["value"].clone();
        if let Some(error) = value["error"].as_str() {
            return Err(format!("{error}: {}", value["message"].as_str().unwrap_or("")));
        }
        Ok(value)
    }

    /// Runs an async function body in the page; `api` is window.api and `args` the arguments.
    fn in_page(&self, body: &str, args: Value) -> Result<Value, String> {
        let script = format!(
            "const done = arguments[arguments.length - 1];
             const args = Array.from(arguments).slice(0, -1);
             (async (api, ...args) => {{ {body} }})(window.api, ...args)
               .then((v) => done({{ ok: true, v }}), (e) => done({{ ok: false, e: String(e && e.message || e) }}));"
        );
        let args = if args.is_array() { args } else { json!([args]) };
        let r = self.wd("POST", &format!("/session/{}/execute/async", self.sid), Some(json!({ "script": script, "args": args })))?;
        if r["ok"] == true {
            Ok(r["v"].clone())
        } else {
            Err(r["e"].as_str().unwrap_or("script failed").to_string())
        }
    }

    fn js(&self, body: &str) -> Result<Value, String> {
        self.in_page(body, json!([]))
    }

    fn url(&self) -> String {
        self.wd("GET", &format!("/session/{}/url", self.sid), None).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default()
    }

    fn go_to(&self, page: &str, needs_api: bool) -> Result<(), String> {
        let _ = self.js(&format!("location.href = {}; return true;", json!(page)));
        for _ in 0..50 {
            sleep(Duration::from_millis(100));
            if !self.url().ends_with(page) {
                continue;
            }
            let ready = self.js(&format!("return document.readyState === 'complete' && ({} || !!window.api);", !needs_api)).unwrap_or(Value::Bool(false));
            if ready == true {
                return Ok(());
            }
        }
        Err(format!("{page} didn't load"))
    }

    fn screenshot(&self, out: &Path, name: &str) {
        if let Ok(Value::String(png)) = self.wd("GET", &format!("/session/{}/screenshot", self.sid), None) {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(png) {
                let _ = fs::write(out.join(format!("{name}.png")), bytes);
            }
        }
    }
}

struct Run {
    tws: bool,
    results: Vec<Value>,
}

impl Run {
    fn check(&mut self, name: &str, demo_only: bool, f: impl FnOnce() -> Result<String, String>) {
        if demo_only && self.tws {
            println!("skip {name} (demo only)");
            return;
        }
        match f() {
            Ok(detail) => {
                println!("ok   {name}{}", if detail.is_empty() { String::new() } else { format!(" ({detail})") });
                self.results.push(json!({ "name": name, "ok": true, "detail": detail }));
            }
            Err(e) => {
                println!("FAIL {name}: {e}");
                self.results.push(json!({ "name": name, "ok": false, "detail": e }));
            }
        }
    }
}

fn expect(cond: bool, message: impl Into<String>) -> Result<(), String> {
    if cond {
        Ok(())
    } else {
        Err(message.into())
    }
}

fn private_json(path: &Path, value: Value) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, serde_json::to_string_pretty(&value).unwrap()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

/// The throwaway config folder the app runs on.
fn seed_config(dir: &Path, tws: bool) {
    let _ = fs::remove_dir_all(dir);
    if tws {
        let watchlist: Vec<Value> = ["AAPL", "MSFT", "NVDA", "SIX:NESN"].iter().map(|s| json!({ "symbol": s })).collect();
        private_json(
            &dir.join("ai.firn.desktop/config.json"),
            json!({ "settings": { "ibkr": { "host": "127.0.0.1", "port": 7497, "clientId": 27 } }, "watchlist": watchlist }),
        );
    } else {
        // An Electron settings folder with an encrypted key: the carry-over sets keyMoved.
        for f in ["config.json", "demo.json"] {
            private_json(&dir.join("Finance App").join(f), json!({ "values": { "assistantKey": "djEwAAAAencrypted" } }));
        }
    }
}

fn start_driver(config: &Path, csv: &Path, tws: bool, log: &Path) -> Child {
    let mut cmd = Command::new("tauri-driver");
    cmd.env("XDG_CONFIG_HOME", config).env("FIRN_E2E_SAVE_PATH", csv).env_remove("FINANCEAPP_DEMO");
    if !tws {
        cmd.env("FINANCEAPP_DEMO", "1");
    }
    let log = fs::File::create(log).unwrap();
    let child = cmd.stdout(Stdio::null()).stderr(log).spawn().expect("tauri-driver not found (cargo install tauri-driver)");
    for _ in 0..50 {
        if reqwest::blocking::get(format!("{DRIVER}/status")).is_ok() {
            break;
        }
        sleep(Duration::from_millis(100));
    }
    child
}

fn gdbus(args: &[&str]) -> Option<String> {
    let out = Command::new("gdbus").args(args).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).to_string())
}

fn tray_check() -> Result<String, String> {
    let items = gdbus(&[
        "call", "--session", "--dest", "org.kde.StatusNotifierWatcher", "--object-path", "/StatusNotifierWatcher",
        "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierWatcher", "RegisteredStatusNotifierItems",
    ])
    .ok_or("no StatusNotifierWatcher on the session bus")?;
    let quoted = Regex::new(r"'([^']+)'").unwrap();
    let all: Vec<String> = quoted.captures_iter(&items).map(|c| c[1].to_string()).collect();
    let menu_path = Regex::new(r"objectpath '([^']+)'").unwrap();
    let label = Regex::new(r"'label': <'([^']*)'>").unwrap();
    // Tauri's tray item; another app may have a menu of its own.
    for item in all.iter().filter(|i| i.contains("tray_icon_tray_app_main")) {
        let Some(slash) = item.find('/') else { continue };
        let (dest, path) = item.split_at(slash);
        let Some(menu) = gdbus(&["call", "--session", "--dest", dest, "--object-path", path, "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", "Menu"])
            .and_then(|m| menu_path.captures(&m).map(|c| c[1].to_string()))
        else {
            continue;
        };
        let Some(layout) = gdbus(&["call", "--session", "--dest", dest, "--object-path", &menu, "--method", "com.canonical.dbusmenu.GetLayout", "--", "0", "-1", "@as []"]) else {
            continue;
        };
        if layout.contains("Quit Firn AI") {
            let labels: Vec<String> = label.captures_iter(&layout).map(|c| c[1].to_string()).collect();
            expect(labels.iter().any(|l| l.starts_with("AAPL")), format!("no stocks in the menu: {}", labels.join(" | ")))?;
            expect(layout.contains("Keep running when the window is closed"), "no close-to-tray item")?;
            return Ok(format!("{} tray items; Firn AI's menu has the watchlist", all.len()));
        }
    }
    Err(format!("Firn AI's tray item not found among {}", all.len()))
}

fn checks(d: &Driver, run: &mut Run, binary: &Path, out: &Path, csv: &Path) -> Result<(), String> {
    let tws = run.tws;
    d.go_to("index.html", true)?;

    if tws {
        run.check("connects to TWS", false, || {
            for _ in 0..60 {
                let s = d.js("return api.getState();")?;
                let status = s["status"].as_str().unwrap_or("").to_string();
                if status == "live" {
                    return Ok(status);
                }
                if status == "no-gateway" || status == "client-id-in-use" {
                    return Err(status);
                }
                sleep(Duration::from_millis(500));
            }
            Err("not live after 30 s".into())
        });
    }

    run.check("watchlist loads", false, || {
        let s = d.js("return api.getState();")?;
        expect(s["settings"]["demo"] == !tws, format!("demo is {}", s["settings"]["demo"]))?;
        let stocks = s["stocks"].as_array().cloned().unwrap_or_default();
        expect(stocks.len() >= 4, format!("only {} stocks", stocks.len()))?;
        Ok(stocks.iter().filter_map(|x| x["symbol"].as_str()).collect::<Vec<_>>().join(" "))
    });

    run.check("live prices arrive as events", false, || {
        let wait = if tws { 60000 } else { 15000 };
        let stocks = d.js(&format!(
            "return await new Promise((r, j) => {{
               api.onStockUpdate((s) => {{ if (s.some((x) => typeof x.price === 'number')) r(s); }});
               setTimeout(() => j(new Error('no priced update in {} s')), {wait});
             }});",
            wait / 1000
        ))?;
        Ok(format!("{} stocks", stocks.as_array().map(Vec::len).unwrap_or(0)))
    });

    run.check("add and remove a stock", false, || {
        d.js("return api.addStock('TSLA');")?;
        let s = d.js("return api.getState();")?;
        expect(s["stocks"].as_array().unwrap().iter().any(|x| x["symbol"] == "TSLA"), "TSLA not added")?;
        d.js("return api.removeStock('TSLA');")?;
        let s = d.js("return api.getState();")?;
        expect(!s["stocks"].as_array().unwrap().iter().any(|x| x["symbol"] == "TSLA"), "TSLA not removed")?;
        Ok(String::new())
    });

    run.check("chart history for every range", false, || {
        let counts = d.js("const out = {}; for (const r of ['1D','1W','1M']) { const h = await api.getHistory('AAPL', r); out[r] = (h.bars ?? []).length; } return out;")?;
        expect(counts.as_object().unwrap().values().all(|n| n.as_u64().unwrap_or(0) > 0), counts.to_string())?;
        Ok(counts.to_string())
    });

    run.check("price alert can be set", false, || d.js("return api.setAlert('AAPL', { kind: 'above', threshold: 99999 });").map(|_| String::new()));
    d.screenshot(out, "1-watchlist");

    d.go_to("portfolio.html", true)?;
    run.check("portfolio loads", false, || {
        let p = d.js("return api.getPortfolio();")?;
        let positions = p["positions"].as_array().map(Vec::len).unwrap_or(0);
        // A paper account may hold nothing; it must still load.
        if tws {
            expect(p["loaded"] == true, "not loaded")?;
        } else {
            expect(positions > 0, "no positions")?;
        }
        Ok(format!("{positions} positions, {} accounts", p["accounts"].as_array().map(Vec::len).unwrap_or(0)))
    });
    run.check("CSV export writes a UTF-8 file with BOM", false, || {
        let r = d.js("return api.exportCsv('positions');")?;
        if tws && r["error"] == "Nothing to export yet." {
            return Ok("no positions to export on this account".into());
        }
        expect(r["ok"] == true, r.to_string())?;
        let text = fs::read_to_string(csv).map_err(|e| e.to_string())?;
        expect(text.starts_with('\u{FEFF}'), "no BOM")?;
        expect(text.contains("Symbol"), "no header")?;
        Ok(format!("{} lines", text.split('\n').count()))
    });
    sleep(Duration::from_millis(1500));
    d.screenshot(out, "2-portfolio");

    d.go_to("discover.html", true)?;
    run.check("Discover lists top gainers", false, || {
        let r = d.js("return api.scanMarket('gainers', 'US');")?;
        let rows = r["results"].as_array().map(Vec::len).unwrap_or(0);
        expect(rows > 0, r.to_string().chars().take(200).collect::<String>())?;
        Ok(format!("{rows} rows"))
    });
    sleep(Duration::from_millis(1500));
    d.screenshot(out, "3-discover");

    d.go_to("options.html", true)?;
    let no_opra = |r: &Value| tws && r["error"].as_str().is_some_and(|e| e.contains("market data subscription"));
    run.check("option chain loads", false, || {
        let r = d.js("return api.getOptionChain('AAPL');")?;
        if no_opra(&r) {
            return Ok("needs an OPRA subscription".into());
        }
        expect(r["ok"] != false, r["error"].to_string())?;
        Ok(r.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>().join(",")).unwrap_or_default())
    });
    let mut candidate: Option<String> = None;
    run.check("Options Scout finds candidates", false, || {
        let r = d.js("return api.scoutOptions({ symbol: 'AAPL', view: 'up', horizon: '1M', maxRisk: 2000 });")?;
        if no_opra(&r) {
            return Ok("needs an OPRA subscription".into());
        }
        expect(r["ok"] == true, r["error"].to_string())?;
        let candidates = r["candidates"].as_array().cloned().unwrap_or_default();
        expect(!candidates.is_empty(), "no candidates")?;
        candidate = candidates[0]["id"].as_str().map(String::from);
        Ok(format!("{} candidates; {}", candidates.len(), r["rankError"].as_str().unwrap_or("ranked")))
    });
    sleep(Duration::from_millis(1000));
    d.screenshot(out, "4-options");

    run.check("paper-only order guard refuses a ticket over the limit", false, || {
        let Some(id) = &candidate else { return Ok("no Scout candidate without option prices; covered in demo mode".into()) };
        d.js("return api.trading.setLimits({ enabled: true, maxOrderValue: 1 });")?;
        let r = d.in_page("return api.proposeScoutPick(args[0]);", json!(id))?;
        expect(r["ok"] == false, format!("ticket was accepted: {r}"))?;
        Ok(r["error"].as_str().unwrap_or("").into())
    });
    run.check("a ticket within the limits waits for a click and can be declined", false, || {
        let Some(id) = &candidate else { return Ok("no Scout candidate without option prices; covered in demo mode".into()) };
        d.js("return api.trading.setLimits({ enabled: true, maxOrderValue: 1000000, maxDayValue: 1000000 });")?;
        let r = d.in_page("return api.proposeScoutPick(args[0]);", json!(id))?;
        expect(r["ok"] == true, r["error"].to_string())?;
        let t = d.js("return api.trading.get();")?;
        let pending: Vec<&Value> = t["proposals"].as_array().into_iter().flatten().filter(|p| p["status"] == "proposed").collect();
        expect(!pending.is_empty(), "no pending ticket")?;
        d.in_page("return api.trading.decline(args[0]);", pending[0]["id"].clone())?;
        Ok(format!("ticket {}", pending[0]["id"].as_str().unwrap_or("")))
    });

    d.go_to("assistant.html", true)?;
    // The keychain is the real one: never overwrite a key that is already there.
    let real_key = d.js("return api.assistant.state();")?["configured"] == true;
    run.check("assistant asks for the key again after the move", true, || {
        expect(!real_key, "a key is already in the keychain")?;
        let r = d.js("return api.assistant.ask('hello');")?;
        let error = r["error"].as_str().unwrap_or("").to_string();
        expect(error.contains("moved to a new engine"), error.clone())?;
        Ok(error)
    });
    d.screenshot(out, "5-assistant");

    let mut key_set = false;
    run.check("a key saved in Settings goes to the keychain and reaches Anthropic", false, || {
        if real_key {
            return Ok("skipped: a real key is in the keychain".into());
        }
        let set = d.in_page("return api.assistant.setKey(args[0]);", json!(FAKE_KEY))?;
        key_set = true;
        expect(set["ok"] == true, set["error"].to_string())?;
        expect(set["state"]["configured"] == true, "not configured")?;
        let reply = d.js(
            "const done = new Promise((r) => api.assistant.onEvent((e) => { if (e.type === 'done' || e.type === 'error') r(e); }));
             const asked = await api.assistant.ask('Say hi');
             if (!asked.ok) return asked.error;
             const e = await done;
             return e.reply.error ?? e.message ?? 'done';",
        )?;
        let reply = reply.as_str().unwrap_or("").to_string();
        expect(reply.to_lowercase().contains("api key"), reply.clone())?;
        Ok(reply)
    });

    run.check("tray menu lists the watchlist", false, tray_check);

    d.go_to("daytrader.html", true)?;
    run.check("DayTrader starts, decides, logs and stops", true, || {
        let start = d.js("return api.daytrader.start({ symbols: ['AAPL'], brain: 'rules', intervalMin: 5 });")?;
        expect(start["ok"] != false, start["error"].to_string())?;
        expect(d.js("return api.daytrader.get();")?["running"] == true, "not running")?;
        d.js("return api.daytrader.decideNow();")?;
        sleep(Duration::from_millis(1000));
        let lines = d.js("return api.daytrader.get();")?["log"].as_array().map(Vec::len).unwrap_or(0);
        d.js("return api.daytrader.stop(true);")?;
        expect(d.js("return api.daytrader.get();")?["running"] != true, "still running")?;
        Ok(format!("{lines} log lines"))
    });
    d.screenshot(out, "6-daytrader");

    d.go_to("settings.html", true)?;
    run.check("Settings saves app preferences and pushes them", false, || {
        let pushed = d.js("const got = new Promise((r) => api.onAppPrefs(r)); await api.setAppPrefs({ dailySummary: false }); return await got;")?;
        expect(pushed["dailySummary"] == false, pushed.to_string())?;
        d.js("return api.setAppPrefs({ dailySummary: true });")?;
        Ok(String::new())
    });
    run.check("IBKR settings update", false, || {
        let r = d.js("const { settings } = await api.getState(); return api.updateSettings({ ibkr: settings.ibkr });")?;
        Ok(r.to_string().chars().take(80).collect())
    });
    d.screenshot(out, "7-settings");

    run.check("pages can't reach shell-only methods or plugins", false, || {
        let tries = d.js(
            "const invoke = window.__TAURI__.core.invoke;
             const out = [];
             for (const [cmd, a] of [
               ['api', { method: 'set-key', args: ['x'] }],
               ['api', { method: 'tray-state', args: [] }],
               ['plugin:shell|spawn', { program: 'sh', args: [] }],
               ['plugin:notification|notify', { options: { title: 'x' } }],
               ['plugin:dialog|save', { options: {} }],
               ['plugin:autostart|enable', {}],
             ]) {
               try { await invoke(cmd, a); out.push(cmd + ':allowed'); } catch (e) { out.push(cmd + ':refused'); }
             }
             return out;",
        )?;
        let tries: Vec<String> = tries.as_array().unwrap().iter().filter_map(|t| t.as_str().map(String::from)).collect();
        expect(tries.iter().all(|t| t.ends_with(":refused")), tries.join(" "))?;
        Ok(format!("{} refused", tries.len()))
    });
    run.check("the window stays on app pages", false, || {
        let _ = d.js("location.href = 'https://example.com/'; return true;");
        sleep(Duration::from_millis(1500));
        let url = d.url();
        expect(url.contains("localhost"), url.clone())?;
        Ok(url)
    });

    d.go_to("about.html", false)?;
    d.screenshot(out, "8-about");

    d.go_to("daytrader.html", true)?;
    run.check("start at login writes an autostart entry with --hidden, and removes it", false, || {
        // The autostart library always uses ~/.config/autostart, whatever XDG_CONFIG_HOME says.
        let entry = PathBuf::from(std::env::var("HOME").unwrap()).join(".config/autostart/Firn AI.desktop");
        if entry.exists() {
            return Ok("skipped: an entry already exists".into());
        }
        d.js("return api.setAppPrefs({ openAtLogin: true });")?;
        let written = fs::read_to_string(&entry).unwrap_or_default();
        d.js("return api.setAppPrefs({ openAtLogin: false });")?;
        expect(written.contains(&format!("Exec={} --hidden", binary.display())), format!("entry: {written:?}"))?;
        expect(!entry.exists(), "entry not removed")?;
        Ok(String::new())
    });

    run.check("a second launch hands over and exits", false, || {
        let started = Instant::now();
        let status = Command::new(binary).stdout(Stdio::null()).stderr(Stdio::null()).status().map_err(|e| e.to_string())?;
        expect(status.success(), format!("exited with {status}"))?;
        let running = Command::new("pgrep").args(["-fx", &binary.to_string_lossy()]).output().map_err(|e| e.to_string())?;
        let count = String::from_utf8_lossy(&running.stdout).lines().count();
        expect(count == 1, format!("{count} instances"))?;
        Ok(format!("exited after {} ms", started.elapsed().as_millis()))
    });

    if key_set {
        run.check("removing the key clears it from the keychain", false, || {
            let r = d.js("return api.assistant.setKey(null);")?;
            expect(r["ok"] == true && r["state"]["configured"] != true, r.to_string())?;
            key_set = false;
            Ok(String::new())
        });
    }
    if key_set {
        // A check failed half-way: still take the fake key out of the keychain.
        let _ = d.go_to("settings.html", true);
        let _ = d.js("return api.assistant.setKey(null);");
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [binary, out] = args.as_slice() else {
        eprintln!("usage: firn-e2e <firn binary> <output dir>");
        std::process::exit(2);
    };
    let binary = fs::canonicalize(binary).expect("no such binary");
    let out = PathBuf::from(out);
    fs::create_dir_all(&out).unwrap();
    let out = fs::canonicalize(out).unwrap();
    let tws = std::env::var("FIRN_E2E_MODE").as_deref() == Ok("tws");
    let config = out.join("config");
    let csv = out.join("export.csv");
    let _ = fs::remove_file(&csv);
    seed_config(&config, tws);
    let mut driver = start_driver(&config, &csv, tws, &out.join("tauri-driver.log"));

    let http = reqwest::blocking::Client::builder().timeout(Duration::from_secs(120)).build().unwrap();
    let mut run = Run { tws, results: Vec::new() };
    let session = http
        .post(format!("{DRIVER}/session"))
        .json(&json!({ "capabilities": { "alwaysMatch": { "browserName": "wry", "tauri:options": { "application": binary } } } }))
        .send()
        .and_then(|r| r.json::<Value>());
    let outcome = match session {
        Ok(v) if v["value"]["sessionId"].is_string() => {
            let d = Driver { http, sid: v["value"]["sessionId"].as_str().unwrap().to_string() };
            let _ = d.wd("POST", &format!("/session/{}/timeouts", d.sid), Some(json!({ "script": 90000 })));
            let r = checks(&d, &mut run, &binary, &out, &csv);
            let _ = d.wd("DELETE", &format!("/session/{}", d.sid), None);
            r
        }
        Ok(v) => Err(format!("no session: {v}")),
        Err(e) => Err(format!("no session: {e}")),
    };
    let _ = driver.kill();
    let _ = driver.wait();
    let _ = Command::new("pkill").args(["-x", "WebKitWebDriver"]).status();

    if let Err(e) = outcome {
        println!("STOPPED: {e}");
    }
    fs::write(out.join("results.json"), serde_json::to_string_pretty(&run.results).unwrap()).unwrap();
    let failed = run.results.iter().filter(|r| r["ok"] != true).count();
    println!("\n{}/{} passed", run.results.len() - failed, run.results.len());
    // No results at all means the app never came up: that fails too.
    std::process::exit(if failed == 0 && !run.results.is_empty() { 0 } else { 1 });
}
