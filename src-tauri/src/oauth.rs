//! Loopback HTTP OAuth callback listener for desktop authorization flows.
//!
//! Native desktop apps use an ephemeral loopback redirect (`http://127.0.0.1:<port>/callback`)
//! paired with PKCE and a random `state` token. The listener runs only for the duration of a
//! single authorization attempt, ignores browser side-requests like `/favicon.ico`, verifies
//! `state` against the expected value before accepting a code, replies with a static localized
//! HTML page (never reflecting query strings), and brings the app window forward when done.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{command, State, WebviewWindow};

use crate::blocking::blocking;

const DEFAULT_TIMEOUT_MS: u64 = 180_000;
const MAX_TIMEOUT_MS: u64 = 600_000;
const MAX_REQUEST_BYTES: usize = 16 * 1024;
const SOCKET_IO_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OAuthLoopbackHandle {
    pub session_id: String,
    pub port: u16,
    pub redirect_uri: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum OAuthCallbackResult {
    Code {
        code: String,
    },
    Error {
        error: String,
        #[serde(rename = "errorDescription")]
        error_description: Option<String>,
    },
    Cancelled,
    Timeout,
}

struct PendingSession {
    port: u16,
    cancelled: Arc<AtomicBool>,
    rx: Mutex<Option<mpsc::Receiver<OAuthCallbackResult>>>,
    tx: mpsc::SyncSender<OAuthCallbackResult>,
}

/// Managed registry of in-flight loopback OAuth listeners.
#[derive(Default)]
pub struct OAuthPending(Mutex<HashMap<String, Arc<PendingSession>>>);

fn next_session_id() -> String {
    use std::sync::atomic::AtomicU64;
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("oauth-{now:x}-{n}")
}

fn wake_listener(port: u16) {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(250));
}

fn is_zh(lang: Option<&str>) -> bool {
    lang.is_some_and(|l| l.to_ascii_lowercase().starts_with("zh"))
}

fn static_html_response(status_line: &str, title: &str, heading: &str, body: &str) -> Vec<u8> {
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;\
         background:#faf8f4;color:#2c2925;display:flex;align-items:center;justify-content:center;\
         min-height:100vh;margin:0;padding:24px;box-sizing:border-box;}}\
         .card{{max-width:420px;padding:28px 32px;border:1px solid #e6dfd5;background:#fff;\
         border-radius:10px;text-align:center;line-height:1.6;}}\
         h1{{font-size:18px;margin:0 0 10px;font-weight:600;}}p{{font-size:14px;color:#635c54;margin:0;}}\
         </style></head><body><main class=\"card\"><h1>{heading}</h1><p>{body}</p></main></body></html>"
    );
    format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{html}",
        html.len()
    )
    .into_bytes()
}

fn send_http(mut stream: TcpStream, bytes: &[u8]) {
    let _ = stream.write_all(bytes);
    let _ = stream.flush();
}

fn read_http_request_target(stream: &mut TcpStream) -> Option<String> {
    let _ = stream.set_read_timeout(Some(SOCKET_IO_TIMEOUT));
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_REQUEST_BYTES {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let header_text = String::from_utf8_lossy(&buf);
    let first_line = header_text.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?;
    if method != "GET" {
        return None;
    }
    Some(parts.next()?.to_owned())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_callback_target(target: &str) -> (&str, HashMap<String, String>) {
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };
    let mut params = HashMap::new();
    if let Some(q) = query {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            params.insert(percent_decode(k), percent_decode(v));
        }
    }
    (path, params)
}

fn run_listener(
    listener: TcpListener,
    expected_state: String,
    zh: bool,
    cancelled: Arc<AtomicBool>,
    tx: mpsc::SyncSender<OAuthCallbackResult>,
    on_complete: impl Fn() + Send + 'static,
) {
    for incoming in listener.incoming() {
        if cancelled.load(Ordering::Acquire) {
            let _ = tx.try_send(OAuthCallbackResult::Cancelled);
            return;
        }
        let Ok(mut stream) = incoming else {
            continue;
        };
        let Some(target) = read_http_request_target(&mut stream) else {
            if cancelled.load(Ordering::Acquire) {
                let _ = tx.try_send(OAuthCallbackResult::Cancelled);
                return;
            }
            send_http(
                stream,
                b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            continue;
        };
        let (path, params) = parse_callback_target(&target);
        if path != "/callback" {
            send_http(
                stream,
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            continue;
        }

        let state = params.get("state").map(String::as_str);
        if state != Some(expected_state.as_str()) {
            let html = if zh {
                static_html_response(
                    "400 Bad Request",
                    "授权校验失败",
                    "授权状态校验失败",
                    "请返回应用重新发起连接。",
                )
            } else {
                static_html_response(
                    "400 Bad Request",
                    "Authorization Failed",
                    "Authorization state mismatch",
                    "Please return to the app and try connecting again.",
                )
            };
            send_http(stream, &html);
            let _ = tx.try_send(OAuthCallbackResult::Error {
                error: "state_mismatch".to_owned(),
                error_description: None,
            });
            on_complete();
            return;
        }

        if let Some(err) = params.get("error") {
            let html = if zh {
                static_html_response(
                    "200 OK",
                    "授权未完成",
                    "未完成 Google 授权",
                    "您可以关闭此标签页并返回应用。",
                )
            } else {
                static_html_response(
                    "200 OK",
                    "Authorization Not Completed",
                    "Google authorization was not completed",
                    "You can close this tab and return to the app.",
                )
            };
            send_http(stream, &html);
            let _ = tx.try_send(OAuthCallbackResult::Error {
                error: err.clone(),
                error_description: params.get("error_description").cloned(),
            });
            on_complete();
            return;
        }

        if let Some(code) = params.get("code").filter(|c| !c.is_empty()) {
            let html = if zh {
                static_html_response(
                    "200 OK",
                    "授权成功",
                    "Google 账号已授权",
                    "您可以关闭此标签页并返回应用。",
                )
            } else {
                static_html_response(
                    "200 OK",
                    "Authorization Complete",
                    "Google account authorized",
                    "You can close this tab and return to the app.",
                )
            };
            send_http(stream, &html);
            let _ = tx.try_send(OAuthCallbackResult::Code { code: code.clone() });
            on_complete();
            return;
        }

        let html = if zh {
            static_html_response(
                "400 Bad Request",
                "授权参数缺失",
                "缺少授权码",
                "请返回应用重试。",
            )
        } else {
            static_html_response(
                "400 Bad Request",
                "Missing Authorization Code",
                "Missing authorization code",
                "Please return to the app and try again.",
            )
        };
        send_http(stream, &html);
        let _ = tx.try_send(OAuthCallbackResult::Error {
            error: "missing_code".to_owned(),
            error_description: None,
        });
        on_complete();
        return;
    }
}

fn spawn_session_with_listener(
    expected_state: String,
    lang: Option<String>,
    on_complete: impl Fn() + Send + 'static,
) -> std::io::Result<(OAuthLoopbackHandle, Arc<PendingSession>)> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let session_id = next_session_id();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let cancelled = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::sync_channel(1);
    let session = Arc::new(PendingSession {
        port,
        cancelled: Arc::clone(&cancelled),
        rx: Mutex::new(Some(rx)),
        tx: tx.clone(),
    });
    let zh = is_zh(lang.as_deref());
    std::thread::spawn(move || {
        run_listener(listener, expected_state, zh, cancelled, tx, on_complete);
    });
    Ok((
        OAuthLoopbackHandle {
            session_id,
            port,
            redirect_uri,
        },
        session,
    ))
}

fn wait_for_session(session: &Arc<PendingSession>, timeout: Duration) -> OAuthCallbackResult {
    let rx = session.rx.lock().unwrap_or_else(|e| e.into_inner()).take();
    let Some(rx) = rx else {
        return OAuthCallbackResult::Cancelled;
    };
    match rx.recv_timeout(timeout) {
        Ok(res) => res,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            session.cancelled.store(true, Ordering::Release);
            wake_listener(session.port);
            OAuthCallbackResult::Timeout
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => OAuthCallbackResult::Cancelled,
    }
}

fn cancel_session(session: &Arc<PendingSession>) {
    session.cancelled.store(true, Ordering::Release);
    let _ = session.tx.try_send(OAuthCallbackResult::Cancelled);
    wake_listener(session.port);
}

#[command]
pub fn oauth_loopback_start(
    expected_state: String,
    lang: Option<String>,
    window: WebviewWindow,
    pending: State<'_, OAuthPending>,
) -> Result<OAuthLoopbackHandle, String> {
    if expected_state.trim().is_empty() {
        return Err("expected_state must not be empty".to_owned());
    }
    let (handle, session) = spawn_session_with_listener(expected_state, lang, move || {
        let _ = window.unminimize();
        let _ = window.set_focus();
    })
    .map_err(|e| format!("Failed to start loopback OAuth listener: {e}"))?;
    pending
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(handle.session_id.clone(), session);
    Ok(handle)
}

#[command]
pub async fn oauth_loopback_wait(
    session_id: String,
    timeout_ms: Option<u64>,
    pending: State<'_, OAuthPending>,
) -> Result<OAuthCallbackResult, String> {
    let session = pending
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "Unknown or expired OAuth session".to_owned())?;
    let wait_ms = timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(100, MAX_TIMEOUT_MS);
    let result =
        blocking(move || Ok(wait_for_session(&session, Duration::from_millis(wait_ms)))).await?;
    pending
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&session_id);
    Ok(result)
}

#[command]
pub fn oauth_loopback_cancel(
    session_id: String,
    pending: State<'_, OAuthPending>,
) -> Result<(), String> {
    if let Some(session) = pending
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&session_id)
    {
        cancel_session(&session);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http_get(port: u16, path_and_query: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let req = format!(
            "GET {path_and_query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).unwrap();
        resp
    }

    #[test]
    fn percent_decodes_and_parses_query_params() {
        let (path, params) = parse_callback_target(
            "/callback?code=4%2F0abc+xyz&state=s%3D1&error_description=a%26b",
        );
        assert_eq!(path, "/callback");
        assert_eq!(params.get("code").map(String::as_str), Some("4/0abc xyz"));
        assert_eq!(params.get("state").map(String::as_str), Some("s=1"));
        assert_eq!(
            params.get("error_description").map(String::as_str),
            Some("a&b")
        );
    }

    #[test]
    fn ignores_non_callback_requests_then_delivers_valid_code() {
        let (handle, session) =
            spawn_session_with_listener("st-123".to_owned(), Some("zh-CN".to_owned()), || {})
                .unwrap();

        let favicon = http_get(handle.port, "/favicon.ico");
        assert!(favicon.starts_with("HTTP/1.1 404 Not Found"));

        let cb = http_get(handle.port, "/callback?state=st-123&code=auth%2Fcode-99");
        assert!(cb.starts_with("HTTP/1.1 200 OK"));
        assert!(cb.contains("Google 账号已授权"));

        let res = wait_for_session(&session, Duration::from_secs(2));
        assert_eq!(
            res,
            OAuthCallbackResult::Code {
                code: "auth/code-99".to_owned()
            }
        );
    }

    #[test]
    fn rejects_state_mismatch_without_reflecting_input() {
        let (handle, session) =
            spawn_session_with_listener("expected-state".to_owned(), Some("en".to_owned()), || {})
                .unwrap();
        let cb = http_get(
            handle.port,
            "/callback?state=%3Cscript%3Eevil%3C%2Fscript%3E&code=secret",
        );
        assert!(cb.starts_with("HTTP/1.1 400 Bad Request"));
        assert!(!cb.contains("<script>"));
        let res = wait_for_session(&session, Duration::from_secs(2));
        assert_eq!(
            res,
            OAuthCallbackResult::Error {
                error: "state_mismatch".to_owned(),
                error_description: None
            }
        );
    }

    #[test]
    fn forwards_access_denied_error() {
        let (handle, session) =
            spawn_session_with_listener("st-err".to_owned(), None, || {}).unwrap();
        let cb = http_get(
            handle.port,
            "/callback?state=st-err&error=access_denied&error_description=user%20cancelled",
        );
        assert!(cb.starts_with("HTTP/1.1 200 OK"));
        let res = wait_for_session(&session, Duration::from_secs(2));
        assert_eq!(
            res,
            OAuthCallbackResult::Error {
                error: "access_denied".to_owned(),
                error_description: Some("user cancelled".to_owned()),
            }
        );
    }

    #[test]
    fn cancel_unblocks_waiter_cleanly() {
        let (_handle, session) =
            spawn_session_with_listener("st-cancel".to_owned(), None, || {}).unwrap();
        let waiter_session = Arc::clone(&session);
        let jh =
            std::thread::spawn(move || wait_for_session(&waiter_session, Duration::from_secs(5)));
        std::thread::sleep(Duration::from_millis(50));
        cancel_session(&session);
        assert_eq!(jh.join().unwrap(), OAuthCallbackResult::Cancelled);
    }

    #[test]
    fn timeout_unblocks_and_returns_timeout() {
        let (_handle, session) =
            spawn_session_with_listener("st-to".to_owned(), None, || {}).unwrap();
        let res = wait_for_session(&session, Duration::from_millis(80));
        assert_eq!(res, OAuthCallbackResult::Timeout);
    }
}
