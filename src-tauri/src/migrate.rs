//! First start: carry the Electron app's settings over.

use serde_json::Value;
use std::fs;
use std::path::Path;

/// Folder names the Electron app used, newest last; "Finance App" wins when it exists,
/// as in main.js.
const LEGACY: [&str; 2] = ["Finance App", "Firn AI"];
const FILES: [&str; 2] = ["config.json", "demo.json"];

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CarryOver {
    pub copied: bool,
    /// A safeStorage-encrypted API key was left behind: ask for it once more.
    pub key_dropped: bool,
}

/// Copies config.json and demo.json from the Electron userData folder under
/// `app_data` into `new_dir`, once: nothing happens when `new_dir` already
/// has a config.json. The old folder stays as it was.
pub fn carry_over(new_dir: &Path, app_data: &Path) -> Result<CarryOver, String> {
    let mut result = CarryOver::default();
    if new_dir.join("config.json").exists() {
        return Ok(result);
    }
    let Some(old_dir) = LEGACY.iter().map(|n| app_data.join(n)).find(|d| d.join("config.json").exists() || d.join("demo.json").exists())
    else {
        return Ok(result);
    };
    fs::create_dir_all(new_dir).map_err(|e| e.to_string())?;
    for file in FILES {
        let from = old_dir.join(file);
        let Ok(text) = fs::read_to_string(&from) else { continue };
        let Ok(mut json) = serde_json::from_str::<Value>(&text) else { continue };
        if let Some(values) = json.get_mut("values").and_then(Value::as_object_mut) {
            let had_key = values.remove("assistantKey").is_some_and(|v| !v.is_null());
            if had_key {
                values.insert("keyMoved".into(), Value::Bool(true));
                result.key_dropped = true;
            }
        }
        write_private(&new_dir.join(file), &serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?)?;
        result.copied = true;
    }
    Ok(result)
}

/// Balances and orders: readable by this user only.
fn write_private(path: &Path, text: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())
    }
    #[cfg(not(unix))]
    fs::write(path, text).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write(dir: &Path, file: &str, v: Value) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(file), v.to_string()).unwrap();
    }
    fn read(dir: &Path, file: &str) -> Value {
        serde_json::from_str(&fs::read_to_string(dir.join(file)).unwrap()).unwrap()
    }

    #[test]
    fn copies_settings_and_drops_the_encrypted_key() {
        let t = tempfile::tempdir().unwrap();
        let (data, new) = (t.path(), t.path().join("ai.firn.desktop"));
        write(&data.join("Finance App"), "config.json", json!({"watchlist":[{"symbol":"AAPL"}],"values":{"assistantKey":"djEwX...","proposals":[1]}}));
        write(&data.join("Finance App"), "demo.json", json!({"watchlist":[]}));

        let r = carry_over(&new, data).unwrap();
        assert_eq!(r, CarryOver { copied: true, key_dropped: true });
        let c = read(&new, "config.json");
        assert_eq!(c["watchlist"][0]["symbol"], "AAPL");
        assert_eq!(c["values"]["proposals"], json!([1]));
        assert!(c["values"].get("assistantKey").is_none());
        assert_eq!(c["values"]["keyMoved"], true);
        assert!(new.join("demo.json").exists());
        // The old folder is untouched.
        assert!(read(&data.join("Finance App"), "config.json")["values"]["assistantKey"].is_string());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(new.join("config.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn no_key_means_no_key_moved_flag() {
        let t = tempfile::tempdir().unwrap();
        write(&t.path().join("Firn AI"), "config.json", json!({"values":{"assistantKey":null}}));
        let new = t.path().join("new");
        assert_eq!(carry_over(&new, t.path()).unwrap(), CarryOver { copied: true, key_dropped: false });
        assert!(read(&new, "config.json")["values"].get("keyMoved").is_none());
    }

    #[test]
    fn prefers_finance_app_and_runs_once() {
        let t = tempfile::tempdir().unwrap();
        write(&t.path().join("Finance App"), "config.json", json!({"from":"finance"}));
        write(&t.path().join("Firn AI"), "config.json", json!({"from":"firn"}));
        let new = t.path().join("new");
        carry_over(&new, t.path()).unwrap();
        assert_eq!(read(&new, "config.json")["from"], "finance");

        write(&t.path().join("Finance App"), "config.json", json!({"from":"changed"}));
        assert_eq!(carry_over(&new, t.path()).unwrap(), CarryOver::default());
        assert_eq!(read(&new, "config.json")["from"], "finance");
    }

    #[test]
    fn nothing_to_carry_over() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(carry_over(&t.path().join("new"), t.path()).unwrap(), CarryOver::default());
    }
}
