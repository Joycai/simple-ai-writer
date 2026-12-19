//! External agent subprocess bridge (direct distribution only).
//!
//! Spawns unmodified external agent CLIs over stdio NDJSON:
//! - `agy`: `["acp"]` (plus optional `"--sandbox"`)
//! - `codex`: `["app-server", "--stdio"]` (sandbox policy is sent over JSON-RPC)
//!
//! Arguments are fixed per [`AgentKind`]; the frontend cannot pass arbitrary
//! flags. Reuses process helpers from `cmd.rs`.

use crate::blocking::blocking;
use crate::cmd::{force_kill_tree, terminate_tree};
use crate::scope::FsScope;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{command, AppHandle, Manager, State};

/// Hard cap for a single NDJSON line from stdout (16 MiB).
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
/// Tail buffer kept per subprocess for stderr diagnostics (64 KiB).
const MAX_STDERR_TAIL_BYTES: usize = 64 * 1024;
/// Grace period between polite termination and forced tree kill.
const TERM_GRACE: Duration = Duration::from_secs(2);
/// Grace period after child exit to let stdout/stderr readers flush before `Exit`.
const DRAIN_GRACE: Duration = Duration::from_secs(2);

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AgentKind {
    #[default]
    Agy,
    Codex,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnReq {
    #[serde(default)]
    pub kind: AgentKind,
    pub exe: String,
    pub cwd: String,
    pub sandbox: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AcpEvent {
    Line { text: String },
    Stderr { text: String },
    Exit { code: Option<i32> },
}

struct AcpProc {
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    exited: AtomicBool,
    killing: AtomicBool,
}

#[derive(Default, Clone)]
pub struct AcpProcs(Arc<Mutex<HashMap<String, Arc<AcpProc>>>>);

/// Fixed CLI arguments passed to each supported external agent binary.
pub(crate) fn build_agent_args(kind: AgentKind, sandbox: bool) -> Vec<&'static str> {
    match kind {
        AgentKind::Agy => {
            if sandbox {
                vec!["acp", "--sandbox"]
            } else {
                vec!["acp"]
            }
        }
        AgentKind::Codex => vec!["app-server", "--stdio"],
    }
}

fn validate_exe(exe: &str, is_windows: bool) -> Result<PathBuf, String> {
    let trimmed = exe.trim();
    if trimmed.is_empty() {
        return Err("Missing external agent executable path".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(format!("Executable path must be absolute: {trimmed}"));
    }
    if is_windows {
        let lower = trimmed.to_ascii_lowercase();
        if !lower.ends_with(".exe") {
            return Err("On Windows, executable path must point to an .exe file (shims like .cmd or .ps1 are not supported)".into());
        }
    }
    if !path.is_file() {
        return Err(format!("Executable file does not exist: {trimmed}"));
    }
    Ok(path)
}

#[cfg(windows)]
fn build_command(kind: AgentKind, exe: &Path, cwd: &Path, sandbox: bool) -> Command {
    let mut cmd = Command::new(exe);
    cmd.args(build_agent_args(kind, sandbox));
    crate::cmd::no_window(&mut cmd);
    cmd.current_dir(cwd);
    cmd
}

#[cfg(unix)]
fn build_command(kind: AgentKind, exe: &Path, cwd: &Path, sandbox: bool) -> Command {
    use std::os::unix::process::CommandExt;
    let (_, shell_path) = crate::cmd::find_unix_shell();
    let mut cmd = Command::new(shell_path);
    cmd.arg("-l")
        .arg("-c")
        .arg("exec \"$0\" \"$@\"")
        .arg(exe)
        .args(build_agent_args(kind, sandbox));
    cmd.process_group(0);
    cmd.current_dir(cwd);
    cmd
}

/// Read one `\n`-terminated line up to `max_bytes`.
/// Returns `Ok(None)` on EOF, `Ok(Some(Ok(bytes)))` for a normal line, or
/// `Ok(Some(Err(())))` if the line exceeded `max_bytes` (drained to newline/EOF).
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<Result<Vec<u8>, ()>>> {
    let mut buf = Vec::new();
    let mut overflow = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() && !overflow {
                return Ok(None);
            }
            return Ok(Some(if overflow { Err(()) } else { Ok(buf) }));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if !overflow {
                if buf.len() + pos > max_bytes {
                    overflow = true;
                } else {
                    buf.extend_from_slice(&available[..pos]);
                }
            }
            reader.consume(pos + 1);
            return Ok(Some(if overflow { Err(()) } else { Ok(buf) }));
        }
        let len = available.len();
        if !overflow {
            if buf.len() + len > max_bytes {
                overflow = true;
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

fn strip_cr(mut bytes: Vec<u8>) -> Vec<u8> {
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    bytes
}

fn spawn_stdout_reader<R: Read + Send + 'static>(
    stdout: R,
    on_event: Channel<AcpEvent>,
) -> Arc<AtomicBool> {
    let done = Arc::new(AtomicBool::new(false));
    let worker_done = done.clone();
    thread::spawn(move || {
        let mut reader = BufReader::with_capacity(64 * 1024, stdout);
        loop {
            match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
                Ok(None) | Err(_) => break,
                Ok(Some(Err(()))) => {
                    let _ = on_event.send(AcpEvent::Stderr {
                        text: "line too long".into(),
                    });
                }
                Ok(Some(Ok(raw))) => {
                    let cleaned = strip_cr(raw);
                    if cleaned.is_empty() {
                        continue;
                    }
                    let text = String::from_utf8_lossy(&cleaned).into_owned();
                    let _ = on_event.send(AcpEvent::Line { text });
                }
            }
        }
        worker_done.store(true, Ordering::SeqCst);
    });
    done
}

fn spawn_stderr_reader<R: Read + Send + 'static>(
    stderr: R,
    on_event: Channel<AcpEvent>,
) -> Arc<AtomicBool> {
    let done = Arc::new(AtomicBool::new(false));
    let worker_done = done.clone();
    thread::spawn(move || {
        let mut reader = BufReader::with_capacity(16 * 1024, stderr);
        loop {
            match read_bounded_line(&mut reader, MAX_STDERR_TAIL_BYTES) {
                Ok(None) | Err(_) => break,
                Ok(Some(Err(()))) => {
                    let _ = on_event.send(AcpEvent::Stderr {
                        text: "stderr line too long".into(),
                    });
                }
                Ok(Some(Ok(raw))) => {
                    let cleaned = strip_cr(raw);
                    if cleaned.is_empty() {
                        continue;
                    }
                    let text = String::from_utf8_lossy(&cleaned).into_owned();
                    let _ = on_event.send(AcpEvent::Stderr { text });
                }
            }
        }
        worker_done.store(true, Ordering::SeqCst);
    });
    done
}

fn wait_for_drain(flags: &[Arc<AtomicBool>]) {
    let deadline = Instant::now() + DRAIN_GRACE;
    while flags.iter().any(|f| !f.load(Ordering::SeqCst)) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
}

fn kill_proc(proc_entry: Arc<AcpProc>) {
    if proc_entry.exited.load(Ordering::SeqCst) {
        return;
    }
    if proc_entry.killing.swap(true, Ordering::SeqCst) {
        return;
    }
    // Closing stdin first gives well-behaved stdio servers a clean EOF.
    if let Ok(mut guard) = proc_entry.stdin.lock() {
        guard.take();
    }
    let pid = proc_entry.pid;
    thread::spawn(move || {
        terminate_tree(pid);
        let deadline = Instant::now() + TERM_GRACE;
        while !proc_entry.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
        if !proc_entry.exited.load(Ordering::SeqCst) {
            force_kill_tree(pid);
        }
    });
}

/// Kill every tracked ACP subprocess (called on application exit).
pub fn kill_all(app: &AppHandle) {
    let entries: Vec<Arc<AcpProc>> = {
        let procs = app.state::<AcpProcs>();
        let mut guard = procs.0.lock().unwrap();
        guard.drain().map(|(_, entry)| entry).collect()
    };
    for entry in entries {
        if let Ok(mut stdin) = entry.stdin.lock() {
            stdin.take();
        }
        if !entry.exited.load(Ordering::SeqCst) {
            terminate_tree(entry.pid);
            force_kill_tree(entry.pid);
        }
    }
}

#[command]
pub async fn acp_spawn(
    req: SpawnReq,
    on_event: Channel<AcpEvent>,
    scope: State<'_, FsScope>,
    procs: State<'_, AcpProcs>,
) -> Result<String, String> {
    let scope = scope.inner().clone();
    let procs = procs.inner().clone();
    blocking(move || {
        scope.check(&req.cwd)?;
        let cwd: PathBuf = Path::new(&req.cwd).components().collect();
        if !cwd.is_dir() {
            return Err(format!("Working directory does not exist: {}", req.cwd));
        }
        let exe = validate_exe(&req.exe, cfg!(windows))?;
        let mut cmd = build_command(req.kind, &exe, &cwd, req.sandbox);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("NO_COLOR", "1");
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("cannot start {}: {e}", exe.display()))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let id = format!("acp-{}", NEXT_ID.fetch_add(1, Ordering::SeqCst));
        let entry = Arc::new(AcpProc {
            pid,
            stdin: Mutex::new(stdin),
            exited: AtomicBool::new(false),
            killing: AtomicBool::new(false),
        });
        procs.0.lock().unwrap().insert(id.clone(), entry.clone());

        let mut drain_flags = Vec::with_capacity(2);
        if let Some(out) = stdout {
            drain_flags.push(spawn_stdout_reader(out, on_event.clone()));
        }
        if let Some(err) = stderr {
            drain_flags.push(spawn_stderr_reader(err, on_event.clone()));
        }

        let wait_id = id.clone();
        let wait_procs = procs.clone();
        thread::spawn(move || {
            let status = child.wait().ok();
            entry.exited.store(true, Ordering::SeqCst);
            if let Ok(mut guard) = entry.stdin.lock() {
                guard.take();
            }
            wait_procs.0.lock().unwrap().remove(&wait_id);
            // Let reader threads flush trailing lines/stderr before signalling exit.
            wait_for_drain(&drain_flags);
            let _ = on_event.send(AcpEvent::Exit {
                code: status.and_then(|s| s.code()),
            });
        });

        Ok(id)
    })
    .await
}

#[command]
pub async fn acp_write(id: String, line: String, procs: State<'_, AcpProcs>) -> Result<(), String> {
    let entry = procs
        .0
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| "ACP process is not running".to_string())?;
    blocking(move || {
        let mut guard = entry
            .stdin
            .lock()
            .map_err(|_| "ACP stdin lock poisoned".to_string())?;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| "ACP process stdin is closed".to_string())?;
        stdin
            .write_all(line.as_bytes())
            .and_then(|()| stdin.write_all(b"\n"))
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("failed to write to ACP process: {e}"))
    })
    .await
}

#[command]
pub fn acp_kill(id: String, procs: State<'_, AcpProcs>) -> Result<(), String> {
    let entry = procs.0.lock().unwrap().get(&id).cloned();
    if let Some(entry) = entry {
        kill_proc(entry);
    }
    Ok(())
}

/// Relative paths where npm-installed `@openai/codex` places its native Windows binary.
const CODEX_WIN_NPM_SUFFIXES: &[&[&str]] = &[
    // Current npm layout (verified against codex-cli 0.179.0).
    &[
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
    ],
    &[
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
    ],
    &[
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-arm64",
        "vendor",
        "aarch64-pc-windows-msvc",
        "bin",
        "codex.exe",
    ],
    &[
        "node_modules",
        "@openai",
        "codex-win32-arm64",
        "vendor",
        "aarch64-pc-windows-msvc",
        "bin",
        "codex.exe",
    ],
    // Older npm layout (`vendor/<triple>/codex/codex.exe`).
    &[
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "codex",
        "codex.exe",
    ],
    &[
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "codex",
        "codex.exe",
    ],
    &[
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-arm64",
        "vendor",
        "aarch64-pc-windows-msvc",
        "codex",
        "codex.exe",
    ],
    &[
        "node_modules",
        "@openai",
        "codex-win32-arm64",
        "vendor",
        "aarch64-pc-windows-msvc",
        "codex",
        "codex.exe",
    ],
];

fn join_segments(base: &Path, segments: &[&str]) -> PathBuf {
    let mut out = base.to_path_buf();
    for seg in segments {
        out.push(seg);
    }
    out
}

/// Build deduplicated candidate executable paths for the requested agent.
/// Pure for unit testing.
pub(crate) fn detect_candidates(
    kind: AgentKind,
    path_var: Option<&OsStr>,
    local_app_data: Option<&OsStr>,
    app_data: Option<&OsStr>,
    home: Option<&OsStr>,
    shell_hit: Option<&str>,
    is_windows: bool,
) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |p: PathBuf| {
        if p.as_os_str().is_empty() {
            return;
        }
        let key = if is_windows {
            p.to_string_lossy().to_ascii_lowercase()
        } else {
            p.to_string_lossy().into_owned()
        };
        if seen.insert(key) {
            out.push(p);
        }
    };

    let bin_name = match kind {
        AgentKind::Agy => "agy",
        AgentKind::Codex => "codex",
    };

    if let Some(hit) = shell_hit.map(str::trim).filter(|s| !s.is_empty()) {
        push(PathBuf::from(hit));
    }

    if is_windows {
        let exe_name = format!("{bin_name}.exe");
        match kind {
            AgentKind::Agy => {
                if let Some(local) = local_app_data {
                    push(PathBuf::from(local).join("agy").join("bin").join(&exe_name));
                }
                if let Some(pv) = path_var {
                    for dir in std::env::split_paths(pv) {
                        push(dir.join(&exe_name));
                    }
                }
            }
            AgentKind::Codex => {
                let mut roots: Vec<PathBuf> = Vec::new();
                if let Some(local) = local_app_data {
                    push(
                        PathBuf::from(local)
                            .join("codex")
                            .join("bin")
                            .join(&exe_name),
                    );
                }
                if let Some(pv) = path_var {
                    roots.extend(std::env::split_paths(pv));
                }
                if let Some(ad) = app_data {
                    roots.push(PathBuf::from(ad).join("npm"));
                }
                for dir in &roots {
                    push(dir.join(&exe_name));
                    for suffix in CODEX_WIN_NPM_SUFFIXES {
                        push(join_segments(dir, suffix));
                    }
                }
            }
        }
    } else {
        if let Some(pv) = path_var {
            for dir in std::env::split_paths(pv) {
                push(dir.join(bin_name));
            }
        }
        if let Some(h) = home {
            push(PathBuf::from(h).join(".local").join("bin").join(bin_name));
        }
        push(PathBuf::from("/opt/homebrew/bin").join(bin_name));
        push(PathBuf::from("/usr/local/bin").join(bin_name));
    }

    out
}

#[cfg(unix)]
fn unix_shell_which(kind: AgentKind) -> Option<String> {
    let cmd_str = match kind {
        AgentKind::Agy => "command -v agy",
        AgentKind::Codex => "command -v codex",
    };
    let (_, shell_path) = crate::cmd::find_unix_shell();
    let out = Command::new(shell_path)
        .args(["-l", "-c", cmd_str])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty() && Path::new(&s).is_absolute()).then_some(s)
}

#[cfg(not(unix))]
fn unix_shell_which(_kind: AgentKind) -> Option<String> {
    None
}

#[command]
pub async fn acp_detect(kind: Option<AgentKind>) -> Result<Vec<String>, String> {
    let kind = kind.unwrap_or_default();
    blocking(move || {
        let path_var = std::env::var_os("PATH");
        let local_app_data = std::env::var_os("LOCALAPPDATA");
        let app_data = std::env::var_os("APPDATA");
        let home = std::env::var_os("HOME");
        let shell_hit = unix_shell_which(kind);
        let candidates = detect_candidates(
            kind,
            path_var.as_deref(),
            local_app_data.as_deref(),
            app_data.as_deref(),
            home.as_deref(),
            shell_hit.as_deref(),
            cfg!(windows),
        );
        Ok(candidates
            .into_iter()
            .filter(|p| p.is_file())
            .map(|p| p.to_string_lossy().into_owned())
            .collect())
    })
    .await
}

/// Timeout for one-shot `agy usage --json` queries.
const USAGE_TIMEOUT: Duration = Duration::from_secs(15);
/// Hard cap for `agy usage --json` stdout payload (1 MiB).
const MAX_USAGE_BYTES: u64 = 1024 * 1024;

#[command]
pub async fn acp_usage(exe: String, cwd: String) -> Result<String, String> {
    blocking(move || {
        let exe_path = validate_exe(&exe, cfg!(windows))?;
        let mut cmd = Command::new(&exe_path);
        cmd.args(["usage", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !cwd.trim().is_empty() && Path::new(&cwd).is_dir() {
            cmd.current_dir(&cwd);
        }
        #[cfg(windows)]
        crate::cmd::no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start `{} usage`: {e}", exe_path.display()))?;

        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        let out_handle = thread::spawn(move || {
            let mut buf = String::new();
            if let Some(s) = stdout.take() {
                let _ = s.take(MAX_USAGE_BYTES).read_to_string(&mut buf);
            }
            buf
        });
        let err_handle = thread::spawn(move || {
            let mut buf = String::new();
            if let Some(s) = stderr.take() {
                let _ = s
                    .take(MAX_STDERR_TAIL_BYTES as u64)
                    .read_to_string(&mut buf);
            }
            buf
        });

        let deadline = Instant::now() + USAGE_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Ok(st),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        force_kill_tree(child.id());
                        let _ = child.wait();
                        break Err("agy usage timed out".to_string());
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                Err(e) => {
                    force_kill_tree(child.id());
                    let _ = child.wait();
                    break Err(format!("Failed waiting for agy usage: {e}"));
                }
            }
        };

        let out_str = out_handle.join().unwrap_or_default();
        let err_str = err_handle.join().unwrap_or_default();
        let exit = status?;
        if exit.success() {
            Ok(out_str)
        } else {
            let detail = err_str.trim();
            if !detail.is_empty() {
                Err(detail.to_string())
            } else if !out_str.trim().is_empty() {
                Err(out_str.trim().to_string())
            } else {
                Err(format!("agy usage exited with status {exit}"))
            }
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn agent_args_are_fixed() {
        assert_eq!(build_agent_args(AgentKind::Agy, false), vec!["acp"]);
        assert_eq!(
            build_agent_args(AgentKind::Agy, true),
            vec!["acp", "--sandbox"]
        );
        assert_eq!(
            build_agent_args(AgentKind::Codex, false),
            vec!["app-server", "--stdio"]
        );
        assert_eq!(
            build_agent_args(AgentKind::Codex, true),
            vec!["app-server", "--stdio"]
        );
    }

    #[cfg(windows)]
    #[test]
    fn detect_candidates_windows_dedupes_and_orders() {
        let local = OsStr::new(r"C:\Users\me\AppData\Local");
        let path = OsStr::new(r"C:\Users\me\AppData\Local\agy\bin;C:\Tools");
        let got = detect_candidates(
            AgentKind::Agy,
            Some(path),
            Some(local),
            None,
            None,
            None,
            true,
        );
        let strs: Vec<String> = got
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(strs.len(), 2);
        assert!(strs[0].to_ascii_lowercase().ends_with(r"\agy\bin\agy.exe"));
        assert!(strs[1].to_ascii_lowercase().ends_with(r"\tools\agy.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn detect_candidates_windows_codex_includes_npm_vendor_paths() {
        let local = OsStr::new(r"C:\Users\me\AppData\Local");
        let app_data = OsStr::new(r"C:\Users\me\AppData\Roaming");
        let path = OsStr::new(r"C:\Node");
        let got = detect_candidates(
            AgentKind::Codex,
            Some(path),
            Some(local),
            Some(app_data),
            None,
            None,
            true,
        );
        let lowered: Vec<String> = got
            .iter()
            .map(|p| p.to_string_lossy().to_ascii_lowercase())
            .collect();
        assert!(lowered.iter().any(|p| p.ends_with(
            r"c:\node\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe"
        )));
        assert!(lowered.iter().any(|p| p.ends_with(
            r"c:\node\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex\codex.exe"
        )));
        assert!(lowered
            .iter()
            .any(|p| p.ends_with(r"c:\users\me\appdata\roaming\npm\codex.exe")));
        assert!(lowered
            .iter()
            .any(|p| p.ends_with(r"c:\users\me\appdata\local\codex\bin\codex.exe")));
    }

    #[cfg(unix)]
    #[test]
    fn detect_candidates_unix_includes_defaults_and_shell_hit() {
        let home = OsStr::new("/Users/me");
        let path = OsStr::new("/usr/local/bin:/custom/bin");
        let got = detect_candidates(
            AgentKind::Agy,
            Some(path),
            None,
            None,
            Some(home),
            Some("/opt/homebrew/bin/agy"),
            false,
        );
        let strs: Vec<String> = got
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            strs,
            vec![
                "/opt/homebrew/bin/agy",
                "/usr/local/bin/agy",
                "/custom/bin/agy",
                "/Users/me/.local/bin/agy",
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn detect_candidates_unix_codex_includes_defaults() {
        let home = OsStr::new("/Users/me");
        let path = OsStr::new("/usr/local/bin:/custom/bin");
        let got = detect_candidates(
            AgentKind::Codex,
            Some(path),
            None,
            None,
            Some(home),
            Some("/opt/homebrew/bin/codex"),
            false,
        );
        let strs: Vec<String> = got
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            strs,
            vec![
                "/opt/homebrew/bin/codex",
                "/usr/local/bin/codex",
                "/custom/bin/codex",
                "/Users/me/.local/bin/codex",
            ]
        );
    }

    #[test]
    fn read_bounded_line_handles_normal_and_overflow() {
        let mut cursor = Cursor::new(b"hello\r\n0123456789\nend".to_vec());
        let first = read_bounded_line(&mut cursor, 8).unwrap().unwrap().unwrap();
        assert_eq!(strip_cr(first), b"hello");
        let second = read_bounded_line(&mut cursor, 8).unwrap().unwrap();
        assert!(second.is_err());
        let third = read_bounded_line(&mut cursor, 8).unwrap().unwrap().unwrap();
        assert_eq!(third, b"end");
        assert!(read_bounded_line(&mut cursor, 8).unwrap().is_none());
    }

    #[test]
    fn validate_exe_rejects_relative_and_windows_shims() {
        assert!(validate_exe("agy.exe", true).is_err());
        assert!(validate_exe(r"C:\bin\agy.cmd", true).is_err());
        assert!(validate_exe(r"C:\bin\agy.ps1", true).is_err());
        assert!(validate_exe("", false).is_err());
    }
}
