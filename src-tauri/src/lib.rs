//! Firn AI's Tauri shell. The pages call one command, `api`; `routes` decides
//! whether the shell handles a method or passes it to the backend crate.

mod keys;
mod migrate;
mod pages;
mod routes;
mod tray;

use routes::Route;
use serde_json::{json, Value};
use firn_backend::backend::{Backend, Config};
use std::sync::{Arc, Mutex};
use tauri::webview::NewWindowResponse;
use tauri::window::Color;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

const HIDDEN_FLAG: &str = "--hidden";

/// The latest app preferences from the backend.
struct Prefs(Mutex<Value>);

/// The backend, in-process.
struct Api(Arc<Backend>);

fn backend(app: &AppHandle) -> Arc<Backend> {
    app.state::<Api>().0.clone()
}

/// A backend event: notifications and the tray here, the rest to the window.
fn on_event(app: &AppHandle, channel: &str, payload: Value) {
    match channel {
        "notify" => {
            let focused = app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
            if payload["onlyIfUnfocused"] == true && focused {
                return;
            }
            notify(app, payload["title"].as_str().unwrap_or("Firn AI"), payload["body"].as_str().unwrap_or(""));
        }
        "tray" => {
            *app.state::<Prefs>().0.lock().unwrap() = payload["prefs"].clone();
            tray::update(app, payload);
        }
        _ => {
            if channel == "app-prefs" {
                *app.state::<Prefs>().0.lock().unwrap() = payload.clone();
            }
            let _ = app.emit_to("main", channel, payload);
        }
    }
}

/// Hands the keychain's key to the backend, applies autostart and draws the tray.
async fn ready(app: &AppHandle) {
    let backend = backend(app);
    // The key lives in the keychain; the backend only keeps it in memory.
    if let Ok(Some(key)) = keys::get() {
        let _ = backend.call("set-key", json!([key])).await;
    }
    let state = backend.tray_state();
    *app.state::<Prefs>().0.lock().unwrap() = state["prefs"].clone();
    sync_autostart(app, &state["prefs"]);
    tray::refresh(app, state);
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

/// Shows the window, creating it if it was closed.
pub(crate) fn open_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let _ = build_window(app, true);
}

fn open_external(url: &url::Url) {
    if url.scheme() == "https" {
        let _ = opener::open_browser(url.as_str());
    }
}

fn build_window(app: &AppHandle, visible: bool) -> tauri::Result<tauri::WebviewWindow> {
    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Firn AI")
        .inner_size(1100.0, 720.0)
        .min_inner_size(720.0, 480.0)
        .background_color(Color(0xee, 0xf4, 0xfb, 0xff))
        .visible(visible)
        // Keep the window on the app's own pages; open web links in the browser.
        .on_navigation(|url| {
            if pages::is_app_page(url) {
                return true;
            }
            open_external(url);
            false
        })
        .on_new_window(|url, _| {
            open_external(&url);
            NewWindowResponse::Deny
        })
        .build()
}

pub(crate) fn tray_menu_clicked(app: &AppHandle, id: &str) {
    let prefs = app.state::<Prefs>().0.lock().unwrap().clone();
    match id {
        "quit" => app.exit(0),
        "close-to-tray" => spawn_set_prefs(app, json!({ "closeToTray": prefs["closeToTray"] != true })),
        "open-at-login" => spawn_set_prefs(app, json!({ "openAtLogin": prefs["openAtLogin"] != true })),
        _ => open_window(app),
    }
}

fn spawn_set_prefs(app: &AppHandle, changes: Value) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = set_app_prefs(&app, json!([changes])).await;
    });
}

/// Saved by the backend; autostart and the tray applied here.
async fn set_app_prefs(app: &AppHandle, args: Value) -> Result<Value, String> {
    let backend = backend(app);
    let prefs = backend.call("set-app-prefs", args.clone()).await?;
    if args[0].get("openAtLogin").is_some() {
        sync_autostart(app, &prefs);
    }
    tray::refresh(app, backend.tray_state());
    Ok(prefs)
}

fn sync_autostart(app: &AppHandle, prefs: &Value) {
    let want = prefs["openAtLogin"] == true;
    let launcher = app.autolaunch();
    if launcher.is_enabled().unwrap_or(!want) != want {
        let result = if want { launcher.enable() } else { launcher.disable() };
        if let Err(e) = result {
            eprintln!("Start at login: {e}");
        }
    }
}

async fn set_key(app: &AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let backend = backend(app);
    match args.first() {
        Some(Value::String(key)) => {
            let result = backend.call("set-key", json!([key])).await?;
            if result["ok"] == true {
                if let Err(e) = keys::set(Some(key.trim())) {
                    eprintln!("Keychain: {e}");
                    let _ = backend.call("set-key", json!([null])).await;
                    return Ok(json!({ "ok": false, "error": "This system can't store the key safely." }));
                }
            }
            Ok(result)
        }
        _ => {
            keys::set(None)?;
            backend.call("set-key", json!([null])).await
        }
    }
}

async fn export_csv(app: &AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let backend = backend(app);
    let file = backend.call("csv-file", json!([args.first().cloned().unwrap_or(Value::Null)])).await?;
    let (Some(filename), Some(text)) = (file["filename"].as_str(), file["text"].as_str()) else {
        return Ok(json!({ "ok": false, "error": "Nothing to export yet." }));
    };
    let (filename, text) = (filename.to_string(), text.to_string());
    // Debug builds only: end-to-end tests can't click the native dialog.
    #[cfg(debug_assertions)]
    if let Ok(path) = std::env::var("FIRN_E2E_SAVE_PATH") {
        std::fs::write(&path, format!("\u{FEFF}{text}")).map_err(|e| e.to_string())?;
        return Ok(json!({ "ok": true, "filePath": path }));
    }
    let app_ = app.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app_.dialog().file().set_file_name(&filename).add_filter("CSV", &["csv"]);
        if let Ok(docs) = app_.path().document_dir() {
            dialog = dialog.set_directory(docs);
        }
        if let Some(window) = app_.get_webview_window("main") {
            dialog = dialog.set_parent(&window);
        }
        dialog.blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(path) = chosen.and_then(|p| p.into_path().ok()) else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    // A byte-order mark so Excel reads the file as UTF-8.
    std::fs::write(&path, format!("\u{FEFF}{text}")).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "filePath": path }))
}

/// The one command the pages may call: `window.api` methods by their old IPC channel name.
#[tauri::command]
async fn api(app: AppHandle, webview: tauri::Webview, method: String, args: Vec<Value>) -> Result<Value, String> {
    // Only the app's own pages, in the main window, may call into the app.
    let page_ok = webview.label() == "main" && webview.url().map(|u| pages::is_app_page(&u)).unwrap_or(false);
    if !page_ok {
        return Err("Blocked: not an app page.".into());
    }
    match routes::route(&method) {
        None => Err(format!("Unknown method: {method}")),
        Some(Route::Backend) => backend(&app).call(&method, Value::Array(args)).await,
        Some(Route::SetAppPrefs) => set_app_prefs(&app, Value::Array(args)).await,
        Some(Route::SetKey) => set_key(&app, args).await,
        Some(Route::ExportCsv) => export_csv(&app, args).await,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // First, so a second launch hands over before anything else starts.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| open_window(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![HIDDEN_FLAG])))
        .invoke_handler(tauri::generate_handler![api])
        .on_window_event(|window, event| {
            // With the tray on, closing the window hides it so prices and alerts keep running.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let prefs = app.state::<Prefs>().0.lock().unwrap().clone();
                if prefs["closeToTray"] == false || !app.state::<tray::Tray>().exists() {
                    return;
                }
                api.prevent_close();
                let _ = window.hide();
                if prefs["trayHintShown"] != true {
                    let place = if cfg!(target_os = "macos") { "menu bar" } else { "system tray" };
                    notify(app, "Firn AI is still running", &format!("Prices and alerts keep updating. Open it again or quit from the {place} icon."));
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = backend(&app).call("set-app-prefs", json!([{ "trayHintShown": true }])).await;
                    });
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = app.path().app_config_dir()?;
            let carried = migrate::carry_over(&data_dir, &app.path().config_dir()?).unwrap_or_else(|e| {
                eprintln!("Couldn't carry the old settings over: {e}");
                Default::default()
            });
            std::fs::create_dir_all(&data_dir)?;
            let demo = std::env::var("FINANCEAPP_DEMO").as_deref() == Ok("1");
            let events = handle.clone();
            let api = Backend::new(Config { data_dir, demo, keychain: keys::available() }, Arc::new(move |channel, payload| on_event(&events, channel, payload)));
            app.manage(Api(api));
            app.manage(Prefs(Mutex::new(json!({ "closeToTray": true }))));
            app.manage(tray::Tray(Mutex::new(Default::default())));

            // Some Linux desktops have no tray; the app then works like a normal window app.
            if let Err(e) = tray::create(&handle) {
                eprintln!("Tray unavailable: {e}");
            }
            let hidden = std::env::args().any(|a| a == HIDDEN_FLAG) && app.state::<tray::Tray>().exists();
            build_window(&handle, !hidden)?;

            tauri::async_runtime::spawn(async move {
                backend(&handle).start();
                ready(&handle).await;
                if carried.key_dropped {
                    notify(&handle, "Paste your Claude API key once more", "Firn AI moved to a new engine and can't read the saved key. Add it again in Settings; it's now kept in your system keychain.");
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Firn AI");

    app.run(|app, event| match event {
        // macOS keeps running in the menu bar when the window closes, like main.js did.
        RunEvent::ExitRequested { api, code: None, .. } if cfg!(target_os = "macos") && app.state::<tray::Tray>().exists() => {
            api.prevent_exit();
        }
        RunEvent::Exit => {
            backend(app).shutdown();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => open_window(app),
        _ => {}
    });
}
