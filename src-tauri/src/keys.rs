//! The Claude API key in the OS keychain (Keychain, Credential Manager, Secret Service).

const SERVICE: &str = "ai.firn.desktop";
const USER: &str = "anthropic-api-key";

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, USER).map_err(|e| e.to_string())
}

pub fn get() -> Result<Option<String>, String> {
    match entry()?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn set(key: Option<&str>) -> Result<(), String> {
    let entry = entry()?;
    match key {
        Some(key) => entry.set_password(key).map_err(|e| e.to_string()),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        },
    }
}

/// Whether the keychain can be reached at all.
pub fn available() -> bool {
    get().is_ok()
}
