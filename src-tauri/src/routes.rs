//! The routing table for `window.api`: each method is handled in Rust or
//! forwarded to the Node sidecar. Porting a module to Rust means adding a
//! variant here and moving its methods to it.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Sidecar,
    /// Save dialog in Rust, file content from the sidecar.
    ExportCsv,
    /// Saved by the sidecar; Rust applies autostart.
    SetAppPrefs,
    /// The key goes to the OS keychain; the sidecar gets it in memory.
    SetKey,
}

const SIDECAR: &[&str] = &[
    "get-state",
    "add-stock",
    "remove-stock",
    "update-settings",
    "get-portfolio",
    "set-alert",
    "get-history",
    "search-symbols",
    "get-option-chain",
    "get-trading",
    "set-trading-limits",
    "confirm-proposal",
    "decline-proposal",
    "cancel-proposal",
    "assistant-state",
    "daytrader-state",
    "daytrader-start",
    "daytrader-stop",
    "daytrader-decide-now",
    "scout-options",
    "scout-propose",
    "assistant-ask",
    "assistant-stop",
    "assistant-reset",
    "assistant-set-model",
    "scan-market",
];

/// The route for a method the pages call; None for anything else, including
/// the sidecar's shell-only methods (set-key, csv-file, shutdown, ...).
pub fn route(method: &str) -> Option<Route> {
    match method {
        "export-csv" => Some(Route::ExportCsv),
        "set-app-prefs" => Some(Route::SetAppPrefs),
        "assistant-set-key" => Some(Route::SetKey),
        m if SIDECAR.contains(&m) => Some(Route::Sidecar),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_preload_channel_has_a_route() {
        let preload = include_str!("../../preload.cjs");
        let mut count = 0;
        for part in preload.split("ipcRenderer.invoke(\"").skip(1) {
            let channel = &part[..part.find('"').unwrap()];
            assert!(route(channel).is_some(), "no route for {channel}");
            count += 1;
        }
        assert_eq!(count, 29, "preload.cjs gained or lost a channel");
    }

    #[test]
    fn shell_only_methods_are_not_reachable() {
        for m in ["set-key", "csv-file", "shutdown", "tray-state", "rm-rf", ""] {
            assert_eq!(route(m), None, "{m}");
        }
    }
}
