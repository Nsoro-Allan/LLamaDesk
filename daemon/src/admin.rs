//! Management API used by the LLamaDesk GUI (and available to scripts): status, hardware, models,
//! settings, VRAM estimates, logs, engine install and a server-sent-event stream of changes.
use crate::api::{ApiError, ApiResult};
use crate::config::{DaemonSettings, LoadSettings};
use crate::state::Shared;
use crate::util::merge_json;
use crate::{engine, estimate, hardware, models, runtime};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::Json;
use bytes::Bytes;
use futures_util::stream::{self, Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use tokio_stream::wrappers::BroadcastStream;

pub async fn health(State(st): State<Shared>) -> Json<Value> {
    let eng = st.engine.read().unwrap().clone();
    Json(json!({
        "ok": true, "version": env!("CARGO_PKG_VERSION"), "api": 1,
        "uptime_secs": st.started.elapsed().as_secs(), "engine": eng
    }))
}

pub async fn hardware_info(State(st): State<Shared>) -> Json<hardware::Hardware> {
    Json(hardware::cached(&st).await)
}

pub async fn status(State(st): State<Shared>) -> Json<Value> {
    Json(runtime::status_json(&st))
}

pub async fn get_settings(State(st): State<Shared>) -> Json<Value> {
    Json(st.public_settings())
}

pub async fn put_settings(State(st): State<Shared>, Json(patch): Json<Value>) -> ApiResult<Value> {
    if !patch.is_object() {
        return Err(ApiError::bad("Expected a JSON object."));
    }
    let mut patch = patch;
    if let Some(o) = patch.as_object_mut() {
        // The key is never echoed back, so a client sending the masked placeholder must not overwrite it.
        if o.get("api_key").and_then(|v| v.as_str()) == Some("set") {
            o.remove("api_key");
        }
    }
    let old_engine_path;
    {
        let mut cfg = st.cfg.write().unwrap();
        old_engine_path = cfg.settings.llama_server_path.clone();
        let mut cur = serde_json::to_value(&cfg.settings).map_err(|e| ApiError::internal(e.to_string()))?;
        merge_json(&mut cur, &patch);
        let mut new: DaemonSettings = serde_json::from_value(cur).map_err(|e| ApiError::bad(format!("Invalid settings: {}", e)))?;
        new.default_settings = new.default_settings.clone().sanitized();
        new.max_loaded_models = new.max_loaded_models.clamp(1, 8);
        if new.models_dir.trim().is_empty() {
            new.models_dir = cfg.settings.models_dir.clone();
        }
        if new.api_key.as_deref() == Some("") {
            new.api_key = None;
        }
        cfg.settings = new;
    }
    let _ = std::fs::create_dir_all(st.settings().models_dir);
    st.save_cfg();
    models::invalidate(&st);
    if st.settings().llama_server_path != old_engine_path {
        let st2 = st.clone();
        tokio::spawn(async move {
            engine::refresh(&st2).await;
            runtime::emit_status(&st2);
        });
    }
    runtime::emit_status(&st);
    Ok(Json(st.public_settings()))
}

pub async fn list_models(State(st): State<Shared>) -> Json<Value> {
    let defaults = st.settings();
    let saved = st.cfg.read().unwrap().model_settings.clone();
    let list = models::list(&st);
    let arr: Vec<Value> = list
        .iter()
        .map(|m| {
            let mut v = serde_json::to_value(m).unwrap_or(Value::Null);
            let phase = st.instances.read().unwrap().get(&m.id).map(|i| i.phase());
            let (state, loaded) = match phase {
                Some(runtime::Phase::Ready) => ("ready", true),
                Some(runtime::Phase::Loading) => ("loading", false),
                Some(runtime::Phase::Error(_)) => ("error", false),
                None => ("unloaded", false),
            };
            let settings = saved.get(&m.id).cloned().unwrap_or_else(|| defaults.default_settings.clone());
            if let Some(o) = v.as_object_mut() {
                o.insert("loaded".into(), json!(loaded));
                o.insert("state".into(), json!(state));
                o.insert("settings".into(), serde_json::to_value(&settings).unwrap_or(Value::Null));
            }
            v
        })
        .collect();
    Json(json!({ "models_dir": defaults.models_dir, "models": arr }))
}

/// Saved (or default) settings for a model with an optional partial patch applied on top.
fn effective_settings(st: &Shared, id: &str, patch: Option<&Value>) -> Result<LoadSettings, ApiError> {
    let base = {
        let cfg = st.cfg.read().unwrap();
        cfg.model_settings.get(id).cloned().unwrap_or_else(|| cfg.settings.default_settings.clone())
    };
    match patch {
        Some(p) if p.is_object() => {
            let mut cur = serde_json::to_value(&base).map_err(|e| ApiError::internal(e.to_string()))?;
            merge_json(&mut cur, p);
            let s: LoadSettings = serde_json::from_value(cur).map_err(|e| ApiError::bad(format!("Invalid settings: {}", e)))?;
            Ok(s.sanitized())
        }
        _ => Ok(base.sanitized()),
    }
}

#[derive(Deserialize)]
pub struct LoadBody {
    model: String,
    settings: Option<Value>,
    #[serde(default)]
    save: bool,
}

pub async fn load_model(State(st): State<Shared>, Json(b): Json<LoadBody>) -> Result<(StatusCode, Json<Value>), ApiError> {
    let m = models::find(&st, &b.model).ok_or_else(|| ApiError::not_found(format!("Model not found: {}", b.model)))?;
    let overrides: Option<LoadSettings> = match &b.settings {
        Some(p) if p.is_object() => Some(effective_settings(&st, &m.id, Some(p))?),
        _ => None,
    };
    if b.save {
        if let Some(s) = &overrides {
            st.cfg.write().unwrap().model_settings.insert(m.id.clone(), s.clone());
            st.save_cfg();
        }
    }
    let force = overrides.is_some();
    let st2 = st.clone();
    let id = m.id.clone();
    // Loading can take a long time, so it runs in the background; clients follow progress via /api/events.
    tokio::spawn(async move {
        if let Err(e) = runtime::ensure_loaded(&st2, &id, overrides, force).await {
            st2.log(Some(id.as_str()), format!("load failed: {}", e));
        }
    });
    Ok((StatusCode::ACCEPTED, Json(json!({ "ok": true, "state": "loading" }))))
}

#[derive(Deserialize)]
pub struct ModelBody {
    model: String,
}

pub async fn unload_model(State(st): State<Shared>, Json(b): Json<ModelBody>) -> Json<Value> {
    if b.model == "all" {
        runtime::unload_all(&st).await;
    } else {
        runtime::unload(&st, &b.model).await;
    }
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
pub struct EstimateBody {
    model: String,
    settings: Option<Value>,
}

pub async fn estimate_model(State(st): State<Shared>, Json(b): Json<EstimateBody>) -> ApiResult<estimate::Estimate> {
    let m = models::find(&st, &b.model).ok_or_else(|| ApiError::not_found(format!("Model not found: {}", b.model)))?;
    let s = effective_settings(&st, &m.id, b.settings.as_ref())?;
    let hw = hardware::cached(&st).await;
    let (free, total) = hw.primary_vram();
    Ok(Json(estimate::estimate(&m, &s, free, total)))
}

#[derive(Deserialize)]
pub struct SaveSettingsBody {
    model: String,
    settings: Value,
}

pub async fn put_model_settings(State(st): State<Shared>, Json(b): Json<SaveSettingsBody>) -> ApiResult<Value> {
    let s = effective_settings(&st, &b.model, Some(&b.settings))?;
    st.cfg.write().unwrap().model_settings.insert(b.model.clone(), s);
    st.save_cfg();
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_model(State(st): State<Shared>, Json(b): Json<ModelBody>) -> ApiResult<Value> {
    let m = models::find(&st, &b.model).ok_or_else(|| ApiError::not_found(format!("Model not found: {}", b.model)))?;
    if m.source != "local" {
        return Err(ApiError::bad("This model is managed by Ollama. Remove it there (ollama rm)."));
    }
    runtime::unload(&st, &m.id).await;
    for f in models::files_for(&m) {
        std::fs::remove_file(&f).map_err(|e| ApiError::internal(format!("Couldn't delete {}: {}", f.display(), e)))?;
    }
    st.cfg.write().unwrap().model_settings.remove(&m.id);
    st.save_cfg();
    models::invalidate(&st);
    runtime::emit_status(&st);
    Ok(Json(json!({ "ok": true })))
}

pub async fn events(State(st): State<Shared>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = st.events.subscribe();
    let first = Event::default().event("status").data(runtime::status_json(&st).to_string());
    let live = BroadcastStream::new(rx).filter_map(|r| async move {
        match r {
            Ok(ev) => Some(Ok::<Event, Infallible>(Event::default().event(ev.name).data(ev.data))),
            Err(_) => None, // lagged: the client will catch up on the next status tick
        }
    });
    let s = stream::once(async move { Ok::<Event, Infallible>(first) }).chain(live);
    Sse::new(s).keep_alive(KeepAlive::default())
}

pub async fn logs(State(st): State<Shared>, Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let n: usize = q.get("n").and_then(|v| v.parse().ok()).unwrap_or(200).min(1000);
    let logs = st.logs.lock().unwrap();
    let skip = logs.len().saturating_sub(n);
    let lines: Vec<Value> = logs.iter().skip(skip).map(|l| serde_json::to_value(l).unwrap_or(Value::Null)).collect();
    Json(json!({ "lines": lines }))
}

pub async fn engine_info(State(st): State<Shared>, Query(q): Query<HashMap<String, String>>) -> Json<engine::EngineInfo> {
    if q.contains_key("refresh") {
        return Json(engine::refresh(&st).await);
    }
    let info = st.engine.read().unwrap().clone();
    Json(info)
}

#[derive(Deserialize, Default)]
pub struct InstallBody {
    variant: Option<String>,
}

pub async fn engine_install(State(st): State<Shared>, body: Bytes) -> ApiResult<Value> {
    if st.engine_installing.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(ApiError::new(409, "An engine install is already running."));
    }
    // The body is optional ({"variant": "cpu" | "vulkan" | "cuda"}), so parse it leniently.
    let variant = serde_json::from_slice::<InstallBody>(&body).ok().and_then(|b| b.variant);
    let st2 = st.clone();
    tokio::spawn(async move {
        let _ = engine::install(st2, variant).await;
    });
    Ok(Json(json!({ "ok": true })))
}

pub async fn shutdown(State(st): State<Shared>) -> Json<Value> {
    st.log(None, "shutdown requested");
    st.shutdown.notify_one();
    Json(json!({ "ok": true }))
}
