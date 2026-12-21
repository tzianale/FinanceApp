//! The Node backend, run as a sidecar until its modules are ported to Rust.
//!
//! Each launch gets a random token, handed over on stdin with the data folder.
//! The sidecar listens on 127.0.0.1 on a random port and rejects requests
//! without the token. If it exits unexpectedly it is restarted, at most
//! `MAX_RESTARTS` times in `RESTART_WINDOW`.

use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const MAX_RESTARTS: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(300);
const READY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct Conn {
    port: u16,
    token: String,
}

pub struct Backend {
    conn: Mutex<Option<Conn>>,
    child: Mutex<Option<CommandChild>>,
    generation: AtomicU64,
    restarts: Mutex<Vec<Instant>>,
    stopping: AtomicBool,
    given_up: AtomicBool,
    http: reqwest::Client,
    pub demo: bool,
    pub data_dir: PathBuf,
    pub keychain: bool,
}

/// What the shell does with the sidecar's events and lifecycle.
pub trait Host: Send + Sync + 'static {
    fn event(&self, app: &AppHandle, channel: &str, payload: Value);
    fn ready(&self, app: &AppHandle, restarted: bool);
    fn gave_up(&self, app: &AppHandle);
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("no system randomness");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl Backend {
    pub fn new(demo: bool, data_dir: PathBuf, keychain: bool) -> Self {
        Backend {
            conn: Mutex::new(None),
            child: Mutex::new(None),
            generation: AtomicU64::new(0),
            restarts: Mutex::new(Vec::new()),
            stopping: AtomicBool::new(false),
            given_up: AtomicBool::new(false),
            // No proxy: this only ever talks to 127.0.0.1.
            http: reqwest::Client::builder().no_proxy().build().expect("http client"),
            demo,
            data_dir,
            keychain,
        }
    }

    /// Calls a backend method; `args` is the JSON array of arguments.
    pub async fn call(&self, method: &str, args: Value) -> Result<Value, String> {
        let conn = self.wait_for_conn().await?;
        let res = self
            .http
            .post(format!("http://127.0.0.1:{}/call", conn.port))
            .bearer_auth(&conn.token)
            .json(&json!({ "method": method, "args": args }))
            .send()
            .await
            .map_err(|_| "Backend restarting…".to_string())?;
        if !res.status().is_success() {
            return Err(format!("Backend refused the call ({}).", res.status()));
        }
        let body: Value = res.json().await.map_err(|e| e.to_string())?;
        if body["ok"] == Value::Bool(true) {
            Ok(body["value"].clone())
        } else {
            Err(body["error"].as_str().unwrap_or("Backend error").to_string())
        }
    }

    /// The connection, waiting up to READY_TIMEOUT while the sidecar (re)starts.
    async fn wait_for_conn(&self) -> Result<Conn, String> {
        let started = Instant::now();
        loop {
            if let Some(conn) = self.conn.lock().unwrap().clone() {
                return Ok(conn);
            }
            if self.given_up.load(Ordering::SeqCst) || self.stopping.load(Ordering::SeqCst) {
                return Err("Backend stopped; restart Firn AI.".into());
            }
            if started.elapsed() > READY_TIMEOUT {
                return Err("Backend restarting…".into());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Starts the sidecar and waits until it listens. Boxed: a restart starts it again.
    pub fn start<H: Host>(app: &AppHandle, host: &'static H, restarted: bool) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> {
        Box::pin(Self::start_inner(app.clone(), host, restarted))
    }

    async fn start_inner<H: Host>(app: AppHandle, host: &'static H, restarted: bool) -> Result<(), String> {
        let app = &app;
        let backend = app.state::<Backend>();
        let token = new_token();
        let (mut rx, mut child) = command(app)?.spawn().map_err(|e| format!("Couldn't start the backend: {e}"))?;
        let config = json!({
            "token": token,
            "dataDir": backend.data_dir,
            "demo": backend.demo,
            "keychain": backend.keychain,
        });
        child.write(format!("{config}\n").as_bytes()).map_err(|e| e.to_string())?;

        let port = tokio::time::timeout(READY_TIMEOUT, async {
            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stdout(line) => {
                        if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                            if v["ready"] == Value::Bool(true) {
                                return v["port"].as_u64().map(|p| p as u16);
                            }
                        }
                    }
                    CommandEvent::Stderr(line) => eprintln!("[backend] {}", String::from_utf8_lossy(&line).trim_end()),
                    CommandEvent::Terminated(_) | CommandEvent::Error(_) => return None,
                    _ => {}
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        let Some(port) = port else {
            let _ = child.kill();
            return Err("The backend didn't start.".into());
        };

        let generation = backend.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *backend.conn.lock().unwrap() = Some(Conn { port, token: token.clone() });
        *backend.child.lock().unwrap() = Some(child);

        // Logs, and restart when it exits.
        let app_ = app.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stderr(line) => eprintln!("[backend] {}", String::from_utf8_lossy(&line).trim_end()),
                    CommandEvent::Terminated(status) => {
                        eprintln!("[backend] exited: {:?} {:?}", status.code, status.signal);
                        break;
                    }
                    _ => {}
                }
            }
            Backend::exited(&app_, host, generation).await;
        });

        tauri::async_runtime::spawn(pump_events(app.clone(), host, generation, Conn { port, token }));
        host.ready(app, restarted);
        Ok(())
    }

    async fn exited<H: Host>(app: &AppHandle, host: &'static H, generation: u64) {
        let backend = app.state::<Backend>();
        if backend.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        *backend.conn.lock().unwrap() = None;
        backend.child.lock().unwrap().take();
        if backend.stopping.load(Ordering::SeqCst) {
            return;
        }
        let allowed = {
            let mut restarts = backend.restarts.lock().unwrap();
            let now = Instant::now();
            restarts.retain(|t| now.duration_since(*t) < RESTART_WINDOW);
            restarts.push(now);
            restarts.len() <= MAX_RESTARTS
        };
        if allowed {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if Backend::start(app, host, true).await.is_ok() {
                return;
            }
        }
        backend.given_up.store(true, Ordering::SeqCst);
        host.gave_up(app);
    }

    /// Asks the sidecar to stop (it closes the TWS connection), then makes sure it has.
    pub async fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let _ = tokio::time::timeout(Duration::from_millis(1500), self.call("shutdown", json!([]))).await;
        if let Some(child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
        }
    }
}

/// The packaged sidecar, or with FIRN_SIDECAR=node in debug builds, the source under ../sidecar.
fn command(app: &AppHandle) -> Result<tauri_plugin_shell::process::Command, String> {
    #[cfg(debug_assertions)]
    if std::env::var("FIRN_SIDECAR").as_deref() == Ok("node") {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        return Ok(app.shell().command("node").args(["sidecar/server.mjs"]).current_dir(root));
    }
    app.shell().sidecar("firn-backend").map_err(|e| e.to_string())
}

/// Reads the sidecar's NDJSON event stream and hands each event to the host.
async fn pump_events<H: Host>(app: AppHandle, host: &'static H, generation: u64, conn: Conn) {
    let backend = app.state::<Backend>();
    let alive = || backend.generation.load(Ordering::SeqCst) == generation && !backend.stopping.load(Ordering::SeqCst);
    while alive() {
        let res = backend
            .http
            .get(format!("http://127.0.0.1:{}/events", conn.port))
            .bearer_auth(&conn.token)
            .send()
            .await;
        if let Ok(mut res) = res {
            let mut buf: Vec<u8> = Vec::new();
            while let Ok(Some(chunk)) = res.chunk().await {
                buf.extend_from_slice(&chunk);
                while let Some(i) = buf.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = buf.drain(..=i).collect();
                    if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                        if let Some(channel) = v["channel"].as_str() {
                            host.event(&app, channel, v["payload"].clone());
                        }
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
