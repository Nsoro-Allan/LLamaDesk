//! CPU / RAM / GPU detection. GPUs are found via nvidia-smi, AMD sysfs (Linux), Apple unified memory,
//! and finally `llama-server --list-devices` (covers Vulkan/Intel/AMD on Windows).
use crate::state::Shared;
use crate::util::{capture, hide_window};
use serde::Serialize;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use sysinfo::System;
use tokio::process::Command;

const MIB: u64 = 1024 * 1024;

#[derive(Serialize, Clone, Debug, Default)]
pub struct CpuInfo {
    pub name: String,
    pub physical_cores: usize,
    pub logical_cores: usize,
}
#[derive(Serialize, Clone, Debug, Default)]
pub struct RamInfo {
    pub total: u64,
    pub available: u64,
}
#[derive(Serialize, Clone, Debug)]
pub struct Gpu {
    pub index: u32,
    pub name: String,
    pub backend: String,
    pub vram_total: u64,
    pub vram_free: u64,
}
#[derive(Serialize, Clone, Debug, Default)]
pub struct Hardware {
    pub cpu: CpuInfo,
    pub ram: RamInfo,
    pub gpus: Vec<Gpu>,
    pub unified_memory: bool,
}

impl Hardware {
    /// (free, total) VRAM of the GPU with the most free memory, if any GPU was found.
    pub fn primary_vram(&self) -> (Option<u64>, Option<u64>) {
        match self.gpus.iter().max_by_key(|g| g.vram_free) {
            Some(g) => (Some(g.vram_free), Some(g.vram_total)),
            None => (None, None),
        }
    }
}

/// Parses `nvidia-smi --query-gpu=index,name,memory.total,memory.free --format=csv,noheader,nounits`.
pub fn parse_nvidia_smi(out: &str) -> Vec<Gpu> {
    let mut gpus = Vec::new();
    for (i, line) in out.lines().enumerate() {
        let parts: Vec<&str> = line.split(',').map(|p| p.trim()).collect();
        if parts.len() < 4 {
            continue;
        }
        let total: u64 = match parts[parts.len() - 2].parse() {
            Ok(v) => v,
            Err(_) => continue,
        };
        let free: u64 = match parts[parts.len() - 1].parse() {
            Ok(v) => v,
            Err(_) => continue,
        };
        let index: u32 = parts[0].parse().unwrap_or(i as u32);
        let name = parts[1..parts.len() - 2].join(", ");
        gpus.push(Gpu { index, name, backend: "cuda".into(), vram_total: total * MIB, vram_free: free * MIB });
    }
    gpus
}

/// Parses `llama-server --list-devices`, e.g. `  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 15200 MiB free)`.
pub fn parse_list_devices(out: &str) -> Vec<Gpu> {
    let mut gpus = Vec::new();
    for line in out.lines() {
        let line = line.trim();
        let colon = match line.find(": ") {
            Some(c) => c,
            None => continue,
        };
        let rest = &line[colon + 2..];
        let open = match rest.rfind(" (") {
            Some(o) => o,
            None => continue,
        };
        let inside = rest[open + 2..].trim_end_matches(')');
        if !inside.contains("MiB") {
            continue;
        }
        let nums: Vec<u64> = inside
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse().ok())
            .collect();
        if nums.len() < 2 {
            continue;
        }
        let label = &line[..colon];
        let backend: String = label.trim_end_matches(|c: char| c.is_ascii_digit()).to_lowercase();
        if backend == "cpu" {
            continue;
        }
        gpus.push(Gpu {
            index: gpus.len() as u32,
            name: rest[..open].trim().to_string(),
            backend,
            vram_total: nums[0] * MIB,
            vram_free: nums[1] * MIB,
        });
    }
    gpus
}

#[cfg(target_os = "linux")]
fn amd_sysfs() -> Vec<Gpu> {
    use std::fs;
    let mut out = Vec::new();
    let rd = match fs::read_dir("/sys/class/drm") {
        Ok(r) => r,
        Err(_) => return out,
    };
    let read_u64 = |p: std::path::PathBuf| -> u64 { fs::read_to_string(p).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0) };
    let mut idx = 0u32;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("card") || name.contains('-') {
            continue;
        }
        let dev = e.path().join("device");
        let vendor = fs::read_to_string(dev.join("vendor")).unwrap_or_default();
        if vendor.trim() != "0x1002" {
            continue;
        }
        let total = read_u64(dev.join("mem_info_vram_total"));
        let used = read_u64(dev.join("mem_info_vram_used"));
        if total == 0 {
            continue;
        }
        let label = fs::read_to_string(dev.join("product_name"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("AMD GPU ({})", name));
        out.push(Gpu { index: idx, name: label, backend: "amd".into(), vram_total: total, vram_free: total.saturating_sub(used) });
        idx += 1;
    }
    out
}
#[cfg(not(target_os = "linux"))]
fn amd_sysfs() -> Vec<Gpu> {
    Vec::new()
}

pub async fn detect(llama_server: Option<PathBuf>) -> Hardware {
    let (cpu, ram) = tokio::task::spawn_blocking(|| {
        let sys = System::new_all();
        let name = sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default();
        let logical = sys.cpus().len();
        let physical = sys.physical_core_count().unwrap_or(logical);
        (
            CpuInfo { name, physical_cores: physical, logical_cores: logical },
            RamInfo { total: sys.total_memory(), available: sys.available_memory() },
        )
    })
    .await
    .unwrap_or_default();

    let mut gpus: Vec<Gpu> = Vec::new();
    let mut unified = false;

    let mut smi = Command::new("nvidia-smi");
    smi.args(["--query-gpu=index,name,memory.total,memory.free", "--format=csv,noheader,nounits"]);
    hide_window(&mut smi);
    if let Some((ok, out)) = capture(smi, 4).await {
        if ok {
            gpus = parse_nvidia_smi(&out);
        }
    }
    if gpus.is_empty() {
        gpus = amd_sysfs();
    }
    if gpus.is_empty() && cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        let total = (ram.total as f64 * 0.66) as u64;
        gpus.push(Gpu { index: 0, name: "Apple GPU (unified memory)".into(), backend: "metal".into(), vram_total: total, vram_free: total.min(ram.available) });
        unified = true;
    }
    if gpus.is_empty() {
        if let Some(path) = llama_server {
            let mut c = Command::new(&path);
            c.arg("--list-devices");
            if let Some(dir) = path.parent() {
                c.current_dir(dir);
            }
            if let Some((_, out)) = capture(c, 15).await {
                gpus = parse_list_devices(&out);
            }
        }
    }
    Hardware { cpu, ram, gpus, unified_memory: unified }
}

/// Hardware snapshot with a short cache (free VRAM changes as models load, so keep the TTL small).
pub async fn cached(st: &Shared) -> Hardware {
    {
        let c = st.hw_cache.lock().unwrap();
        if let Some((t, hw)) = c.as_ref() {
            if t.elapsed() < Duration::from_secs(3) {
                return hw.clone();
            }
        }
    }
    let engine = st.engine.read().unwrap().path.clone().map(PathBuf::from);
    let hw = detect(engine).await;
    *st.hw_cache.lock().unwrap() = Some((Instant::now(), hw.clone()));
    hw
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nvidia_smi() {
        let g = parse_nvidia_smi("0, NVIDIA GeForce RTX 4070, 12282, 11000\n1, NVIDIA GeForce RTX 3060, 12288, 100\n");
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].name, "NVIDIA GeForce RTX 4070");
        assert_eq!(g[0].vram_total, 12282 * MIB);
        assert_eq!(g[1].vram_free, 100 * MIB);
        assert!(parse_nvidia_smi("[N/A], x, [N/A], [N/A]").is_empty());
    }

    #[test]
    fn parses_list_devices() {
        let out = "Available devices:\n  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 15200 MiB free)\n  CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 23306 MiB free)\n";
        let g = parse_list_devices(out);
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].backend, "vulkan");
        assert_eq!(g[0].name, "AMD Radeon RX 7800 XT");
        assert_eq!(g[0].vram_free, 15200 * MIB);
        assert_eq!(g[1].backend, "cuda");
    }
}
