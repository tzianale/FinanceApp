//! Tray (menu bar) icon with the watchlist at a glance. The backend sends the
//! formatted lines (src/trayformat.mjs); this draws them. Rebuilding the menu
//! while it is open can close it on some desktops, so it is rebuilt at most
//! every 3 seconds, and only when its text changed (as in src/tray.mjs).

use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

const MIN_REFRESH: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct TrayState {
    icon: Option<TrayIcon>,
    latest: Option<Value>,
    last_menu_key: String,
    last_render: Option<Instant>,
    timer: bool,
}

pub struct Tray(pub Mutex<TrayState>);

impl Tray {
    pub fn exists(&self) -> bool {
        self.0.lock().unwrap().icon.is_some()
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    let icon = Image::from_bytes(include_bytes!("../../assets/trayTemplate@2x.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = Image::from_bytes(include_bytes!("../../assets/tray.png"))?;
    let menu = Menu::with_items(app, &[&MenuItem::with_id(app, "open", "Open Firn AI", true, None::<&str>)?])?;
    let builder = TrayIconBuilder::with_id("main");
    // macOS tints template images to match the menu bar; elsewhere use the coloured icon.
    #[cfg(target_os = "macos")]
    let builder = builder.icon_templated(icon);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.icon(icon);
    let tray = builder
        .tooltip("Firn AI")
        .menu(&menu)
        // Left click opens the window on Windows; macOS and Linux show the menu.
        .show_menu_on_left_click(cfg!(not(target_os = "windows")))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                crate::open_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| crate::tray_menu_clicked(app, event.id().as_ref()))
        .build(app)?;
    app.state::<Tray>().0.lock().unwrap().icon = Some(tray);
    Ok(())
}

/// A new state from the backend: {tooltip, title, lines, statusLabel, prefs}.
pub fn update(app: &AppHandle, state: Value) {
    let tray = app.state::<Tray>();
    let wait = {
        let mut t = tray.0.lock().unwrap();
        if t.icon.is_none() {
            return;
        }
        t.latest = Some(state);
        if t.timer {
            return;
        }
        t.timer = true;
        t.last_render.map(|at| MIN_REFRESH.saturating_sub(at.elapsed())).unwrap_or_default()
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(wait).await;
        render(&app);
    });
}

/// Rebuild right away, e.g. after a settings change.
pub fn refresh(app: &AppHandle, state: Value) {
    {
        let tray = app.state::<Tray>();
        let mut t = tray.0.lock().unwrap();
        t.latest = Some(state);
        t.last_menu_key.clear();
    }
    render(app);
}

fn render(app: &AppHandle) {
    let tray = app.state::<Tray>();
    let mut t = tray.0.lock().unwrap();
    t.timer = false;
    t.last_render = Some(Instant::now());
    let (Some(icon), Some(state)) = (t.icon.clone(), t.latest.clone()) else { return };
    let _ = icon.set_tooltip(state["tooltip"].as_str());
    #[cfg(target_os = "macos")]
    let _ = icon.set_title(state["title"].as_str());

    let key = serde_json::to_string(&(&state["lines"], &state["statusLabel"], &state["prefs"])).unwrap_or_default();
    if key == t.last_menu_key {
        return;
    }
    t.last_menu_key = key;
    drop(t);
    if let Ok(menu) = build_menu(app, &state) {
        let _ = icon.set_menu(Some(menu));
    }
}

fn build_menu(app: &AppHandle, state: &Value) -> tauri::Result<Menu<Wry>> {
    let lines: Vec<String> = state["lines"].as_array().map(|a| a.iter().filter_map(|l| l.as_str().map(String::from)).collect()).unwrap_or_default();
    let prefs = &state["prefs"];
    let mut items: Vec<Box<dyn IsMenuItem<Wry>>> = vec![
        Box::new(MenuItem::with_id(app, "open", "Open Firn AI", true, None::<&str>)?),
        Box::new(PredefinedMenuItem::separator(app)?),
    ];
    if lines.is_empty() {
        items.push(Box::new(MenuItem::with_id(app, "none", "No stocks on your watchlist", false, None::<&str>)?));
    }
    for (i, line) in lines.iter().enumerate() {
        items.push(Box::new(MenuItem::with_id(app, format!("stock-{i}"), line, true, None::<&str>)?));
    }
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(MenuItem::with_id(app, "status", state["statusLabel"].as_str().unwrap_or(""), false, None::<&str>)?));
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(CheckMenuItem::with_id(app, "close-to-tray", "Keep running when the window is closed", true, prefs["closeToTray"] == true, None::<&str>)?));
    items.push(Box::new(CheckMenuItem::with_id(app, "open-at-login", "Start at login", true, prefs["openAtLogin"] == true, None::<&str>)?));
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(MenuItem::with_id(app, "quit", "Quit Firn AI", true, None::<&str>)?));
    let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|b| b.as_ref()).collect();
    Menu::with_items(app, &refs)
}
