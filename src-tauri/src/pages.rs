//! Which URLs the window may show: only the app's own pages.

use url::Url;

pub const PAGES: [&str; 8] = [
    "index.html",
    "portfolio.html",
    "discover.html",
    "options.html",
    "assistant.html",
    "daytrader.html",
    "settings.html",
    "about.html",
];

/// True for the app's own pages on the app origin (`tauri://localhost` on
/// macOS and Linux, `http://tauri.localhost` on Windows), plus the dev server.
pub fn is_app_page(url: &Url) -> bool {
    let origin_ok = match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        _ => false,
    };
    if !origin_ok || url.port().is_some() {
        return false;
    }
    let path = url.path().trim_start_matches('/');
    let page = if path.is_empty() { "index.html" } else { path };
    PAGES.contains(&page)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(s: &str) -> bool {
        is_app_page(&Url::parse(s).unwrap())
    }

    #[test]
    fn accepts_own_pages() {
        assert!(ok("tauri://localhost/index.html"));
        assert!(ok("tauri://localhost/"));
        assert!(ok("http://tauri.localhost/settings.html"));
        assert!(ok("tauri://localhost/daytrader.html#log"));
    }

    #[test]
    fn rejects_everything_else() {
        assert!(!ok("https://example.com/index.html"));
        assert!(!ok("file:///home/u/renderer/index.html"));
        assert!(!ok("tauri://localhost/output.css"));
        assert!(!ok("tauri://localhost/fonts/../index.html.evil"));
        assert!(!ok("http://tauri.localhost:8080/index.html"));
        assert!(!ok("tauri://evil/index.html"));
    }
}
