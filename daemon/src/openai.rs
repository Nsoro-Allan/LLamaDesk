//! OpenAI-compatible endpoints. Requests are routed to the right llama-server (loading it on demand) and the
//! response, including server-sent-event streams, is passed straight through. Because every request is its own
//! task and llama-server serves several slots at once, many chats run concurrently (continuous batching).
use crate::api::error_response;
use crate::models;
use crate::runtime;
use crate::state::Shared;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::Json;
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};

pub async fn list_models(State(st): State<Shared>) -> Json<Value> {
    let loaded: Vec<String> = st
        .instances
        .read()
        .unwrap()
        .iter()
        .filter(|(_, i)| i.is_ready())
        .map(|(k, _)| k.clone())
        .collect();
    let data: Vec<Value> = models::list(&st)
        .iter()
        .map(|m| {
            json!({
                "id": m.id, "object": "model", "created": 0, "owned_by": "llamadesk",
                "meta": { "loaded": loaded.contains(&m.id), "size": m.size, "context_length": m.context_length, "quant": m.quant, "vision": m.vision }
            })
        })
        .collect();
    Json(json!({ "object": "list", "data": data }))
}

pub async fn chat(State(st): State<Shared>, body: Bytes) -> Response {
    proxy(st, "/v1/chat/completions", body).await
}
pub async fn completions(State(st): State<Shared>, body: Bytes) -> Response {
    proxy(st, "/v1/completions", body).await
}
pub async fn embeddings(State(st): State<Shared>, body: Bytes) -> Response {
    proxy(st, "/v1/embeddings", body).await
}

/// Picks the model to use when the client didn't name one: a loaded model, or the only installed one.
fn default_model(st: &Shared, all: &[models::ModelInfo]) -> Option<String> {
    let loaded = st
        .instances
        .read()
        .unwrap()
        .iter()
        .find(|(_, i)| i.is_ready())
        .map(|(k, _)| k.clone());
    if loaded.is_some() {
        return loaded;
    }
    if all.len() == 1 {
        return Some(all[0].id.clone());
    }
    None
}

async fn proxy(st: Shared, path: &'static str, body: Bytes) -> Response {
    let mut v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => return error_response(400, format!("Invalid JSON body: {}", e)),
    };
    if !v.is_object() {
        return error_response(400, "The request body must be a JSON object.");
    }
    let all = models::list(&st);
    if all.is_empty() {
        return error_response(404, "No models are installed. Download one in the LLamaDesk app or place a .gguf file in the models folder.");
    }
    let requested = v.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
    let id = if requested.trim().is_empty() {
        match default_model(&st, &all) {
            Some(id) => id,
            None => return error_response(400, "The 'model' field is required when several models are installed."),
        }
    } else {
        match models::resolve(&all, &requested) {
            Some(id) => id,
            None => return error_response(404, format!("Model '{}' not found. GET /v1/models lists what is installed.", requested)),
        }
    };

    let inst = match runtime::ensure_loaded(&st, &id, None, false).await {
        Ok(i) => i,
        Err(e) => return error_response(503, e),
    };
    v["model"] = json!(id);
    let payload = match serde_json::to_vec(&v) {
        Ok(p) => p,
        Err(e) => return error_response(500, e.to_string()),
    };
    // Held for as long as the response body is being streamed: keeps the model from being idle-unloaded mid-reply.
    let guard = runtime::begin(&inst);
    let url = format!("http://127.0.0.1:{}{}", inst.port, path);
    let upstream = match st.http.post(&url).header("Content-Type", "application/json").body(payload).send().await {
        Ok(r) => r,
        Err(e) => return error_response(502, format!("The engine didn't respond: {}", e)),
    };
    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut builder = Response::builder().status(status).header("x-llamadesk-model", id.as_str());
    if let Some(ct) = upstream.headers().get("content-type") {
        builder = builder.header(header::CONTENT_TYPE, ct.as_bytes());
    }
    let stream = upstream.bytes_stream().map(move |chunk| {
        let _keep_alive = &guard;
        chunk
    });
    match builder.header(header::CACHE_CONTROL, "no-cache").body(Body::from_stream(stream)) {
        Ok(r) => r,
        Err(e) => error_response(500, e.to_string()),
    }
}
