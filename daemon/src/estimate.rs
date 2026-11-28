//! VRAM / RAM estimate and automatic GPU-layer suggestion.
//!
//! Model: weights are spread evenly over the transformer blocks (94%) plus the embedding/output head (6%).
//! The KV cache grows with `ctx * parallel` and lives on the same device as its layer. A compute buffer
//! proportional to the micro-batch is added once any layer is offloaded. The suggestion keeps a 10% VRAM margin.
use crate::config::LoadSettings;
use crate::models::ModelInfo;
use serde::Serialize;

const MIB: f64 = 1024.0 * 1024.0;

#[derive(Serialize, Debug, Clone)]
pub struct Estimate {
    pub total_layers: u32,
    pub layer_bytes: u64,
    pub kv_bytes_per_layer: u64,
    pub kv_bytes_total: u64,
    pub compute_bytes: u64,
    pub effective_ctx: u32,
    pub total_ctx: u32,
    pub vram_free: u64,
    pub vram_total: u64,
    pub suggested_ngl: u32,
    pub applied_ngl: u32,
    pub est_vram_bytes: u64,
    pub est_ram_bytes: u64,
    pub fits: bool,
    pub full_offload: bool,
}

/// Bytes per KV cache element for each ggml type.
pub fn kv_elem_bytes(t: &str) -> f64 {
    match t {
        "f32" => 4.0,
        "f16" | "bf16" => 2.0,
        "q8_0" => 1.0625,
        "q5_1" => 0.75,
        "q5_0" => 0.6875,
        "q4_1" => 0.625,
        "q4_0" | "iq4_nl" => 0.5625,
        _ => 2.0,
    }
}

/// Context length actually used per chat: the requested value, capped at what the model was trained for.
pub fn effective_ctx(m: &ModelInfo, s: &LoadSettings) -> u32 {
    let want = if s.ctx_size == 0 { 8192 } else { s.ctx_size };
    if m.context_length > 0 {
        let cap = m.context_length.min(u32::MAX as u64) as u32;
        want.min(cap)
    } else {
        want
    }
}

pub fn estimate(m: &ModelInfo, s: &LoadSettings, vram_free: Option<u64>, vram_total: Option<u64>) -> Estimate {
    let l = m.block_count.max(1) as u32;
    let layers = l as f64;
    let embd = m.embedding_length.max(1) as f64;
    let heads_u: u64 = if m.head_count > 0 { m.head_count } else { (m.embedding_length / 128).max(1) };
    let kv_heads_u: u64 = if m.head_count_kv > 0 { m.head_count_kv } else { heads_u };
    let head_dim = embd / heads_u as f64;
    let kv_tok_layer = kv_heads_u as f64 * head_dim * (kv_elem_bytes(&s.cache_type_k) + kv_elem_bytes(&s.cache_type_v));

    let ctx = effective_ctx(m, s);
    let parallel = s.parallel.max(1);
    let total_ctx = ctx.saturating_mul(parallel);
    let kv_layer = kv_tok_layer * total_ctx as f64;

    let size = m.size as f64;
    let layer = size * 0.94 / layers;
    let output = size * 0.06;
    let compute = 200.0 * MIB + s.ubatch_size as f64 * MIB;
    let per_layer = layer + kv_layer;

    let free = vram_free.unwrap_or(0) as f64;
    let budget = free * 0.9 - compute;
    let n: u32 = if vram_free.is_none() || budget <= 0.0 || per_layer <= 0.0 {
        0
    } else {
        (budget / per_layer).floor().max(0.0) as u32
    };
    let suggested = if n >= l {
        if budget >= layers * per_layer + output { l } else { l - 1 }
    } else {
        n
    };
    let applied = if s.n_gpu_layers < 0 { suggested } else { (s.n_gpu_layers as u32).min(l) };
    let full = applied >= l;
    let output_on_gpu: f64 = if full { output } else { 0.0 };
    let output_on_cpu: f64 = if full { 0.0 } else { output };
    let vram: f64 = if applied > 0 {
        (applied as f64) * per_layer + output_on_gpu + compute
    } else {
        0.0
    };
    let ram: f64 = ((l - applied) as f64) * per_layer + output_on_cpu;

    Estimate {
        total_layers: l,
        layer_bytes: layer.round() as u64,
        kv_bytes_per_layer: kv_layer.round() as u64,
        kv_bytes_total: (kv_layer * layers).round() as u64,
        compute_bytes: compute.round() as u64,
        effective_ctx: ctx,
        total_ctx,
        vram_free: vram_free.unwrap_or(0),
        vram_total: vram_total.unwrap_or(0),
        suggested_ngl: suggested,
        applied_ngl: applied,
        est_vram_bytes: vram.round() as u64,
        est_ram_bytes: ram.round() as u64,
        fits: vram <= free,
        full_offload: full,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const GIB: u64 = 1024 * 1024 * 1024;

    fn qwen3_8b() -> ModelInfo {
        ModelInfo {
            id: "t/q".into(), name: "q".into(), path: String::new(), size: 5 * GIB, source: "local".into(), arch: "qwen3".into(),
            quant: None, params_label: None, context_length: 40960, block_count: 36, embedding_length: 4096, head_count: 32,
            head_count_kv: 8, vision: false, thinking: true, mmproj: None::<PathBuf>,
        }
    }
    fn s(ctx: u32, par: u32) -> LoadSettings {
        LoadSettings { ctx_size: ctx, parallel: par, ..Default::default() }
    }
    const FREE: u64 = 10 * GIB + GIB / 2;

    #[test]
    fn small_context_fully_offloads() {
        let e = estimate(&qwen3_8b(), &s(4096, 1), Some(FREE), Some(12 * GIB));
        assert!(e.full_offload);
        assert_eq!(e.suggested_ngl, 36);
        assert!(e.fits);
    }

    #[test]
    fn huge_context_offloads_fewer_layers_and_q8_kv_recovers_some() {
        let big = estimate(&qwen3_8b(), &s(40960, 4), Some(FREE), Some(12 * GIB));
        assert!(big.suggested_ngl < 36);
        let q8 = LoadSettings { cache_type_k: "q8_0".into(), cache_type_v: "q8_0".into(), ..s(40960, 4) };
        let e = estimate(&qwen3_8b(), &q8, Some(FREE), Some(12 * GIB));
        assert!(e.suggested_ngl > big.suggested_ngl);
    }

    #[test]
    fn no_gpu_means_cpu_only() {
        let e = estimate(&qwen3_8b(), &s(8192, 2), None, None);
        assert_eq!(e.suggested_ngl, 0);
        assert_eq!(e.est_vram_bytes, 0);
        assert!(e.est_ram_bytes > 4 * GIB);
    }

    #[test]
    fn manual_layers_are_respected_and_capped() {
        let m = LoadSettings { n_gpu_layers: 10, ..s(8192, 1) };
        assert_eq!(estimate(&qwen3_8b(), &m, Some(FREE), Some(12 * GIB)).applied_ngl, 10);
        let m = LoadSettings { n_gpu_layers: 999, ..s(8192, 1) };
        assert_eq!(estimate(&qwen3_8b(), &m, Some(FREE), Some(12 * GIB)).applied_ngl, 36);
    }

    #[test]
    fn context_is_capped_at_training_length() {
        let e = estimate(&qwen3_8b(), &s(1_000_000, 1), Some(FREE), Some(12 * GIB));
        assert_eq!(e.effective_ctx, 40960);
    }
}
