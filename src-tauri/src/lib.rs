//! LLamaDesk desktop shell. The UI is a client of the LLamaDesk engine daemon (`llamadesk-daemon`); this
//! file starts that daemon when the app launches (unless one is already running), makes sure it never
//! outlives the app, and provides a native "save as" dialog for chat exports.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent, State};
use tauri_plugin_dialog::DialogExt;

/// The daemon process this app started (None if the user already runs one, e.g. headless).
#[derive(Default)]
struct DaemonProc(Mutex<Option<Child>>);

#[derive(Serialize, Default)]
struct DaemonInfo {
    /// We started a daemon process.
    spawned: bool,
    /// Something already listens on the configured port (a headless daemon, or a remote engine).
    already_running: bool,
    binary: Option<String>,
    error: Option<String>,
}

fn parse_base(base: &str) -> (String, u16) {
    let rest = base.trim().trim_start_matches("http://").trim_start_matches("https://");
    let hostport = rest.split('/').next().unwrap_or(rest);
    match hostport.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse().unwrap_or(11500)),
        None => (hostport.to_string(), 11500),
    }
}

fn is_local(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1" | "0.0.0.0")
}

fn port_open(host: &str, port: u16) -> bool {
    format!("{}:{}", host, port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut addrs| addrs.next())
        .map(|addr| TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok())
        .unwrap_or(false)
}

/// Looks for the daemon: $LLAMADESK_DAEMON, next to this executable (installed app), the repository's
/// build output (development), then PATH.
fn find_daemon() -> Option<PathBuf> {
    let name = if cfg!(windows) { "llamadesk-daemon.exe" } else { "llamadesk-daemon" };
    if let Ok(p) = std::env::var("LLAMADESK_DAEMON") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let c = dir.join(name);
            if c.is_file() {
                return Some(c);
            }
        }
    }
    let target = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("daemon").join("target");
    for profile in ["release", "debug"] {
        let c = target.join(profile).join(name);
        if c.is_file() {
            return Some(c);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let c = dir.join(name);
            if c.is_file() {
                return Some(c);
            }
        }
    }
    None
}

/// Starts the engine daemon on the port from `base` unless one is already reachable there.
#[tauri::command]
async fn start_daemon(state: State<'_, DaemonProc>, base: String) -> Result<DaemonInfo, String> {
    let (host, port) = parse_base(&base);
    let mut info = DaemonInfo::default();
    if !is_local(&host) {
        info.already_running = true; // a remote engine: nothing for us to start
        return Ok(info);
    }
    let probe_host = if host == "localhost" || host == "0.0.0.0" { "127.0.0.1" } else { host.as_str() };
    if port_open(probe_host, port) {
        info.already_running = true;
        return Ok(info);
    }
    let mut guard = state.0.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        if let Ok(None) = child.try_wait() {
            info.spawned = true; // our daemon is still starting up
            return Ok(info);
        }
        *guard = None;
    }
    let bin = match find_daemon() {
        Some(b) => b,
        None => {
            info.error = Some("llamadesk-daemon was not found. Build it with `npm run daemon:build`, or reinstall the app.".into());
            return Ok(info);
        }
    };
    info.binary = Some(bin.display().to_string());
    let mut cmd = Command::new(&bin);
    cmd.args(["serve", "--host", "127.0.0.1", "--port"])
        .arg(port.to_string())
        .arg("--exit-on-stdin-close")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    match cmd.spawn() {
        Ok(child) => {
            *guard = Some(child);
            info.spawned = true;
        }
        Err(e) => info.error = Some(format!("Couldn't start {}: {}", bin.display(), e)),
    }
    Ok(info)
}

/// Closing the daemon's stdin makes it unload every model and exit; kill it if it doesn't within ~4 s.
fn stop_daemon(state: &DaemonProc) {
    let child = state.0.lock().unwrap().take();
    if let Some(mut child) = child {
        drop(child.stdin.take());
        for _ in 0..40 {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
    }
}

/// Native "Save as…" dialog + write. Returns the chosen path, or None if the user cancelled.
#[tauri::command]
async fn save_file(app: tauri::AppHandle, filename: String, data_b64: String) -> Result<Option<String>, String> {
    let bytes = STANDARD.decode(data_b64.as_bytes()).map_err(|e| e.to_string())?;
    let picked = app.dialog().file().set_file_name(&filename).blocking_save_file();
    match picked {
        Some(p) => {
            let path = p.into_path().map_err(|e| e.to_string())?;
            std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
            Ok(Some(path.display().to_string()))
        }
        None => Ok(None),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(DaemonProc::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_stt::init())
        .invoke_handler(tauri::generate_handler![start_daemon, save_file])
        .setup(|app| {
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle()
                    .plugin(tauri_plugin_process::init())?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop_daemon(&handle.state::<DaemonProc>());
        }
    });
}
