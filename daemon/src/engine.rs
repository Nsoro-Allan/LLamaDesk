//! The inference engine is llama.cpp's `llama-server`. This module finds it, probes which flags this build
//! supports (they changed across versions), and can download a suitable release automatically.
use crate::downloads;
use crate::state::Shared;
use crate::util::{capture, exe_name};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Serialize, Clone, Debug, Default)]
pub struct Supports {
    /// `-fa` takes a value (`on|off|auto`) in this build; older builds use a bare `-fa` flag.
    pub flash_attn_value: bool,
    pub kv_unified: bool,
    pub reasoning_format: bool,
    pub jinja: bool,
    pub no_webui: bool,
    pub list_devices: bool,
    pub mmproj: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct EngineInfo {
    pub found: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub backend: Option<String>,
    pub supports: Supports,
    pub install_dir: String,
}

pub fn engine_dir(st: &Shared) -> PathBuf {
    st.data_dir.join("engine")
}

fn find_in(dir: &Path, depth: u32) -> Option<PathBuf> {
    if depth > 5 {
        return None;
    }
    let want = exe_name("llama-server");
    let rd = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        if p.is_file() {
            if p.file_name().map(|n| n.to_string_lossy() == want.as_str()).unwrap_or(false) {
                return Some(p);
            }
        } else if p.is_dir() {
            subdirs.push(p);
        }
    }
    for d in subdirs {
        if let Some(f) = find_in(&d, depth + 1) {
            return Some(f);
        }
    }
    None
}

fn resolve_candidate(p: &str) -> Option<PathBuf> {
    let p = p.trim();
    if p.is_empty() {
        return None;
    }
    let pb = PathBuf::from(p);
    if pb.is_file() {
        return Some(pb);
    }
    if pb.is_dir() {
        return find_in(&pb, 0);
    }
    None
}

/// Looks for llama-server: configured path, env var, the managed engine folder, next to the daemon, then PATH.
pub fn locate(st: &Shared) -> Option<PathBuf> {
    let s = st.settings();
    if let Some(p) = s.llama_server_path.as_deref().and_then(resolve_candidate) {
        return Some(p);
    }
    if let Ok(p) = std::env::var("LLAMADESK_LLAMA_SERVER") {
        if let Some(f) = resolve_candidate(&p) {
            return Some(f);
        }
    }
    if let Some(f) = find_in(&engine_dir(st), 0) {
        return Some(f);
    }
    let beside = st.exe_dir.join(exe_name("llama-server"));
    if beside.is_file() {
        return Some(beside);
    }
    if let Some(f) = find_in(&st.exe_dir.join("engine"), 0) {
        return Some(f);
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let c = dir.join(exe_name("llama-server"));
            if c.is_file() {
                return Some(c);
            }
        }
    }
    None
}

pub fn parse_version(out: &str) -> Option<String> {
    // e.g. "version: 6789 (a1b2c3d)"
    let idx = out.find("version:")?;
    let rest = out[idx + 8..].trim_start();
    let tok: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if tok.is_empty() {
        None
    } else {
        Some(format!("b{}", tok))
    }
}

pub fn parse_help(out: &str) -> Supports {
    let flash_line = out.lines().find(|l| l.contains("--flash-attn")).unwrap_or("");
    Supports {
        flash_attn_value: flash_line.contains("on|off|auto") || flash_line.contains("[on|off"),
        kv_unified: out.contains("--kv-unified"),
        reasoning_format: out.contains("--reasoning-format"),
        jinja: out.contains("--jinja"),
        no_webui: out.contains("--no-webui"),
        list_devices: out.contains("--list-devices"),
        mmproj: out.contains("--mmproj"),
    }
}

fn detect_backend(dir: Option<&Path>) -> String {
    let mut names: Vec<String> = Vec::new();
    if let Some(d) = dir {
        if let Ok(rd) = std::fs::read_dir(d) {
            for e in rd.flatten() {
                names.push(e.file_name().to_string_lossy().to_lowercase());
            }
        }
    }
    let has = |s: &str| names.iter().any(|n| n.contains(s));
    if has("ggml-cuda") {
        "cuda".into()
    } else if has("ggml-hip") {
        "rocm".into()
    } else if has("ggml-vulkan") {
        "vulkan".into()
    } else if has("ggml-sycl") {
        "sycl".into()
    } else if has("ggml-metal") || cfg!(target_os = "macos") {
        "metal".into()
    } else {
        "cpu".into()
    }
}

pub async fn probe(path: &Path) -> EngineInfo {
    let mut info = EngineInfo { found: true, path: Some(path.display().to_string()), ..Default::default() };
    let dir = path.parent().map(|d| d.to_path_buf());
    let mk = |arg: &str| {
        let mut c = Command::new(path);
        c.arg(arg);
        if let Some(d) = &dir {
            c.current_dir(d);
        }
        c
    };
    if let Some((_, out)) = capture(mk("--version"), 20).await {
        info.version = parse_version(&out);
    }
    if let Some((_, out)) = capture(mk("--help"), 20).await {
        info.supports = parse_help(&out);
    }
    info.backend = Some(detect_backend(dir.as_deref()));
    info
}

/// Re-detects the engine and caches the result.
pub async fn refresh(st: &Shared) -> EngineInfo {
    let mut info = match locate(st) {
        Some(p) => probe(&p).await,
        None => EngineInfo::default(),
    };
    info.install_dir = engine_dir(st).display().to_string();
    *st.engine.write().unwrap() = info.clone();
    st.log(None, match &info.path {
        Some(p) => format!("engine: {} ({} {})", p, info.backend.clone().unwrap_or_default(), info.version.clone().unwrap_or_default()),
        None => "engine: llama-server not found (install it from the app, or set LLAMADESK_LLAMA_SERVER)".to_string(),
    });
    info
}

/* ----------------------------------------------------------------- installer */

fn tokens_after_bin(lname: &str) -> Vec<String> {
    let after = match lname.find("-bin-") {
        Some(i) => &lname[i + 5..],
        None => lname,
    };
    after.split(|c: char| c == '-' || c == '.').map(|s| s.to_string()).collect()
}

/// Picks the best release asset for this OS/arch and variant ("cpu" | "vulkan" | "cuda").
pub fn pick_asset(names: &[String], os: &str, arch: &str, variant: &str) -> Option<usize> {
    let os_tokens: &[&str] = match os {
        "windows" => &["win"],
        "macos" => &["macos"],
        _ => &["ubuntu", "linux"],
    };
    let arch_tokens: &[&str] = match arch {
        "aarch64" | "arm64" => &["arm64", "aarch64"],
        _ => &["x64", "x86_64", "amd64"],
    };
    let accel = ["vulkan", "cuda", "hip", "sycl", "opencl", "rocm", "kompute", "openvino", "musa", "cann"];
    let mut best: Option<(i32, usize)> = None;
    for (i, n) in names.iter().enumerate() {
        let l = n.to_lowercase();
        if !(l.starts_with("llama-") && l.contains("-bin-") && (l.ends_with(".zip") || l.ends_with(".tar.gz"))) {
            continue;
        }
        let toks = tokens_after_bin(&l);
        if !toks.iter().any(|t| os_tokens.contains(&t.as_str())) {
            continue;
        }
        if !toks.iter().any(|t| arch_tokens.contains(&t.as_str())) {
            continue;
        }
        let has = |s: &str| toks.iter().any(|t| t == s);
        let has_accel = accel.iter().any(|a| has(*a));
        let score: i32 = match variant {
            "vulkan" => {
                if has("vulkan") { 1 } else { continue }
            }
            "cuda" => {
                if has("cuda") { if has("12") { 2 } else { 1 } } else { continue }
            }
            _ => {
                if has_accel {
                    continue;
                }
                if has("cpu") { 3 } else if has("avx2") { 2 } else { 1 }
            }
        };
        if best.map(|(s, _)| score > s).unwrap_or(true) {
            best = Some((score, i));
        }
    }
    best.map(|(_, i)| i)
}

pub fn cuda_version(name: &str) -> Option<String> {
    let l = name.to_lowercase();
    let i = l.find("cuda-")?;
    let v: String = l[i + 5..].chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let v = v.trim_end_matches('.').to_string();
    if v.is_empty() { None } else { Some(v) }
}

fn current_os() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}
fn current_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else {
        "x86_64"
    }
}

/// One GitHub release and its downloadable files as (file name, download url).
pub struct Release {
    pub tag: String,
    pub assets: Vec<(String, String)>,
}

/// The newest release (searching newest first) that has a build for this platform and variant.
/// llama.cpp's "latest" release is not always one that carries binaries (library-version releases such as
/// v1.1.0 only ship metadata), so `/releases/latest` can't be trusted; the `bNNNN` build releases are found
/// by walking the list instead.
pub fn pick_release(releases: &[Release], os: &str, arch: &str, variant: &str) -> Option<(usize, usize)> {
    for (ri, r) in releases.iter().enumerate() {
        let names: Vec<String> = r.assets.iter().map(|(n, _)| n.clone()).collect();
        if let Some(ai) = pick_asset(&names, os, arch, variant) {
            return Some((ri, ai));
        }
    }
    None
}

async fn recent_releases(st: &Shared) -> Result<Vec<Release>, String> {
    let resp = st
        .http
        .get("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=40")
        .header("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("Couldn't reach GitHub: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub returned HTTP {} (rate limited? try again in a few minutes)", resp.status().as_u16()));
    }
    let v: serde_json::Value = resp.json().await.map_err(|e| format!("Unexpected GitHub response: {}", e))?;
    let list = v.as_array().ok_or("Unexpected response from GitHub")?;
    let mut out: Vec<Release> = Vec::new();
    for r in list {
        if r.get("draft").and_then(|d| d.as_bool()).unwrap_or(false) {
            continue;
        }
        let tag = r.get("tag_name").and_then(|t| t.as_str()).unwrap_or("").to_string();
        let mut assets: Vec<(String, String)> = Vec::new();
        if let Some(arr) = r.get("assets").and_then(|a| a.as_array()) {
            for x in arr {
                let name = x.get("name").and_then(|n| n.as_str());
                let url = x.get("browser_download_url").and_then(|u| u.as_str());
                if let (Some(n), Some(u)) = (name, url) {
                    assets.push((n.to_string(), u.to_string()));
                }
            }
        }
        out.push(Release { tag, assets });
    }
    Ok(out)
}

fn extract_archive(archive: &Path, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let name = archive.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let f = std::fs::File::open(archive).map_err(|e| e.to_string())?;
    if name.ends_with(".zip") {
        let mut z = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
        z.extract(dest).map_err(|e| e.to_string())
    } else if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        let gz = flate2::read::GzDecoder::new(f);
        let mut t = tar::Archive::new(gz);
        t.unpack(dest).map_err(|e| e.to_string())
    } else {
        Err(format!("Unsupported archive type: {}", name))
    }
}

#[cfg(unix)]
fn make_executable(p: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755));
}
#[cfg(not(unix))]
fn make_executable(_p: &Path) {}

/// Downloads and unpacks a llama.cpp release into the managed engine folder.
/// `variant`: "auto" (default), "cpu", "vulkan" or "cuda" (Windows, adds the CUDA runtime).
pub async fn install(st: Shared, variant: Option<String>) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    if st.engine_installing.swap(true, Ordering::SeqCst) {
        return Err("An engine install is already running.".into());
    }
    let result = install_inner(&st, variant).await;
    st.engine_installing.store(false, Ordering::SeqCst);
    if let Err(e) = &result {
        st.log(None, format!("engine install failed: {}", e));
        downloads::report_error(&st, "engine", "llama.cpp engine", e);
    }
    result
}

async fn install_inner(st: &Shared, variant: Option<String>) -> Result<(), String> {
    let (os, arch) = (current_os(), current_arch());
    let hw = crate::hardware::cached(st).await;
    let chosen = match variant.as_deref() {
        Some(v) if matches!(v, "cpu" | "vulkan" | "cuda") => v.to_string(),
        _ => {
            if os == "macos" || hw.gpus.is_empty() { "cpu".to_string() } else { "vulkan".to_string() }
        }
    };
    st.log(None, format!("engine install: looking for a {} build for {}-{}", chosen, os, arch));
    let releases = recent_releases(st).await?;
    let (ri, ai) = pick_release(&releases, os, arch, &chosen)
        .or_else(|| if chosen != "cpu" { pick_release(&releases, os, arch, "cpu") } else { None })
        .ok_or_else(|| {
            format!(
                "None of the {} most recent llama.cpp releases has a {} build for {}-{}. Download llama.cpp manually and set its path in Settings.",
                releases.len(), chosen, os, arch
            )
        })?;
    let release = &releases[ri];
    let dest = engine_dir(st);
    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;

    let (main_name, main_url) = release.assets[ai].clone();
    st.log(None, format!("engine install: using llama.cpp {} ({})", release.tag, main_name));
    let mut archives: Vec<PathBuf> = Vec::new();
    archives.push(downloads::download_asset(st, "engine", &main_name, &main_url, &dest.join(&main_name)).await?);
    if chosen == "cuda" {
        if let Some(ver) = cuda_version(&main_name) {
            let rt = release.assets.iter().find(|(n, _)| {
                let l = n.to_lowercase();
                l.starts_with("cudart-") && l.contains(&format!("cuda-{}", ver)) && l.ends_with(".zip")
            });
            if let Some((n, u)) = rt {
                archives.push(downloads::download_asset(st, "engine", n, u, &dest.join(n)).await?);
            }
        }
    }
    // A new install replaces earlier ones, so llama-server always comes from the newest build.
    if let Ok(rd) = std::fs::read_dir(&dest) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
            }
        }
    }
    // The tag names a folder, so keep it to safe characters.
    let mut tag_dir: String = release
        .tag
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .collect();
    if tag_dir.is_empty() || tag_dir.chars().all(|c| c == '.') {
        tag_dir = "build".to_string();
    }
    let target_dir = dest.join(tag_dir);
    let dest2 = target_dir.clone();
    let archives2 = archives.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        for a in &archives2 {
            extract_archive(a, &dest2)?;
            let _ = std::fs::remove_file(a);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(bin) = find_in(&dest, 0) {
        make_executable(&bin);
    }
    let info = refresh(st).await;
    downloads::finish_engine_items(st, info.found);
    if info.found {
        Ok(())
    } else {
        Err("The engine was downloaded but llama-server wasn't found inside it.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names() -> Vec<String> {
        [
            "llama-b7000-bin-win-cpu-x64.zip",
            "llama-b7000-bin-win-cpu-arm64.zip",
            "llama-b7000-bin-win-cuda-12.4-x64.zip",
            "llama-b7000-bin-win-cuda-13.1-x64.zip",
            "llama-b7000-bin-win-vulkan-x64.zip",
            "llama-b7000-bin-win-sycl-x64.zip",
            "cudart-llama-bin-win-cuda-12.4-x64.zip",
            "llama-b7000-bin-ubuntu-x64.tar.gz",
            "llama-b7000-bin-ubuntu-vulkan-x64.tar.gz",
            "llama-b7000-bin-macos-arm64.tar.gz",
            "llama-b7000-bin-macos-x64.tar.gz",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect()
    }

    #[test]
    fn picks_expected_assets() {
        let n = names();
        let pick = |os, arch, v| pick_asset(&n, os, arch, v).map(|i| n[i].as_str());
        assert_eq!(pick("windows", "x86_64", "cpu"), Some("llama-b7000-bin-win-cpu-x64.zip"));
        assert_eq!(pick("windows", "aarch64", "cpu"), Some("llama-b7000-bin-win-cpu-arm64.zip"));
        assert_eq!(pick("windows", "x86_64", "vulkan"), Some("llama-b7000-bin-win-vulkan-x64.zip"));
        assert_eq!(pick("windows", "x86_64", "cuda"), Some("llama-b7000-bin-win-cuda-12.4-x64.zip"));
        assert_eq!(pick("linux", "x86_64", "cpu"), Some("llama-b7000-bin-ubuntu-x64.tar.gz"));
        assert_eq!(pick("linux", "x86_64", "vulkan"), Some("llama-b7000-bin-ubuntu-vulkan-x64.tar.gz"));
        assert_eq!(pick("macos", "aarch64", "cpu"), Some("llama-b7000-bin-macos-arm64.tar.gz"));
        assert_eq!(pick("macos", "x86_64", "cpu"), Some("llama-b7000-bin-macos-x64.tar.gz"));
        assert_eq!(pick("linux", "aarch64", "cpu"), None);
    }

    #[test]
    fn skips_releases_without_binaries() {
        // GitHub's "latest" is sometimes a library-version release (v1.1.0) that only ships metadata.
        let releases = vec![
            Release { tag: "v1.1.0".into(), assets: vec![("nightly-tag.txt".into(), "u0".into())] },
            Release { tag: "b12263".into(), assets: vec![("llama-b12263-bin-ubuntu-x64.tar.gz".into(), "u1".into()), ("llama-b12263-bin-win-cpu-x64.zip".into(), "u2".into())] },
        ];
        assert_eq!(pick_release(&releases, "linux", "x86_64", "cpu"), Some((1, 0)));
        assert_eq!(pick_release(&releases, "windows", "x86_64", "cpu"), Some((1, 1)));
        assert_eq!(pick_release(&releases, "linux", "x86_64", "vulkan"), None);
        assert_eq!(pick_release(&[], "linux", "x86_64", "cpu"), None);
    }

    #[test]
    fn parses_versions_and_help() {
        assert_eq!(parse_version("version: 6789 (a1b2c3d)\nbuilt with gcc").as_deref(), Some("b6789"));
        assert_eq!(parse_version("nothing here"), None);
        let new = "-fa,   --flash-attn [on|off|auto]  set Flash Attention use ('on', 'off', or 'auto')\n--jinja\n--reasoning-format FORMAT\n--kv-unified";
        let s = parse_help(new);
        assert!(s.flash_attn_value && s.jinja && s.reasoning_format && s.kv_unified);
        let old = "-fa,   --flash-attn   enable Flash Attention (default: disabled)";
        assert!(!parse_help(old).flash_attn_value);
    }

    #[test]
    fn cuda_version_from_name() {
        assert_eq!(cuda_version("llama-b7000-bin-win-cuda-12.4-x64.zip").as_deref(), Some("12.4"));
        assert_eq!(cuda_version("llama-b7000-bin-win-vulkan-x64.zip"), None);
    }
}
