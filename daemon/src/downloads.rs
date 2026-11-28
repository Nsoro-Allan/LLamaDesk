//! Background downloads (models and the llama.cpp engine) plus Hugging Face discovery.
//! Downloads stream to `<name>.part`, resume with HTTP Range after pauses/disconnects, and report progress
//! as `download` events (throttled to ~4/s). They are independent tasks, so chatting is never blocked.
use crate::api::{ApiError, ApiResult};
use crate::models;
use crate::state::Shared;
use crate::util::sanitize_rel;
use axum::extract::{Path as AxPath, Query, State};
use axum::Json;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

pub struct DownloadItem {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub repo: Option<String>,
    pub url: String,
    pub dest: PathBuf,
    pub total: AtomicU64,
    pub received: AtomicU64,
    pub speed: AtomicU64,
    pub state: Mutex<String>,
    pub error: Mutex<Option<String>>,
    pub ctl: AtomicU8,
}

impl DownloadItem {
    pub fn state(&self) -> String {
        self.state.lock().unwrap().clone()
    }
    pub fn set_state(&self, s: &str) {
        *self.state.lock().unwrap() = s.to_string();
    }
    pub fn public(&self) -> Value {
        let total = self.total.load(Ordering::SeqCst);
        let got = self.received.load(Ordering::SeqCst);
        let speed = self.speed.load(Ordering::SeqCst);
        let eta: Option<u64> = if speed > 0 && total > got { Some((total - got) / speed) } else { None };
        json!({
            "id": self.id, "kind": self.kind, "name": self.name, "repo": self.repo, "state": self.state(),
            "received": got, "total": total, "speed": speed, "eta_secs": eta, "error": self.error.lock().unwrap().clone()
        })
    }
}

enum Outcome {
    Done,
    Paused,
    Cancelled,
}

pub fn list_json(st: &Shared) -> Vec<Value> {
    st.downloads.lock().unwrap().iter().map(|d| d.public()).collect()
}

fn emit_item(st: &Shared, item: &DownloadItem) {
    st.emit("download", item.public());
}

pub fn new_item(st: &Shared, kind: &str, name: &str, repo: Option<String>, url: &str, dest: PathBuf) -> Arc<DownloadItem> {
    let n = st.dl_counter.fetch_add(1, Ordering::SeqCst) + 1;
    let item = Arc::new(DownloadItem {
        id: format!("dl{}", n),
        kind: kind.to_string(),
        name: name.to_string(),
        repo,
        url: url.to_string(),
        dest,
        total: AtomicU64::new(0),
        received: AtomicU64::new(0),
        speed: AtomicU64::new(0),
        state: Mutex::new("queued".to_string()),
        error: Mutex::new(None),
        ctl: AtomicU8::new(RUN),
    });
    st.downloads.lock().unwrap().insert(0, item.clone());
    emit_item(st, &item);
    item
}

fn part_path(dest: &Path) -> PathBuf {
    let mut s = dest.as_os_str().to_os_string();
    s.push(".part");
    PathBuf::from(s)
}

async fn fetch_once(st: &Shared, item: &Arc<DownloadItem>) -> Result<Outcome, String> {
    let part = part_path(&item.dest);
    if let Some(dir) = part.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
    }
    let mut existing: u64 = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
    let mut req = st.http.get(&item.url);
    if existing > 0 {
        req = req.header("Range", format!("bytes={}-", existing));
    }
    if item.url.contains("huggingface.co") {
        if let Ok(tok) = std::env::var("HF_TOKEN") {
            if !tok.is_empty() {
                req = req.bearer_auth(tok);
            }
        }
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    if status == 416 {
        // Our partial file is at (or beyond) the end. Treat a full-size part as complete, otherwise start over.
        let total = item.total.load(Ordering::SeqCst);
        if total > 0 && existing >= total {
            tokio::fs::rename(&part, &item.dest).await.map_err(|e| e.to_string())?;
            return Ok(Outcome::Done);
        }
        let _ = tokio::fs::remove_file(&part).await;
        return Err("server rejected the resume range; restarting".to_string());
    }
    if status != 200 && status != 206 {
        return Err(format!("HTTP {}", status));
    }
    let append = status == 206 && existing > 0;
    if !append {
        existing = 0;
    }
    let content_len = resp.content_length().unwrap_or(0);
    let total = if append { existing + content_len } else { content_len };
    item.total.store(total, Ordering::SeqCst);
    item.received.store(existing, Ordering::SeqCst);
    item.set_state("downloading");

    let mut opts = tokio::fs::OpenOptions::new();
    opts.create(true);
    if append {
        opts.append(true);
    } else {
        opts.write(true).truncate(true);
    }
    let mut file = opts.open(&part).await.map_err(|e| format!("Can't write {}: {}", part.display(), e))?;

    let mut stream = resp.bytes_stream();
    let mut last_emit = Instant::now();
    let mut window_start = Instant::now();
    let mut window_bytes: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let ctl = item.ctl.load(Ordering::SeqCst);
        if ctl == CANCEL {
            return Ok(Outcome::Cancelled);
        }
        if ctl == PAUSE {
            let _ = file.flush().await;
            item.speed.store(0, Ordering::SeqCst);
            return Ok(Outcome::Paused);
        }
        let bytes = chunk.map_err(|e| e.to_string())?;
        file.write_all(&bytes).await.map_err(|e| e.to_string())?;
        let n = bytes.len() as u64;
        item.received.fetch_add(n, Ordering::SeqCst);
        window_bytes += n;
        let elapsed = window_start.elapsed();
        if elapsed >= Duration::from_millis(600) {
            item.speed.store((window_bytes as f64 / elapsed.as_secs_f64()) as u64, Ordering::SeqCst);
            window_start = Instant::now();
            window_bytes = 0;
        }
        if last_emit.elapsed() >= Duration::from_millis(250) {
            emit_item(st, item);
            last_emit = Instant::now();
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    let got = item.received.load(Ordering::SeqCst);
    if total > 0 && got < total {
        return Err("connection closed before the download finished".to_string());
    }
    if let Some(dir) = item.dest.parent() {
        let _ = tokio::fs::create_dir_all(dir).await;
    }
    let _ = tokio::fs::remove_file(&item.dest).await;
    tokio::fs::rename(&part, &item.dest).await.map_err(|e| e.to_string())?;
    Ok(Outcome::Done)
}

/// Drives one download to completion, retrying dropped connections and honouring pause/cancel.
pub async fn run(st: Shared, item: Arc<DownloadItem>) {
    item.set_state("downloading");
    emit_item(&st, &item);
    let mut attempts = 0u32;
    loop {
        match fetch_once(&st, &item).await {
            Ok(Outcome::Done) => {
                item.speed.store(0, Ordering::SeqCst);
                let total = item.total.load(Ordering::SeqCst).max(item.received.load(Ordering::SeqCst));
                item.total.store(total, Ordering::SeqCst);
                item.received.store(total, Ordering::SeqCst);
                // Engine archives still have to be unpacked, so they stay "installing" until engine::install finishes.
                item.set_state(if item.kind == "engine" { "installing" } else { "done" });
                if item.kind == "model" {
                    models::invalidate(&st);
                }
                st.log(None, format!("download finished: {}", item.name));
                emit_item(&st, &item);
                return;
            }
            Ok(Outcome::Cancelled) => {
                let _ = tokio::fs::remove_file(part_path(&item.dest)).await;
                item.set_state("cancelled");
                emit_item(&st, &item);
                return;
            }
            Ok(Outcome::Paused) => {
                item.set_state("paused");
                emit_item(&st, &item);
                while item.ctl.load(Ordering::SeqCst) == PAUSE {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
                if item.ctl.load(Ordering::SeqCst) == CANCEL {
                    let _ = tokio::fs::remove_file(part_path(&item.dest)).await;
                    item.set_state("cancelled");
                    emit_item(&st, &item);
                    return;
                }
                item.set_state("downloading");
                emit_item(&st, &item);
            }
            Err(e) => {
                attempts += 1;
                if item.ctl.load(Ordering::SeqCst) == CANCEL {
                    item.set_state("cancelled");
                    emit_item(&st, &item);
                    return;
                }
                if attempts > 5 {
                    *item.error.lock().unwrap() = Some(e.clone());
                    item.set_state("error");
                    item.speed.store(0, Ordering::SeqCst);
                    st.log(None, format!("download failed ({}): {}", item.name, e));
                    emit_item(&st, &item);
                    return;
                }
                st.log(None, format!("download hiccup ({}): {} — retrying ({}/5)", item.name, e, attempts));
                tokio::time::sleep(Duration::from_secs(2 * attempts as u64)).await;
            }
        }
    }
}

/// Used by the engine installer: downloads one file and returns its path once complete.
pub async fn download_asset(st: &Shared, kind: &str, name: &str, url: &str, dest: &Path) -> Result<PathBuf, String> {
    let item = new_item(st, kind, name, None, url, dest.to_path_buf());
    run(st.clone(), item.clone()).await;
    match item.state().as_str() {
        "installing" | "done" => Ok(dest.to_path_buf()),
        other => Err(item.error.lock().unwrap().clone().unwrap_or_else(|| format!("download {}", other))),
    }
}

/// Shows a failure that happened before any download started (e.g. GitHub unreachable) as an error row.
pub fn report_error(st: &Shared, kind: &str, name: &str, err: &str) {
    let item = new_item(st, kind, name, None, "", PathBuf::new());
    *item.error.lock().unwrap() = Some(err.to_string());
    item.set_state("error");
    emit_item(st, &item);
}

/// After unpacking, engine items move from "installing" to done (or error).
pub fn finish_engine_items(st: &Shared, ok: bool) {
    let items: Vec<Arc<DownloadItem>> = st.downloads.lock().unwrap().clone();
    for i in items {
        if i.kind == "engine" && i.state() == "installing" {
            if ok {
                i.set_state("done");
            } else {
                *i.error.lock().unwrap() = Some("unpacking failed".to_string());
                i.set_state("error");
            }
            emit_item(st, &i);
        }
    }
}

/* ------------------------------------------------------------------ helpers */

fn encode_path(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '/') {
            out.push(c);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn valid_repo(repo: &str) -> bool {
    let parts: Vec<&str> = repo.split('/').collect();
    parts.len() == 2
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
        && !repo.contains("..")
}

/// "model-00001-of-00003.gguf" -> all three file names; any other name -> just itself.
pub fn expand_shards(file: &str) -> Vec<String> {
    let lower = file.to_ascii_lowercase(); // ASCII-only so byte offsets match `file`
    if let Some(pos) = lower.rfind("-of-") {
        let tail = &file[pos + 4..];
        let total_str = tail.trim_end_matches(|c: char| !c.is_ascii_digit());
        if let (Ok(total), true) = (total_str.parse::<u32>(), pos >= 6) {
            let idx_start = pos - 5;
            if file.is_char_boundary(idx_start) && file[idx_start..pos].chars().all(|c| c.is_ascii_digit()) && file[idx_start..pos].parse::<u32>().ok() == Some(1) && total > 1 && total < 200 {
                let head = &file[..idx_start];
                return (1..=total).map(|i| format!("{}{:05}-of-{:05}.gguf", head, i, total)).collect();
            }
        }
    }
    vec![file.to_string()]
}

#[derive(Deserialize)]
pub struct StartBody {
    repo: Option<String>,
    file: Option<String>,
    url: Option<String>,
    filename: Option<String>,
}

pub async fn start(State(st): State<Shared>, Json(b): Json<StartBody>) -> ApiResult<Value> {
    let models_dir = PathBuf::from(st.settings().models_dir);
    let mut specs: Vec<(String, String, PathBuf, Option<String>)> = Vec::new(); // (name, url, dest, repo)
    if let (Some(repo), Some(file)) = (b.repo.as_deref(), b.file.as_deref()) {
        if !valid_repo(repo) {
            return Err(ApiError::bad("Invalid repository name. Use owner/name."));
        }
        if !file.to_lowercase().ends_with(".gguf") {
            return Err(ApiError::bad("Only .gguf files can be downloaded."));
        }
        for f in expand_shards(file) {
            let rel = sanitize_rel(&f).ok_or_else(|| ApiError::bad("Invalid file name."))?;
            let dest = models_dir.join(repo).join(&rel);
            let url = format!("https://huggingface.co/{}/resolve/main/{}?download=true", repo, encode_path(&f));
            let name = rel.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| f.clone());
            specs.push((name, url, dest, Some(repo.to_string())));
        }
    } else if let Some(url) = b.url.as_deref() {
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(ApiError::bad("The link must start with http:// or https://"));
        }
        let from_url = url.split('?').next().unwrap_or(url).rsplit('/').next().unwrap_or("model.gguf").to_string();
        let fname = b.filename.clone().filter(|f| !f.trim().is_empty()).unwrap_or(from_url);
        if !fname.to_lowercase().ends_with(".gguf") {
            return Err(ApiError::bad("Only .gguf files can be downloaded."));
        }
        let rel = sanitize_rel(&fname).ok_or_else(|| ApiError::bad("Invalid file name."))?;
        let name = rel.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(fname.clone());
        specs.push((name, url.to_string(), models_dir.join("downloads").join(&rel), None));
    } else {
        return Err(ApiError::bad("Provide either {repo, file} or {url}."));
    }

    let mut ids = Vec::new();
    for (name, url, dest, repo) in specs {
        if dest.exists() {
            return Err(ApiError::new(409, format!("{} is already downloaded.", name)));
        }
        let busy = st.downloads.lock().unwrap().iter().any(|d| d.dest == dest && matches!(d.state().as_str(), "queued" | "downloading" | "paused"));
        if busy {
            return Err(ApiError::new(409, format!("{} is already downloading.", name)));
        }
        let item = new_item(&st, "model", &name, repo, &url, dest);
        ids.push(item.id.clone());
        tokio::spawn(run(st.clone(), item));
    }
    Ok(Json(json!({ "id": ids.first(), "ids": ids })))
}

pub async fn list(State(st): State<Shared>) -> Json<Value> {
    Json(json!({ "downloads": list_json(&st) }))
}

#[derive(Deserialize)]
pub struct ActionBody {
    id: Option<String>,
}

pub async fn action(State(st): State<Shared>, AxPath(action): AxPath<String>, Json(b): Json<ActionBody>) -> ApiResult<Value> {
    if action == "clear" {
        st.downloads.lock().unwrap().retain(|d| matches!(d.state().as_str(), "queued" | "downloading" | "paused" | "installing"));
        crate::runtime::emit_status(&st);
        return Ok(Json(json!({ "ok": true })));
    }
    let id = b.id.unwrap_or_default();
    let item = st.downloads.lock().unwrap().iter().find(|d| d.id == id).cloned();
    let item = item.ok_or_else(|| ApiError::new(404, "No such download."))?;
    match action.as_str() {
        "pause" => {
            item.ctl.store(PAUSE, Ordering::SeqCst);
            item.set_state("paused");
        }
        "resume" => {
            item.ctl.store(RUN, Ordering::SeqCst);
            if item.state() == "paused" {
                item.set_state("downloading");
            }
        }
        "cancel" => {
            item.ctl.store(CANCEL, Ordering::SeqCst);
            item.set_state("cancelled");
        }
        _ => return Err(ApiError::bad("Unknown action.")),
    }
    emit_item(&st, &item);
    Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------- Hugging Face browse */

pub async fn hf_search(State(st): State<Shared>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Value> {
    let search = q.get("q").cloned().unwrap_or_default();
    let mut params: Vec<(&str, String)> = vec![
        ("filter", "gguf".to_string()),
        ("sort", "downloads".to_string()),
        ("direction", "-1".to_string()),
        ("limit", "24".to_string()),
    ];
    if !search.trim().is_empty() {
        params.push(("search", search.trim().to_string()));
    }
    let resp = st
        .http
        .get("https://huggingface.co/api/models")
        .query(&params)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| ApiError::new(502, format!("Couldn't reach Hugging Face: {}", e)))?;
    if !resp.status().is_success() {
        return Err(ApiError::new(502, format!("Hugging Face returned HTTP {}", resp.status().as_u16())));
    }
    let v: Value = resp.json().await.map_err(|e| ApiError::new(502, e.to_string()))?;
    let results: Vec<Value> = v
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let repo = m.get("id").or_else(|| m.get("modelId"))?.as_str()?.to_string();
                    Some(json!({
                        "repo": repo, "downloads": m.get("downloads"), "likes": m.get("likes"),
                        "updated": m.get("lastModified")
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Json(json!({ "results": results })))
}

pub async fn hf_files(State(st): State<Shared>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Value> {
    let repo = q.get("repo").cloned().unwrap_or_default();
    if !valid_repo(&repo) {
        return Err(ApiError::bad("Invalid repository name."));
    }
    let url = format!("https://huggingface.co/api/models/{}/tree/main?recursive=true", repo);
    let resp = st
        .http
        .get(&url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| ApiError::new(502, format!("Couldn't reach Hugging Face: {}", e)))?;
    if !resp.status().is_success() {
        return Err(ApiError::new(502, format!("Hugging Face returned HTTP {}", resp.status().as_u16())));
    }
    let v: Value = resp.json().await.map_err(|e| ApiError::new(502, e.to_string()))?;
    let mut files: Vec<Value> = v
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|f| {
                    if f.get("type")?.as_str()? != "file" {
                        return None;
                    }
                    let path = f.get("path")?.as_str()?.to_string();
                    if !path.to_lowercase().ends_with(".gguf") {
                        return None;
                    }
                    let size = f.get("lfs").and_then(|l| l.get("size")).and_then(|s| s.as_u64()).or_else(|| f.get("size").and_then(|s| s.as_u64())).unwrap_or(0);
                    Some(json!({ "file": path, "size": size, "quant": crate::gguf::quant_from_name(&path) }))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by(|a, b| a["file"].as_str().unwrap_or("").cmp(b["file"].as_str().unwrap_or("")));
    Ok(Json(json!({ "repo": repo, "files": files })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shard_expansion() {
        assert_eq!(expand_shards("model-00001-of-00003.gguf"), vec!["model-00001-of-00003.gguf", "model-00002-of-00003.gguf", "model-00003-of-00003.gguf"]);
        assert_eq!(expand_shards("sub/dir/m-Q4-00001-of-00002.gguf"), vec!["sub/dir/m-Q4-00001-of-00002.gguf", "sub/dir/m-Q4-00002-of-00002.gguf"]);
        assert_eq!(expand_shards("single.gguf"), vec!["single.gguf"]);
        // starting from a later shard downloads only that file
        assert_eq!(expand_shards("model-00002-of-00003.gguf"), vec!["model-00002-of-00003.gguf"]);
    }

    #[test]
    fn repo_validation_and_encoding() {
        assert!(valid_repo("unsloth/Qwen3-8B-GGUF"));
        assert!(!valid_repo("../etc"));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("noslash"));
        assert_eq!(encode_path("dir/My Model#1.gguf"), "dir/My%20Model%231.gguf");
    }
}
