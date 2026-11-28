//! Small helpers shared across the daemon.
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Turns a user/remote supplied relative path into a safe one: no absolute paths, no `..`, no drive prefixes.
pub fn sanitize_rel(s: &str) -> Option<PathBuf> {
    let s = s.trim().replace('\\', "/");
    if s.is_empty() {
        return None;
    }
    let mut out = PathBuf::new();
    for c in Path::new(&s).components() {
        match c {
            Component::Normal(x) => out.push(x),
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Splits a command line the way a shell would for simple cases (single/double quotes, no escapes).
pub fn shell_split(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in s.chars() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else {
                    cur.push(c);
                }
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                    started = true;
                } else if c.is_whitespace() {
                    if started {
                        out.push(std::mem::take(&mut cur));
                        started = false;
                    }
                } else {
                    cur.push(c);
                    started = true;
                }
            }
        }
    }
    if started {
        out.push(cur);
    }
    out
}

/// Recursively merges `patch` into `base` (objects are merged key by key, everything else is replaced).
pub fn merge_json(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            for (k, v) in p {
                match b.get_mut(k) {
                    Some(existing) if existing.is_object() && v.is_object() => merge_json(existing, v),
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, p) => *b = p.clone(),
    }
}

/// Prevents a console window from flashing up when spawning helper processes on Windows.
#[cfg(windows)]
pub fn hide_window(cmd: &mut Command) {
    cmd.creation_flags(0x0800_0000);
}
#[cfg(not(windows))]
pub fn hide_window(_cmd: &mut Command) {}

/// Runs a prepared command with a timeout and returns (success, stdout+stderr). None if it could not run.
pub async fn capture(mut cmd: Command, secs: u64) -> Option<(bool, String)> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    hide_window(&mut cmd);
    let child = cmd.spawn().ok()?;
    let out = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    let mut text = String::from_utf8_lossy(&out.stdout).to_string();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Some((out.status.success(), text))
}

pub fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{}.exe", base)
    } else {
        base.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_blocks_traversal() {
        assert!(sanitize_rel("../etc/passwd").is_none());
        assert!(sanitize_rel("/abs/path").is_none());
        assert!(sanitize_rel("a/../../b").is_none());
        assert_eq!(sanitize_rel("owner/repo/file.gguf"), Some(PathBuf::from("owner").join("repo").join("file.gguf")));
        assert_eq!(sanitize_rel("a\\b.gguf"), Some(PathBuf::from("a").join("b.gguf")));
        assert!(sanitize_rel("").is_none());
    }

    #[test]
    fn shell_split_handles_quotes() {
        assert_eq!(shell_split("--n-cpu-moe 12 --rope-scaling yarn"), vec!["--n-cpu-moe", "12", "--rope-scaling", "yarn"]);
        assert_eq!(shell_split("--chat-template \"my template\" -x"), vec!["--chat-template", "my template", "-x"]);
        assert_eq!(shell_split("   "), Vec::<String>::new());
    }

    #[test]
    fn merge_is_recursive() {
        let mut a = serde_json::json!({"a": 1, "n": {"x": 1, "y": 2}});
        merge_json(&mut a, &serde_json::json!({"n": {"y": 3}, "b": true}));
        assert_eq!(a, serde_json::json!({"a": 1, "n": {"x": 1, "y": 3}, "b": true}));
    }
}
