//! Model lifecycle: on-demand loading, process supervision, LRU eviction, idle unload and warm-up.
//! Each loaded model is one `llama-server` process. Concurrency (continuous batching) is handled by
//! llama-server's parallel slots (`-np`), so requests to the same model never block each other here.
use crate::config::LoadSettings;
use crate::engine::{self, Supports};
use crate::estimate;
use crate::hardware;
use crate::models::{self, ModelInfo};
use crate::state::Shared;
use crate::util::{hide_window, now_ms, shell_split};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    Loading,
    Ready,
    Error(String),
}

/// One running llama-server.
pub struct Instance {
    pub id: String,
    pub port: u16,
    pub settings: LoadSettings,
    pub applied_ngl: i32,
    pub loaded_at: u64,
    pub last_used: AtomicU64,
    pub active: AtomicUsize,
    pub phase: Mutex<Phase>,
    pub pid: AtomicU32,
    pub kill_tx: Mutex<Option<oneshot::Sender<()>>>,
    pub exited: AtomicBool,
}

impl Instance {
    pub fn phase(&self) -> Phase {
        self.phase.lock().unwrap().clone()
    }
    pub fn set_phase(&self, p: Phase) {
        *self.phase.lock().unwrap() = p;
    }
    pub fn is_ready(&self) -> bool {
        self.phase() == Phase::Ready
    }
}

/// Marks a request as in flight. While any guard is alive the model is never idle-unloaded or evicted.
pub struct ReqGuard(Arc<Instance>);
impl Drop for ReqGuard {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
        self.0.last_used.store(now_ms(), Ordering::SeqCst);
    }
}
pub fn begin(inst: &Arc<Instance>) -> ReqGuard {
    inst.active.fetch_add(1, Ordering::SeqCst);
    inst.last_used.store(now_ms(), Ordering::SeqCst);
    ReqGuard(inst.clone())
}

/* ------------------------------------------------------------------ arguments */

/// Translates load settings into llama-server arguments. Pure, so it is unit-tested.
pub fn build_args(m: &ModelInfo, s: &LoadSettings, ngl: i32, port: u16, sup: &Supports) -> Vec<String> {
    let mut a: Vec<String> = vec![
        "-m".into(), m.path.clone(),
        "--alias".into(), m.id.clone(),
        "--host".into(), "127.0.0.1".into(),
        "--port".into(), port.to_string(),
    ];
    let ctx = estimate::effective_ctx(m, s) as u64;
    let parallel = s.parallel.max(1) as u64;
    // llama-server splits -c across slots, so scale it to give every parallel chat the full context length.
    a.push("-c".into());
    a.push((ctx * parallel).to_string());
    a.push("-np".into());
    a.push(parallel.to_string());
    a.push("-ngl".into());
    let full = m.block_count > 0 && ngl >= m.block_count as i32;
    a.push(if full { "999".to_string() } else { ngl.max(0).to_string() });
    a.push("-b".into());
    a.push(s.batch_size.to_string());
    a.push("-ub".into());
    a.push(s.ubatch_size.min(s.batch_size).to_string());
    if s.cache_type_k != "f16" {
        a.push("-ctk".into());
        a.push(s.cache_type_k.clone());
    }
    if s.cache_type_v != "f16" {
        a.push("-ctv".into());
        a.push(s.cache_type_v.clone());
    }

    // Flash attention. A quantized V cache requires it; "auto" lets newer builds decide by themselves.
    let v_quant = s.quantized_v();
    let fa_on = match s.flash_attn.as_str() {
        "on" => true,
        "off" => v_quant,
        _ => v_quant || (ngl > 0 && !sup.flash_attn_value),
    };
    if fa_on {
        a.push("-fa".into());
        if sup.flash_attn_value {
            a.push("on".into());
        }
    } else if s.flash_attn == "off" && sup.flash_attn_value {
        a.push("-fa".into());
        a.push("off".into());
    }

    if s.threads > 0 {
        a.push("-t".into());
        a.push(s.threads.to_string());
    }
    if s.mlock {
        a.push("--mlock".into());
    }
    if s.no_mmap {
        a.push("--no-mmap".into());
    }
    a.push("--cont-batching".into());
    if sup.jinja {
        a.push("--jinja".into());
    }
    if sup.reasoning_format {
        a.push("--reasoning-format".into());
        a.push("deepseek".into());
    }
    if sup.no_webui {
        a.push("--no-webui".into());
    }
    if let Some(p) = &m.mmproj {
        if sup.mmproj {
            a.push("--mmproj".into());
            a.push(p.display().to_string());
        }
    }
    a.extend(shell_split(&s.extra_args));
    a
}

/* --------------------------------------------------------------------- status */

pub fn status_json(st: &Shared) -> Value {
    let idle = st.settings().idle_timeout_secs;
    let now = now_ms();
    let loaded: Vec<Value> = {
        let map = st.instances.read().unwrap();
        map.values()
            .map(|i| {
                let phase = i.phase();
                let (state, error) = match &phase {
                    Phase::Loading => ("loading", None),
                    Phase::Ready => ("ready", None),
                    Phase::Error(e) => ("error", Some(e.clone())),
                };
                let last = i.last_used.load(Ordering::SeqCst);
                let active = i.active.load(Ordering::SeqCst);
                let idle_left: Option<u64> = if idle > 0 && phase == Phase::Ready && active == 0 {
                    Some((idle * 1000).saturating_sub(now.saturating_sub(last)) / 1000)
                } else {
                    None
                };
                json!({
                    "id": i.id, "state": state, "pid": i.pid.load(Ordering::SeqCst), "port": i.port,
                    "loaded_at": i.loaded_at, "last_used": last, "active_requests": active,
                    "idle_secs_left": idle_left, "settings": i.settings, "applied_ngl": i.applied_ngl, "error": error
                })
            })
            .collect()
    };
    json!({
        "loaded": loaded,
        "downloads": crate::downloads::list_json(st),
        "settings": st.public_settings()
    })
}

pub fn emit_status(st: &Shared) {
    st.emit("status", status_json(st));
}

/* ------------------------------------------------------------------- lifecycle */

fn model_lock(st: &Shared, id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut m = st.load_locks.lock().unwrap();
    m.entry(id.to_string()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
}

fn pick_port() -> Result<u16, String> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("No free local port: {}", e))?;
    let p = l.local_addr().map_err(|e| e.to_string())?.port();
    Ok(p)
}

#[cfg(target_os = "linux")]
fn set_lib_path(cmd: &mut Command, dir: &Path) {
    let old = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
    cmd.env("LD_LIBRARY_PATH", format!("{}:{}", dir.display(), old));
}
#[cfg(target_os = "macos")]
fn set_lib_path(cmd: &mut Command, dir: &Path) {
    let old = std::env::var("DYLD_LIBRARY_PATH").unwrap_or_default();
    cmd.env("DYLD_LIBRARY_PATH", format!("{}:{}", dir.display(), old));
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn set_lib_path(_cmd: &mut Command, _dir: &Path) {}

fn pipe_logs<R>(st: Shared, id: String, r: R)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut lines = BufReader::new(r).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() {
                st.log(Some(id.as_str()), line);
            }
        }
    });
}

fn recent_errors(st: &Shared, id: &str) -> String {
    let logs = st.logs.lock().unwrap();
    let lines: Vec<String> = logs
        .iter()
        .rev()
        .filter(|l| l.model.as_deref() == Some(id))
        .map(|l| l.line.clone())
        .filter(|l| {
            let x = l.to_lowercase();
            x.contains("error") || x.contains("fail") || x.contains("out of memory") || x.contains("cannot")
        })
        .take(3)
        .collect();
    if lines.is_empty() {
        String::new()
    } else {
        format!(" — {}", lines.into_iter().rev().collect::<Vec<String>>().join(" | "))
    }
}

async fn supervise(st: Shared, inst: Arc<Instance>, mut child: Child, kill_rx: oneshot::Receiver<()>) {
    tokio::select! {
        res = child.wait() => {
            let msg = match res {
                Ok(s) => format!("llama-server exited ({})", s),
                Err(e) => format!("llama-server wait failed: {}", e),
            };
            st.log(Some(inst.id.as_str()), msg.clone());
            if !inst.is_ready() {
                let hint = recent_errors(&st, &inst.id);
                inst.set_phase(Phase::Error(format!("{}{}", msg, hint)));
            } else {
                // It died after being ready: forget it so the next request starts a fresh one.
                let mut map = st.instances.write().unwrap();
                let same = map.get(&inst.id).map(|cur| Arc::ptr_eq(cur, &inst)).unwrap_or(false);
                if same {
                    map.remove(&inst.id);
                }
            }
        }
        _ = kill_rx => {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
        }
    }
    inst.exited.store(true, Ordering::SeqCst);
    emit_status(&st);
}

async fn wait_ready(st: &Shared, inst: &Arc<Instance>, timeout: Duration) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{}/health", inst.port);
    let start = Instant::now();
    loop {
        if let Phase::Error(e) = inst.phase() {
            return Err(e);
        }
        if inst.exited.load(Ordering::SeqCst) {
            return Err(format!("llama-server exited while loading{}", recent_errors(st, &inst.id)));
        }
        if let Ok(r) = st.http.get(&url).timeout(Duration::from_secs(2)).send().await {
            if r.status().is_success() {
                return Ok(());
            }
        }
        if start.elapsed() > timeout {
            return Err("Timed out waiting for the model to load".to_string());
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

/// Tiny background request after loading so the first real reply doesn't pay for kernel/cache warm-up.
async fn warmup(st: Shared, inst: Arc<Instance>) {
    let _guard = begin(&inst);
    let body = json!({
        "model": inst.id,
        "messages": [{"role": "user", "content": "Hi"}],
        "max_tokens": 1, "temperature": 0, "stream": false, "cache_prompt": true
    });
    let url = format!("http://127.0.0.1:{}/v1/chat/completions", inst.port);
    let t0 = Instant::now();
    match st.http.post(&url).json(&body).timeout(Duration::from_secs(180)).send().await {
        Ok(r) if r.status().is_success() => st.log(Some(inst.id.as_str()), format!("warm-up done in {} ms", t0.elapsed().as_millis())),
        Ok(r) => st.log(Some(inst.id.as_str()), format!("warm-up skipped (HTTP {})", r.status().as_u16())),
        Err(e) => st.log(Some(inst.id.as_str()), format!("warm-up skipped ({})", e)),
    }
}

/// Unloads least-recently-used idle models until there is room for one more.
async fn evict_for(st: &Shared, keep: &str) {
    let max = st.settings().max_loaded_models.max(1) as usize;
    loop {
        let victim: Option<String> = {
            let map = st.instances.read().unwrap();
            let count = map.values().filter(|i| !matches!(i.phase(), Phase::Error(_))).count();
            if count < max {
                None
            } else {
                map.iter()
                    .filter(|(k, i)| k.as_str() != keep && i.is_ready() && i.active.load(Ordering::SeqCst) == 0)
                    .min_by_key(|(_, i)| i.last_used.load(Ordering::SeqCst))
                    .map(|(k, _)| k.clone())
            }
        };
        match victim {
            Some(v) => {
                st.log(Some(v.as_str()), "unloading to make room for another model");
                unload(st, &v).await;
            }
            None => break,
        }
    }
}

/// Returns a ready instance of `id`, loading it first when necessary. Concurrent callers share one load.
/// `overrides` replaces the saved settings; `force` reloads even if it is already running.
pub async fn ensure_loaded(st: &Shared, id: &str, overrides: Option<LoadSettings>, force: bool) -> Result<Arc<Instance>, String> {
    let lock = model_lock(st, id);
    let _guard = lock.lock().await;

    let existing = st.instances.read().unwrap().get(id).cloned();
    if let Some(inst) = existing {
        match inst.phase() {
            Phase::Ready if !force && !inst.exited.load(Ordering::SeqCst) => return Ok(inst),
            _ => {
                unload(st, id).await;
            }
        }
    }

    let info = models::find(st, id).ok_or_else(|| format!("Model not found: {}", id))?;
    let mut engine_info = st.engine.read().unwrap().clone();
    if !engine_info.found {
        engine_info = engine::refresh(st).await;
    }
    let bin = engine_info.path.clone().ok_or_else(|| {
        "The llama.cpp engine isn't installed. Install it from Models → Installed, or set its path in Settings.".to_string()
    })?;

    let settings = {
        let cfg = st.cfg.read().unwrap();
        let base = cfg.model_settings.get(id).cloned().unwrap_or_else(|| cfg.settings.default_settings.clone());
        overrides.unwrap_or(base).sanitized()
    };
    let hw = hardware::cached(st).await;
    let (vram_free, vram_total) = hw.primary_vram();
    let est = estimate::estimate(&info, &settings, vram_free, vram_total);
    let ngl: i32 = if settings.n_gpu_layers < 0 { est.suggested_ngl as i32 } else { settings.n_gpu_layers };

    evict_for(st, id).await;

    let port = pick_port()?;
    let args = build_args(&info, &settings, ngl, port, &engine_info.supports);
    st.log(Some(id), format!("starting: {} {}", bin, args.join(" ")));
    let mut cmd = Command::new(&bin);
    cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if let Some(dir) = Path::new(&bin).parent() {
        cmd.current_dir(dir);
        set_lib_path(&mut cmd, dir);
    }
    hide_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("Couldn't start llama-server: {}", e))?;

    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    let inst = Arc::new(Instance {
        id: id.to_string(),
        port,
        settings: settings.clone(),
        applied_ngl: ngl,
        loaded_at: now_ms(),
        last_used: AtomicU64::new(now_ms()),
        active: AtomicUsize::new(0),
        phase: Mutex::new(Phase::Loading),
        pid: AtomicU32::new(child.id().unwrap_or(0)),
        kill_tx: Mutex::new(Some(kill_tx)),
        exited: AtomicBool::new(false),
    });
    if let Some(out) = child.stdout.take() {
        pipe_logs(st.clone(), id.to_string(), out);
    }
    if let Some(err) = child.stderr.take() {
        pipe_logs(st.clone(), id.to_string(), err);
    }
    st.instances.write().unwrap().insert(id.to_string(), inst.clone());
    tokio::spawn(supervise(st.clone(), inst.clone(), child, kill_rx));
    emit_status(st);

    match wait_ready(st, &inst, Duration::from_secs(900)).await {
        Ok(()) => {
            inst.set_phase(Phase::Ready);
            inst.last_used.store(now_ms(), Ordering::SeqCst);
            st.log(Some(id), format!("model ready on port {} ({} GPU layers)", port, ngl));
            emit_status(st);
            if st.settings().warmup {
                tokio::spawn(warmup(st.clone(), inst.clone()));
            }
            Ok(inst)
        }
        Err(e) => {
            inst.set_phase(Phase::Error(e.clone()));
            let tx = inst.kill_tx.lock().unwrap().take();
            if let Some(tx) = tx {
                let _ = tx.send(());
            }
            emit_status(st);
            Err(e)
        }
    }
}

/// Stops a model's process and waits briefly for it to release its memory.
pub async fn unload(st: &Shared, id: &str) -> bool {
    let removed = st.instances.write().unwrap().remove(id);
    let inst = match removed {
        Some(i) => i,
        None => return false,
    };
    let tx = inst.kill_tx.lock().unwrap().take();
    if let Some(tx) = tx {
        let _ = tx.send(());
    }
    for _ in 0..100 {
        if inst.exited.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    st.log(Some(id), "unloaded");
    emit_status(st);
    true
}

pub async fn unload_all(st: &Shared) {
    let ids: Vec<String> = st.instances.read().unwrap().keys().cloned().collect();
    for id in ids {
        unload(st, &id).await;
    }
}

/// Background tasks: idle unload (checked every 5 s) and a 1 s status tick so clients can show countdowns.
pub fn spawn_background(st: Shared) {
    let reaper = st.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        loop {
            tick.tick().await;
            let idle = reaper.settings().idle_timeout_secs;
            if idle == 0 {
                continue;
            }
            let now = now_ms();
            let victims: Vec<String> = {
                let map = reaper.instances.read().unwrap();
                map.iter()
                    .filter(|(_, i)| {
                        i.is_ready()
                            && i.active.load(Ordering::SeqCst) == 0
                            && now.saturating_sub(i.last_used.load(Ordering::SeqCst)) > idle * 1000
                    })
                    .map(|(k, _)| k.clone())
                    .collect()
            };
            for id in victims {
                reaper.log(Some(id.as_str()), format!("idle for {}s — unloading to free memory", idle));
                unload(&reaper, &id).await;
            }
        }
    });
    let ticker = st;
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        loop {
            tick.tick().await;
            if ticker.events.receiver_count() > 0 {
                emit_status(&ticker);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model() -> ModelInfo {
        ModelInfo {
            id: "org/repo/Model-Q4_K_M".into(), name: "Model-Q4_K_M".into(), path: "/m/model.gguf".into(), size: 1 << 30, source: "local".into(),
            arch: "llama".into(), quant: None, params_label: None, context_length: 32768, block_count: 32, embedding_length: 4096, head_count: 32,
            head_count_kv: 8, vision: false, thinking: false, mmproj: None,
        }
    }
    fn modern() -> Supports {
        Supports { flash_attn_value: true, jinja: true, reasoning_format: true, mmproj: true, ..Default::default() }
    }
    fn pos(a: &[String], flag: &str) -> Option<usize> {
        a.iter().position(|x| x == flag)
    }

    #[test]
    fn context_is_multiplied_by_parallel_slots() {
        let s = LoadSettings { ctx_size: 4096, parallel: 3, ..Default::default() };
        let a = build_args(&model(), &s, 20, 5000, &modern());
        assert_eq!(a[pos(&a, "-c").unwrap() + 1], "12288");
        assert_eq!(a[pos(&a, "-np").unwrap() + 1], "3");
        assert_eq!(a[pos(&a, "-ngl").unwrap() + 1], "20");
        assert!(a.contains(&"--cont-batching".to_string()));
        assert!(a.contains(&"--jinja".to_string()));
    }

    #[test]
    fn full_offload_uses_999() {
        let a = build_args(&model(), &LoadSettings::default(), 32, 5000, &modern());
        assert_eq!(a[pos(&a, "-ngl").unwrap() + 1], "999");
    }

    #[test]
    fn flash_attention_syntax_depends_on_build() {
        let on = LoadSettings { flash_attn: "on".into(), ..Default::default() };
        let new = build_args(&model(), &on, 10, 1, &modern());
        let i = pos(&new, "-fa").unwrap();
        assert_eq!(new[i + 1], "on");
        let old = build_args(&model(), &on, 10, 1, &Supports::default());
        let i = pos(&old, "-fa").unwrap();
        assert!(old.get(i + 1).map(|x| x.starts_with('-')).unwrap_or(true), "bare -fa for old builds");
    }

    #[test]
    fn quantized_v_cache_forces_flash_attention() {
        let s = LoadSettings { flash_attn: "off".into(), cache_type_v: "q8_0".into(), ..Default::default() };
        let a = build_args(&model(), &s, 10, 1, &modern());
        assert!(pos(&a, "-fa").is_some());
        assert_eq!(a[pos(&a, "-ctv").unwrap() + 1], "q8_0");
        assert!(pos(&a, "-ctk").is_none(), "f16 keys are the default and need no flag");
    }

    #[test]
    fn auto_flash_attention_is_left_to_new_builds() {
        let a = build_args(&model(), &LoadSettings::default(), 10, 1, &modern());
        assert!(pos(&a, "-fa").is_none());
    }

    #[test]
    fn vision_and_extra_args() {
        let mut m = model();
        m.mmproj = Some("/m/mmproj-f16.gguf".into());
        let s = LoadSettings { extra_args: "--n-cpu-moe 8".into(), threads: 6, mlock: true, ..Default::default() };
        let a = build_args(&m, &s, 10, 1, &modern());
        assert_eq!(a[pos(&a, "--mmproj").unwrap() + 1], "/m/mmproj-f16.gguf");
        assert_eq!(a[pos(&a, "--n-cpu-moe").unwrap() + 1], "8");
        assert_eq!(a[pos(&a, "-t").unwrap() + 1], "6");
        assert!(pos(&a, "--mlock").is_some());
    }
}
