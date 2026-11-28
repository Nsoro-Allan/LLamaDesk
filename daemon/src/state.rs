//! Shared application state.
use crate::config::{DaemonSettings, Persisted};
use crate::downloads::DownloadItem;
use crate::engine::EngineInfo;
use crate::gguf::GgufMeta;
use crate::hardware::Hardware;
use crate::models::ModelInfo;
use crate::runtime::Instance;
use crate::util::now_ms;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Notify};

/// A server-sent event pushed to every connected GUI/API client on /api/events.
#[derive(Clone)]
pub struct Event {
    pub name: &'static str,
    pub data: String,
}

#[derive(Serialize, Clone)]
pub struct LogLine {
    pub t: u64,
    pub model: Option<String>,
    pub line: String,
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub cfg_path: PathBuf,
    pub exe_dir: PathBuf,
    pub cfg: RwLock<Persisted>,
    pub http: reqwest::Client,
    pub events: broadcast::Sender<Event>,
    pub logs: Mutex<VecDeque<LogLine>>,
    pub started: Instant,
    pub instances: RwLock<HashMap<String, Arc<Instance>>>,
    pub load_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub downloads: Mutex<Vec<Arc<DownloadItem>>>,
    pub dl_counter: AtomicU64,
    pub engine: RwLock<EngineInfo>,
    pub engine_installing: AtomicBool,
    pub hw_cache: Mutex<Option<(Instant, Hardware)>>,
    pub meta_cache: Mutex<HashMap<PathBuf, (u64, u64, Arc<GgufMeta>)>>,
    pub models_cache: Mutex<Option<(Instant, Vec<ModelInfo>)>>,
    pub shutdown: Notify,
}

pub type Shared = Arc<AppState>;

impl AppState {
    pub fn new(data_dir: PathBuf, cfg_path: PathBuf, exe_dir: PathBuf, cfg: Persisted) -> AppState {
        let http = reqwest::Client::builder()
            .user_agent("llamadesk-daemon/0.2")
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("failed to build HTTP client");
        let (events, _) = broadcast::channel(2048);
        AppState {
            data_dir,
            cfg_path,
            exe_dir,
            cfg: RwLock::new(cfg),
            http,
            events,
            logs: Mutex::new(VecDeque::new()),
            started: Instant::now(),
            instances: RwLock::new(HashMap::new()),
            load_locks: Mutex::new(HashMap::new()),
            downloads: Mutex::new(Vec::new()),
            dl_counter: AtomicU64::new(0),
            engine: RwLock::new(EngineInfo::default()),
            engine_installing: AtomicBool::new(false),
            hw_cache: Mutex::new(None),
            meta_cache: Mutex::new(HashMap::new()),
            models_cache: Mutex::new(None),
            shutdown: Notify::new(),
        }
    }

    pub fn settings(&self) -> DaemonSettings {
        self.cfg.read().unwrap().settings.clone()
    }

    /// Settings as shown to clients: the API key itself is never echoed back.
    pub fn public_settings(&self) -> Value {
        let s = self.settings();
        let mut v = serde_json::to_value(&s).unwrap_or(Value::Null);
        if let Some(o) = v.as_object_mut() {
            let set = s.api_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false);
            o.insert("api_key".into(), if set { json!("set") } else { Value::Null });
        }
        v
    }

    pub fn save_cfg(&self) {
        let snapshot = self.cfg.read().unwrap().clone();
        if let Err(e) = snapshot.save(&self.cfg_path) {
            eprintln!("[daemon] couldn't save config: {}", e);
        }
    }

    pub fn emit(&self, name: &'static str, data: Value) {
        let _ = self.events.send(Event { name, data: data.to_string() });
    }

    pub fn log(&self, model: Option<&str>, line: impl Into<String>) {
        let line: String = line.into();
        eprintln!("[{}] {}", model.unwrap_or("daemon"), line);
        let entry = LogLine { t: now_ms(), model: model.map(|m| m.to_string()), line };
        {
            let mut logs = self.logs.lock().unwrap();
            if logs.len() >= 1000 {
                logs.pop_front();
            }
            logs.push_back(entry.clone());
        }
        self.emit("log", serde_json::to_value(&entry).unwrap_or(Value::Null));
    }
}
