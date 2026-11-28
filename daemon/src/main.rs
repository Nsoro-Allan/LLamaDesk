//! llamadesk-daemon — the LLamaDesk inference engine, decoupled from the GUI.
//!
//! * Manages the model lifecycle (on-demand load, idle unload, LRU eviction) on top of llama.cpp's `llama-server`
//! * Serves an OpenAI-compatible REST API (`/v1/...`) so any tool can use your local models
//! * Exposes a management API (`/api/...`) used by the desktop app: status, hardware, tuning, downloads
//!
//! It can run headless: `llamadesk-daemon serve --host 0.0.0.0 --api-key secret`
mod admin;
mod api;
mod config;
mod downloads;
mod engine;
mod estimate;
mod gguf;
mod hardware;
mod models;
mod openai;
mod runtime;
mod state;
mod util;

use crate::api::error_response;
use crate::state::{AppState, Shared};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN};
use axum::http::{request::Parts, HeaderName, Method};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use clap::Parser;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tower_http::cors::{AllowOrigin, CorsLayer};

#[derive(Parser, Debug)]
#[command(name = "llamadesk-daemon", version, about = "LLamaDesk inference daemon (OpenAI-compatible API on top of llama.cpp)")]
struct Cli {
    /// Accepts the word "serve" (the only mode); present so `llamadesk-daemon serve` reads naturally.
    #[arg(value_name = "serve", hide = true)]
    command: Option<String>,
    /// Address to listen on. Use 0.0.0.0 to expose the API on your network (set --api-key when you do).
    #[arg(long, env = "LLAMADESK_HOST", default_value = "127.0.0.1")]
    host: String,
    #[arg(long, env = "LLAMADESK_PORT", default_value_t = 11500)]
    port: u16,
    /// Where config, models and the managed engine live (default: ~/.llamadesk).
    #[arg(long, env = "LLAMADESK_HOME")]
    data_dir: Option<PathBuf>,
    #[arg(long, env = "LLAMADESK_MODELS")]
    models_dir: Option<PathBuf>,
    /// Path to llama-server (or a folder containing it).
    #[arg(long, env = "LLAMADESK_LLAMA_SERVER")]
    llama_server: Option<PathBuf>,
    #[arg(long, env = "LLAMADESK_API_KEY")]
    api_key: Option<String>,
    /// Unload idle models after this many seconds (0 = never).
    #[arg(long)]
    idle_timeout: Option<u64>,
    /// Load a model at startup (repeatable).
    #[arg(long)]
    load: Vec<String>,
    #[arg(long)]
    no_warmup: bool,
    /// Exit when stdin closes. The desktop app uses this so the daemon never outlives it.
    #[arg(long)]
    exit_on_stdin_close: bool,
}

/* ------------------------------------------------------------------ request guard */

static EXTRA_ORIGINS: OnceLock<Vec<String>> = OnceLock::new();
static LOOPBACK_ONLY: AtomicBool = AtomicBool::new(true);

fn is_loopback_host(h: &str) -> bool {
    matches!(h, "localhost" | "127.0.0.1" | "[::1]" | "tauri.localhost")
}

fn strip_port(hostport: &str) -> &str {
    match hostport.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => h,
        _ => hostport,
    }
}

/// Browsers may only talk to the daemon from the desktop app or from localhost pages. Other websites could
/// otherwise drive your local models (or delete files) just because the daemon listens on a port.
fn origin_allowed(origin: &str) -> bool {
    if origin == "tauri://localhost" {
        return true;
    }
    if EXTRA_ORIGINS.get().map(|v| v.iter().any(|o| o == origin)).unwrap_or(false) {
        return true;
    }
    let rest = origin.strip_prefix("http://").or_else(|| origin.strip_prefix("https://"));
    match rest {
        Some(r) => is_loopback_host(strip_port(r.trim_end_matches('/'))),
        None => false,
    }
}

async fn guard(State(st): State<Shared>, req: Request, next: Next) -> Response {
    {
        let headers = req.headers();
        if LOOPBACK_ONLY.load(Ordering::Relaxed) {
            if let Some(h) = headers.get(HOST).and_then(|v| v.to_str().ok()) {
                if !is_loopback_host(strip_port(h)) {
                    return error_response(403, "Requests to this address are only accepted from localhost.");
                }
            }
        }
        if let Some(o) = headers.get(ORIGIN).and_then(|v| v.to_str().ok()) {
            if !origin_allowed(o) {
                return error_response(403, "This origin isn't allowed to use the LLamaDesk API.");
            }
        }
        let key = st.cfg.read().unwrap().settings.api_key.clone().filter(|k| !k.is_empty());
        if let Some(k) = key {
            let public = req.method() == Method::OPTIONS || req.uri().path() == "/api/health";
            if !public {
                let bearer = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).map(|v| v.trim_start_matches("Bearer ").trim() == k).unwrap_or(false);
                let x_key = headers.get("x-api-key").and_then(|v| v.to_str().ok()).map(|v| v == k).unwrap_or(false);
                if !bearer && !x_key {
                    return error_response(401, "Invalid or missing API key.");
                }
            }
        }
    }
    next.run(req).await
}

/* ------------------------------------------------------------------------- main */

async fn term_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut s) = signal(SignalKind::terminate()) {
            s.recv().await;
            return;
        }
    }
    std::future::pending::<()>().await;
}

/// Waits for Ctrl-C / SIGTERM / POST /api/shutdown, stops every model cleanly, then exits.
async fn shutdown_watcher(st: Shared) {
    tokio::select! {
        _ = tokio::signal::ctrl_c() => st.log(None, "interrupt received, shutting down"),
        _ = term_signal() => st.log(None, "terminate received, shutting down"),
        _ = st.shutdown.notified() => {}
    }
    runtime::unload_all(&st).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    std::process::exit(0);
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let _ = &cli.command;

    let data_dir = cli
        .data_dir
        .clone()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".llamadesk"));
    if let Err(e) = std::fs::create_dir_all(&data_dir) {
        eprintln!("Couldn't create {}: {}", data_dir.display(), e);
        std::process::exit(2);
    }
    let cfg_path = data_dir.join("config.json");
    let mut cfg = config::Persisted::load(&cfg_path);
    if let Some(m) = &cli.models_dir {
        cfg.settings.models_dir = m.display().to_string();
    }
    if cfg.settings.models_dir.trim().is_empty() {
        cfg.settings.models_dir = data_dir.join("models").display().to_string();
    }
    let _ = std::fs::create_dir_all(&cfg.settings.models_dir);
    if let Some(p) = &cli.llama_server {
        cfg.settings.llama_server_path = Some(p.display().to_string());
    }
    if let Some(k) = &cli.api_key {
        cfg.settings.api_key = Some(k.clone());
    }
    if let Some(t) = cli.idle_timeout {
        cfg.settings.idle_timeout_secs = t;
    }
    if cli.no_warmup {
        cfg.settings.warmup = false;
    }
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap_or_else(|| PathBuf::from("."));

    let extra: Vec<String> = std::env::var("LLAMADESK_ALLOWED_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let _ = EXTRA_ORIGINS.set(extra);
    let loopback = matches!(cli.host.as_str(), "127.0.0.1" | "localhost" | "::1");
    LOOPBACK_ONLY.store(loopback, Ordering::Relaxed);
    let has_key = cfg.settings.api_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false);

    let st: Shared = Arc::new(AppState::new(data_dir, cfg_path, exe_dir, cfg));
    engine::refresh(&st).await;
    runtime::spawn_background(st.clone());

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin: &HeaderValue, _parts: &Parts| origin.to_str().map(origin_allowed).unwrap_or(false)))
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::DELETE, Method::OPTIONS])
        .allow_headers([CONTENT_TYPE, AUTHORIZATION, HeaderName::from_static("x-api-key")]);

    let app = Router::new()
        .route("/api/health", get(admin::health))
        .route("/api/hardware", get(admin::hardware_info))
        .route("/api/status", get(admin::status))
        .route("/api/settings", get(admin::get_settings).put(admin::put_settings))
        .route("/api/models", get(admin::list_models).delete(admin::delete_model))
        .route("/api/models/load", post(admin::load_model))
        .route("/api/models/unload", post(admin::unload_model))
        .route("/api/models/estimate", post(admin::estimate_model))
        .route("/api/models/settings", put(admin::put_model_settings))
        .route("/api/events", get(admin::events))
        .route("/api/logs", get(admin::logs))
        .route("/api/engine", get(admin::engine_info))
        .route("/api/engine/install", post(admin::engine_install))
        .route("/api/downloads", get(downloads::list).post(downloads::start))
        .route("/api/downloads/:action", post(downloads::action))
        .route("/api/hf/search", get(downloads::hf_search))
        .route("/api/hf/files", get(downloads::hf_files))
        .route("/api/shutdown", post(admin::shutdown))
        .route("/v1/models", get(openai::list_models))
        .route("/v1/chat/completions", post(openai::chat))
        .route("/v1/completions", post(openai::completions))
        .route("/v1/embeddings", post(openai::embeddings))
        .layer(middleware::from_fn_with_state(st.clone(), guard))
        .layer(DefaultBodyLimit::max(512 * 1024 * 1024))
        .layer(cors)
        .with_state(st.clone());

    let addr = format!("{}:{}", cli.host, cli.port);
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Couldn't listen on {}: {} (is another LLamaDesk engine already running?)", addr, e);
            std::process::exit(2);
        }
    };
    println!("LLamaDesk engine {} listening on http://{}", env!("CARGO_PKG_VERSION"), addr);
    println!("OpenAI-compatible API: http://{}/v1", addr);
    if !loopback && !has_key {
        eprintln!("WARNING: listening on {} without an API key. Anyone on your network can use your models. Use --api-key.", cli.host);
    }

    tokio::spawn(shutdown_watcher(st.clone()));

    if cli.exit_on_stdin_close {
        let st2 = st.clone();
        tokio::spawn(async move {
            let mut stdin = tokio::io::stdin();
            let mut buf = [0u8; 256];
            loop {
                match stdin.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => continue,
                }
            }
            st2.log(None, "parent process went away, shutting down");
            st2.shutdown.notify_one();
        });
    }

    for name in cli.load.clone() {
        let st2 = st.clone();
        tokio::spawn(async move {
            let all = models::list(&st2);
            match models::resolve(&all, &name) {
                Some(id) => {
                    if let Err(e) = runtime::ensure_loaded(&st2, &id, None, false).await {
                        st2.log(Some(id.as_str()), format!("preload failed: {}", e));
                    }
                }
                None => st2.log(None, format!("--load: no installed model matches '{}'", name)),
            }
        });
    }

    if let Err(e) = axum::serve(listener, app).await {
        eprintln!("server error: {}", e);
        std::process::exit(1);
    }
}
