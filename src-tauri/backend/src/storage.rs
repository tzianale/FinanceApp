//! The settings file: the watchlist, IBKR connection settings, app
//! preferences and small values. Same JSON layout as electron-store/conf
//! (`config.json`, or `demo.json` for the demo), written atomically and
//! readable by this user only.

use crate::stock::Stock;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// TWS paper trading port; IB Gateway uses 4002 (paper) and 4001 (live), TWS live 7496.
pub fn default_ibkr() -> Value {
    json!({ "host": "127.0.0.1", "port": 7497, "clientId": 17 })
}

/// closeToTray: closing the window keeps the app (and alerts) running in the tray.
/// trayHintShown: whether the "still running in the tray" notice was shown once.
/// notifyFills: a notification when an order fills. dailySummary: one after the markets close.
pub const APP_PREFS: &[(&str, bool)] =
    &[("closeToTray", true), ("openAtLogin", false), ("trayHintShown", false), ("notifyFills", true), ("dailySummary", true)];

pub struct Storage {
    path: PathBuf,
    doc: Mutex<Map<String, Value>>,
}

impl Storage {
    /// Opens `<dir>/<name>.json`; a missing or unreadable file starts empty.
    pub fn open(dir: &Path, name: &str) -> Self {
        let path = dir.join(format!("{name}.json"));
        let doc = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        let storage = Storage { path, doc: Mutex::new(doc) };
        storage.migrate_legacy_data();
        storage
    }

    /// In memory only, for tests.
    #[cfg(test)]
    pub fn memory(doc: Value) -> Self {
        let storage = Storage { path: PathBuf::new(), doc: Mutex::new(doc.as_object().cloned().unwrap_or_default()) };
        storage.migrate_legacy_data();
        storage
    }

    fn get(&self, key: &str) -> Option<Value> {
        let doc = self.doc.lock().unwrap();
        let mut parts = key.split('.');
        let mut cur = doc.get(parts.next()?)?;
        for p in parts {
            cur = cur.get(p)?;
        }
        Some(cur.clone())
    }

    fn set(&self, key: &str, value: Value) {
        let mut doc = self.doc.lock().unwrap();
        match key.split_once('.') {
            None => {
                doc.insert(key.to_string(), value);
            }
            Some((outer, inner)) => {
                let entry = doc.entry(outer.to_string()).or_insert_with(|| json!({}));
                if !entry.is_object() {
                    *entry = json!({});
                }
                entry.as_object_mut().unwrap().insert(inner.to_string(), value);
            }
        }
        self.write(&doc);
    }

    fn delete(&self, key: &str) -> bool {
        let mut doc = self.doc.lock().unwrap();
        let removed = doc.remove(key).is_some();
        if removed {
            self.write(&doc);
        }
        removed
    }

    fn write(&self, doc: &Map<String, Value>) {
        if self.path.as_os_str().is_empty() {
            return;
        }
        if let Err(e) = write_atomic(&self.path, doc) {
            eprintln!("Couldn't save {}: {e}", self.path.display());
        }
    }

    pub fn load_watchlist(&self) -> Vec<Stock> {
        self.get("watchlist").and_then(|v| v.as_array().cloned()).unwrap_or_default().iter().filter_map(Stock::from_saved).collect()
    }

    pub fn save_watchlist(&self, stocks: &[Stock]) {
        self.set("watchlist", Value::Array(stocks.iter().map(Stock::to_stored).collect()));
    }

    /// `{ ibkr: { host, port, clientId } }` with defaults filled in.
    pub fn get_settings(&self) -> Value {
        let mut ibkr = default_ibkr();
        if let Some(Value::Object(saved)) = self.get("settings.ibkr") {
            for (k, v) in saved {
                ibkr[k] = v;
            }
        }
        json!({ "ibkr": ibkr })
    }

    pub fn set_settings(&self, settings: Value) {
        self.set("settings", settings);
    }

    /// App behaviour, separate from the price feed so changing it doesn't reconnect.
    pub fn get_app_prefs(&self) -> Value {
        let saved = self.get("appPrefs").unwrap_or(Value::Null);
        let mut prefs = Map::new();
        for (k, default) in APP_PREFS {
            prefs.insert(k.to_string(), Value::Bool(saved[*k].as_bool().unwrap_or(*default)));
        }
        Value::Object(prefs)
    }

    pub fn set_app_prefs(&self, changes: &Value) -> Value {
        let mut next = self.get_app_prefs();
        for (k, _) in APP_PREFS {
            if let Some(b) = changes[*k].as_bool() {
                next[*k] = Value::Bool(b);
            }
        }
        self.set("appPrefs", next.clone());
        next
    }

    /// Small values the app keeps for itself, like the day the last summary went out.
    pub fn get_value(&self, key: &str) -> Option<Value> {
        self.get(&format!("values.{key}")).filter(|v| !v.is_null())
    }

    pub fn set_value(&self, key: &str, value: Value) {
        self.set(&format!("values.{key}"), value);
    }

    /// Moves data saved by version 1.0 into the current layout.
    fn migrate_legacy_data(&self) {
        if let (Some(Value::Array(symbols)), None) = (self.get("usedsymbols"), self.get("watchlist")) {
            let old = self.get("stocks").and_then(|v| v.as_array().cloned()).unwrap_or_default();
            let watchlist: Vec<Value> = symbols
                .iter()
                .filter_map(|s| s.as_str())
                .map(|symbol| {
                    let price = old
                        .iter()
                        .find(|o| o["symbol"] == symbol)
                        .and_then(|o| match &o["price"] {
                            Value::Number(n) => n.as_f64(),
                            Value::String(s) => parse_float(s),
                            _ => None,
                        })
                        .filter(|p| p.is_finite());
                    json!({ "symbol": symbol, "price": price, "updatedAt": null, "currency": "USD" })
                })
                .collect();
            self.set("watchlist", Value::Array(watchlist));
        }
        self.delete("usedsymbols");
        self.delete("stocks");
        // Finnhub was removed in 1.5: forget its key and the feed choice.
        for key in ["apikey", "apiKey", "apiKeyEncrypted"] {
            self.delete(key);
        }
        if let Some(Value::Object(mut settings)) = self.get("settings") {
            if settings.remove("provider").is_some() {
                self.set("settings", Value::Object(settings));
            }
        }
    }
}

/// `parseFloat`: the longest number at the start of the text.
fn parse_float(s: &str) -> Option<f64> {
    let t = s.trim_start();
    let end = t
        .char_indices()
        .take_while(|(i, c)| c.is_ascii_digit() || *c == '.' || (*i == 0 && (*c == '-' || *c == '+')))
        .map(|(i, c)| i + c.len_utf8())
        .last()?;
    t[..end].parse().ok()
}

fn write_atomic(path: &Path, doc: &Map<String, Value>) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut text = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b"\t");
    let mut ser = serde_json::Serializer::with_formatter(&mut text, formatter);
    serde::Serialize::serialize(doc, &mut ser).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Balances and orders: readable by this user only.
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(&text)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_on_disk_with_private_mode() {
        let dir = tempfile::tempdir().unwrap();
        let s = Storage::open(dir.path(), "config");
        let mut aapl = Stock::new("AAPL");
        aapl.price = Some(12.5);
        s.save_watchlist(&[aapl]);
        s.set_app_prefs(&json!({ "closeToTray": false, "bogus": true, "notifyFills": "yes" }));
        s.set_value("lastSummaryDay", json!("2026-12-21"));
        let again = Storage::open(dir.path(), "config");
        assert_eq!(again.load_watchlist()[0].price, Some(12.5));
        assert_eq!(again.get_app_prefs(), json!({ "closeToTray": false, "openAtLogin": false, "trayHintShown": false, "notifyFills": true, "dailySummary": true }));
        assert_eq!(again.get_value("lastSummaryDay"), Some(json!("2026-12-21")));
        assert_eq!(again.get_value("missing"), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("config.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn settings_have_defaults_and_keep_unknown_keys() {
        let s = Storage::memory(json!({ "settings": { "ibkr": { "port": 4002 } }, "__internal__": { "migrations": {} } }));
        assert_eq!(s.get_settings(), json!({ "ibkr": { "host": "127.0.0.1", "port": 4002, "clientId": 17 } }));
        assert!(s.get("__internal__").is_some());
    }

    #[test]
    fn migrates_version_one_data() {
        let s = Storage::memory(json!({
            "usedsymbols": ["AAPL", "MSFT"],
            "stocks": [{ "symbol": "AAPL", "price": "123.45" }],
            "apiKey": "x",
            "settings": { "provider": "finnhub", "ibkr": { "port": 4001 } }
        }));
        let list = s.load_watchlist();
        assert_eq!(list.iter().map(|x| (x.symbol.as_str(), x.price)).collect::<Vec<_>>(), vec![("AAPL", Some(123.45)), ("MSFT", None)]);
        assert!(s.get("usedsymbols").is_none() && s.get("stocks").is_none() && s.get("apiKey").is_none());
        assert_eq!(s.get("settings"), Some(json!({ "ibkr": { "port": 4001 } })));
    }
}
