//! Model library: scans the models folder(s) for GGUF files (and Ollama's blob store) and describes them.
use crate::gguf::{self, GgufMeta};
use crate::state::Shared;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

#[derive(Serialize, Clone, Debug)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub source: String,
    pub arch: String,
    pub quant: Option<String>,
    pub params_label: Option<String>,
    pub context_length: u64,
    pub block_count: u64,
    pub embedding_length: u64,
    pub head_count: u64,
    pub head_count_kv: u64,
    pub vision: bool,
    pub thinking: bool,
    #[serde(skip)]
    pub mmproj: Option<PathBuf>,
}

fn meta_for(st: &Shared, path: &Path) -> Option<Arc<GgufMeta>> {
    let md = std::fs::metadata(path).ok()?;
    let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    let size = md.len();
    {
        let c = st.meta_cache.lock().unwrap();
        if let Some((m, s, meta)) = c.get(path) {
            if *m == mtime && *s == size {
                return Some(meta.clone());
            }
        }
    }
    let meta = Arc::new(gguf::read_meta(path).ok()?);
    st.meta_cache.lock().unwrap().insert(path.to_path_buf(), (mtime, size, meta.clone()));
    Some(meta)
}

fn describe(id: String, name: String, path: &Path, size: u64, source: &str, meta: &GgufMeta, mmproj: Option<PathBuf>) -> ModelInfo {
    let lname = name.to_lowercase();
    let quant = gguf::quant_from_name(&name).or_else(|| meta.file_type.and_then(gguf::file_type_name).map(|s| s.to_string()));
    ModelInfo {
        id,
        name,
        path: path.display().to_string(),
        size,
        source: source.to_string(),
        arch: meta.arch.clone(),
        quant,
        params_label: meta.size_label.clone(),
        context_length: meta.context_length,
        block_count: meta.block_count,
        embedding_length: meta.embedding_length,
        head_count: meta.head_count,
        head_count_kv: meta.head_count_kv,
        vision: mmproj.is_some(),
        thinking: meta.has_think_template || lname.contains("thinking") || lname.contains("-r1") || lname.contains("qwq"),
        mmproj,
    }
}

fn walk(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    if depth > 6 {
        return;
    }
    let rd = match std::fs::read_dir(dir) {
        Ok(r) => r,
        Err(_) => return,
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            walk(&p, depth + 1, out);
        } else if p.extension().map(|x| x.eq_ignore_ascii_case("gguf")).unwrap_or(false) {
            out.push(p);
        }
    }
}

fn is_mmproj(name: &str) -> bool {
    name.to_lowercase().contains("mmproj")
}

/// For "name-00002-of-00005" returns (prefix "name", index 2, total 5).
pub fn shard_info(stem: &str) -> Option<(String, u32, u32)> {
    let pos = stem.rfind("-of-")?;
    let total: u32 = stem[pos + 4..].parse().ok()?;
    let head = &stem[..pos];
    if head.len() < 6 {
        return None;
    }
    let idx_start = head.len() - 5;
    let idx: u32 = head[idx_start..].parse().ok()?;
    let prefix = head[..idx_start].trim_end_matches('-').to_string();
    Some((prefix, idx, total))
}

fn scan_dir(st: &Shared, root: &Path, id_prefix: &str, out: &mut Vec<ModelInfo>) {
    if !root.is_dir() {
        return;
    }
    let mut files = Vec::new();
    walk(root, 0, &mut files);
    files.sort();
    let mut projectors: HashMap<PathBuf, Vec<PathBuf>> = HashMap::new();
    for f in &files {
        let name = f.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if is_mmproj(&name) {
            if let Some(parent) = f.parent() {
                projectors.entry(parent.to_path_buf()).or_default().push(f.clone());
            }
        }
    }
    for f in &files {
        let fname = f.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if is_mmproj(&fname) {
            continue;
        }
        let stem = f.file_stem().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let mut size = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
        let mut display_stem = stem.clone();
        if let Some((prefix, idx, total)) = shard_info(&stem) {
            if idx != 1 {
                continue; // only the first shard represents the model
            }
            display_stem = prefix.clone();
            let parent = f.parent().unwrap_or(root);
            for i in 2..=total {
                let sib = parent.join(format!("{}-{:05}-of-{:05}.gguf", prefix, i, total));
                size += std::fs::metadata(&sib).map(|m| m.len()).unwrap_or(0);
            }
        }
        let meta = match meta_for(st, f) {
            Some(m) => m,
            None => continue,
        };
        let rel = f.strip_prefix(root).unwrap_or(f);
        let mut rel_id = rel.with_file_name(&display_stem).to_string_lossy().replace('\\', "/");
        if rel_id.is_empty() {
            rel_id = display_stem.clone();
        }
        let id = format!("{}{}", id_prefix, rel_id);
        let mmproj = f.parent().and_then(|p| projectors.get(p)).and_then(|list| {
            let lower_stem = display_stem.to_lowercase();
            list.iter()
                .find(|c| {
                    let n = c.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
                    n.contains(&lower_stem)
                })
                .or_else(|| list.iter().find(|c| c.file_name().map(|n| n.to_string_lossy().to_lowercase().contains("f16")).unwrap_or(false)))
                .or_else(|| list.first())
                .cloned()
        });
        out.push(describe(id, display_stem, f, size, "local", &meta, mmproj));
    }
}

fn ollama_root() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("OLLAMA_MODELS") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    dirs::home_dir().map(|h| h.join(".ollama").join("models"))
}

/// Ollama stores each model as a manifest plus content-addressed blobs; the model layer is a plain GGUF.
fn scan_ollama(st: &Shared, out: &mut Vec<ModelInfo>) {
    let root = match ollama_root() {
        Some(r) => r,
        None => return,
    };
    let manifests = root.join("manifests");
    if !manifests.is_dir() {
        return;
    }
    let mut stack: Vec<(PathBuf, Vec<String>)> = vec![(manifests.clone(), Vec::new())];
    while let Some((dir, parts)) = stack.pop() {
        let rd = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            let mut next = parts.clone();
            next.push(name);
            if p.is_dir() {
                if next.len() < 5 {
                    stack.push((p, next));
                }
            } else if next.len() >= 3 {
                let text = match std::fs::read_to_string(&p) {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                let v: serde_json::Value = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let layers = match v.get("layers").and_then(|l| l.as_array()) {
                    Some(l) => l,
                    None => continue,
                };
                let blob = |media: &str| -> Option<PathBuf> {
                    layers
                        .iter()
                        .find(|l| l.get("mediaType").and_then(|m| m.as_str()) == Some(media))
                        .and_then(|l| l.get("digest").and_then(|d| d.as_str()))
                        .map(|d| root.join("blobs").join(d.replace(':', "-")))
                        .filter(|b| b.is_file())
                };
                let model_blob = match blob("application/vnd.ollama.image.model") {
                    Some(b) => b,
                    None => continue,
                };
                let meta = match meta_for(st, &model_blob) {
                    Some(m) => m,
                    None => continue,
                };
                // parts = [registry, namespace, model, tag]; the tag is the file name, the model its directory.
                let n = next.len();
                let tag = &next[n - 1];
                let model = &next[n - 2];
                let ns = if n >= 3 { next[n - 3].as_str() } else { "library" };
                let registry = if n >= 4 { next[n - 4].as_str() } else { "registry.ollama.ai" };
                let mut label = format!("{}:{}", model, tag);
                if ns != "library" {
                    label = format!("{}/{}", ns, label);
                }
                if registry != "registry.ollama.ai" {
                    label = format!("{}/{}", registry, label);
                }
                let size = std::fs::metadata(&model_blob).map(|m| m.len()).unwrap_or(0);
                let mmproj = blob("application/vnd.ollama.image.projector");
                out.push(describe(format!("ollama/{}", label), label, &model_blob, size, "ollama", &meta, mmproj));
            }
        }
    }
}

/// Lists all installed models. Results are cached for a few seconds because this is called on every request.
pub fn list(st: &Shared) -> Vec<ModelInfo> {
    {
        let c = st.models_cache.lock().unwrap();
        if let Some((t, v)) = c.as_ref() {
            if t.elapsed().as_secs() < 3 {
                return v.clone();
            }
        }
    }
    let s = st.settings();
    let mut out = Vec::new();
    scan_dir(st, Path::new(&s.models_dir), "", &mut out);
    for (i, d) in s.extra_model_dirs.iter().enumerate() {
        scan_dir(st, Path::new(d), &format!("ext{}/", i + 1), &mut out);
    }
    if s.scan_ollama {
        scan_ollama(st, &mut out);
    }
    out.sort_by(|a, b| a.id.to_lowercase().cmp(&b.id.to_lowercase()));
    *st.models_cache.lock().unwrap() = Some((Instant::now(), out.clone()));
    out
}

/// All files that make up a model (every shard of a split model).
pub fn files_for(m: &ModelInfo) -> Vec<PathBuf> {
    let p = PathBuf::from(&m.path);
    let stem = p.file_stem().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if let (Some((prefix, _idx, total)), Some(dir)) = (shard_info(&stem), p.parent()) {
        return (1..=total)
            .map(|i| dir.join(format!("{}-{:05}-of-{:05}.gguf", prefix, i, total)))
            .filter(|f| f.exists())
            .collect();
    }
    vec![p]
}

pub fn invalidate(st: &Shared) {
    *st.models_cache.lock().unwrap() = None;
}

pub fn find(st: &Shared, id: &str) -> Option<ModelInfo> {
    list(st).into_iter().find(|m| m.id == id)
}

/// Resolves what an API client typed (full id, bare file name, or an unambiguous fragment) to a model id.
pub fn resolve(models: &[ModelInfo], requested: &str) -> Option<String> {
    let req = requested.trim();
    if req.is_empty() {
        return None;
    }
    if let Some(m) = models.iter().find(|m| m.id == req) {
        return Some(m.id.clone());
    }
    let low = req.to_lowercase();
    if let Some(m) = models.iter().find(|m| m.id.to_lowercase() == low || m.name.to_lowercase() == low) {
        return Some(m.id.clone());
    }
    let suffix = format!("/{}", low);
    let by_suffix: Vec<&ModelInfo> = models.iter().filter(|m| m.id.to_lowercase().ends_with(&suffix)).collect();
    if by_suffix.len() == 1 {
        return Some(by_suffix[0].id.clone());
    }
    let contains: Vec<&ModelInfo> = models.iter().filter(|m| m.id.to_lowercase().contains(&low)).collect();
    if contains.len() == 1 {
        return Some(contains[0].id.clone());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mi(id: &str) -> ModelInfo {
        ModelInfo {
            id: id.into(), name: id.rsplit('/').next().unwrap().into(), path: String::new(), size: 1, source: "local".into(), arch: String::new(),
            quant: None, params_label: None, context_length: 0, block_count: 0, embedding_length: 0, head_count: 0, head_count_kv: 0,
            vision: false, thinking: false, mmproj: None,
        }
    }

    #[test]
    fn shard_names() {
        assert_eq!(shard_info("model-00001-of-00003"), Some(("model".to_string(), 1, 3)));
        assert_eq!(shard_info("Qwen3-235B-Q4_K_M-00002-of-00005"), Some(("Qwen3-235B-Q4_K_M".to_string(), 2, 5)));
        assert_eq!(shard_info("plain-model"), None);
    }

    #[test]
    fn resolves_loose_names() {
        let ms = vec![mi("unsloth/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M"), mi("bartowski/Llama-3.2-3B-GGUF/Llama-3.2-3B-Q4_K_M")];
        assert_eq!(resolve(&ms, "Qwen3-8B-Q4_K_M").as_deref(), Some("unsloth/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M"));
        assert_eq!(resolve(&ms, "llama-3.2-3b-q4_k_m").as_deref(), Some("bartowski/Llama-3.2-3B-GGUF/Llama-3.2-3B-Q4_K_M"));
        assert_eq!(resolve(&ms, "q4_k_m"), None); // ambiguous
        assert_eq!(resolve(&ms, "nonexistent"), None);
    }
}
