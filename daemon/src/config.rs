//! Persisted configuration: daemon-wide settings and per-model load settings.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

const KV_TYPES: [&str; 9] = ["f32", "f16", "bf16", "q8_0", "q5_1", "q5_0", "q4_1", "q4_0", "iq4_nl"];

/// How a model is loaded. These map directly onto llama-server flags.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct LoadSettings {
    /// GPU layers (-ngl). Negative = automatic, based on free VRAM at load time.
    pub n_gpu_layers: i32,
    /// Context length *per parallel chat* (-c = ctx_size * parallel).
    pub ctx_size: u32,
    /// Logical batch size (-b).
    pub batch_size: u32,
    /// Physical micro-batch size (-ub).
    pub ubatch_size: u32,
    /// "auto" | "on" | "off" (-fa).
    pub flash_attn: String,
    /// KV cache key type (-ctk).
    pub cache_type_k: String,
    /// KV cache value type (-ctv). Anything but f16/f32/bf16 requires flash attention.
    pub cache_type_v: String,
    /// Concurrent chats served by continuous batching (-np).
    pub parallel: u32,
    /// CPU threads (-t). 0 = automatic.
    pub threads: u32,
    pub mlock: bool,
    pub no_mmap: bool,
    /// Extra llama-server arguments, appended verbatim.
    pub extra_args: String,
}

impl Default for LoadSettings {
    fn default() -> Self {
        LoadSettings {
            n_gpu_layers: -1,
            ctx_size: 8192,
            batch_size: 2048,
            ubatch_size: 512,
            flash_attn: "auto".into(),
            cache_type_k: "f16".into(),
            cache_type_v: "f16".into(),
            parallel: 2,
            threads: 0,
            mlock: false,
            no_mmap: false,
            extra_args: String::new(),
        }
    }
}

impl LoadSettings {
    /// Clamps values into ranges llama-server accepts so a bad request can't produce a crash loop.
    pub fn sanitized(mut self) -> Self {
        self.parallel = self.parallel.clamp(1, 16);
        if self.ctx_size != 0 {
            self.ctx_size = self.ctx_size.clamp(256, 4_194_304);
        }
        self.batch_size = self.batch_size.clamp(32, 16384);
        self.ubatch_size = self.ubatch_size.clamp(32, 8192).min(self.batch_size);
        if !matches!(self.flash_attn.as_str(), "auto" | "on" | "off") {
            self.flash_attn = "auto".into();
        }
        if !KV_TYPES.contains(&self.cache_type_k.as_str()) {
            self.cache_type_k = "f16".into();
        }
        if !KV_TYPES.contains(&self.cache_type_v.as_str()) {
            self.cache_type_v = "f16".into();
        }
        self.threads = self.threads.min(512);
        self
    }

    pub fn quantized_v(&self) -> bool {
        !matches!(self.cache_type_v.as_str(), "f16" | "f32" | "bf16")
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct DaemonSettings {
    /// Unload models that have been idle this long. 0 = never.
    pub idle_timeout_secs: u64,
    /// Send a tiny background prompt right after loading to cut first-token latency.
    pub warmup: bool,
    /// Models kept in memory at once; the least recently used idle one is unloaded to make room.
    pub max_loaded_models: u32,
    pub models_dir: String,
    pub extra_model_dirs: Vec<String>,
    pub llama_server_path: Option<String>,
    pub api_key: Option<String>,
    /// Also list models already downloaded by Ollama (their blobs are plain GGUF files).
    pub scan_ollama: bool,
    pub default_settings: LoadSettings,
}

impl Default for DaemonSettings {
    fn default() -> Self {
        DaemonSettings {
            idle_timeout_secs: 600,
            warmup: true,
            max_loaded_models: 2,
            models_dir: String::new(),
            extra_model_dirs: Vec::new(),
            llama_server_path: None,
            api_key: None,
            scan_ollama: true,
            default_settings: LoadSettings::default(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Persisted {
    pub settings: DaemonSettings,
    pub model_settings: HashMap<String, LoadSettings>,
}

impl Persisted {
    pub fn load(path: &Path) -> Persisted {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    /// Atomic save: write a temp file, then rename over the old one.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let tmp = path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(self).unwrap_or_else(|_| "{}".into());
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_json_fills_defaults() {
        let s: LoadSettings = serde_json::from_str(r#"{"ctx_size": 4096}"#).unwrap();
        assert_eq!(s.ctx_size, 4096);
        assert_eq!(s.batch_size, 2048);
        assert_eq!(s.n_gpu_layers, -1);
    }

    #[test]
    fn sanitize_clamps() {
        let s = LoadSettings { parallel: 99, ubatch_size: 4096, batch_size: 512, cache_type_k: "bogus".into(), flash_attn: "maybe".into(), ..Default::default() }.sanitized();
        assert_eq!(s.parallel, 16);
        assert_eq!(s.ubatch_size, 512);
        assert_eq!(s.cache_type_k, "f16");
        assert_eq!(s.flash_attn, "auto");
    }
}
