//! The admin console: `/admin` (a page) and `/admin/api/*` (what it calls).
//!
//! ## Why this is a second surface and not a corner of `/v1`
//!
//! The sync API is spoken by the app, authenticated with a random bearer token,
//! and every machine running the app holds one. The console is spoken by a
//! person, authenticated with a password, and it can delete a knowledge base.
//! Collapsing the two would mean every laptop with the app installed carries a
//! credential that can wipe the server — so a sync token cannot log in here, a
//! session cookie is refused by `/v1`, and neither check knows about the other.
//!
//! The one exception is `allow_anonymous`, which turns off authentication for
//! *both*. It is the "I am running this on my own machine to see what it does"
//! switch, and a console that still demanded a password in that mode would just
//! be a locked door on a house with no walls.
//!
//! Native ES modules are embedded at compile time, so cargo build still produces
//! a self-contained admin console without npm, a bundler or a static file root.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::audit::{AuditEvent, AuditFilter, EntryLog};
use crate::confedit::{self, Setting};
use crate::config::{self, Source, TokenEntry};
use crate::error::ApiError;
use crate::maint;
use crate::now_ms;
use crate::routes::{blocking, AppState};
use crate::session::{LoginAttempt, LoginOutcome, COOKIE_NAME};
use crate::store::KbSummary;

mod auth;
mod knowledge;
mod settings;
mod slots;
mod tokens;

use auth::{forwarded_proto, login, logout, require_session, whoami};
use knowledge::{
    create_kb, delete_entries, delete_entry, delete_kb, download_entry, full_backup, kb_backup,
    kb_detail, list_kbs, rename_kb,
};
use settings::{read_config, restart, write_config};
use slots::{delete_slot, delete_slot_version, list_slots, rename_slot};
use tokens::{create_token, list_tokens, rename_token, reveal_token, revoke_token};

const INDEX_HTML: &str = include_str!("../admin/index.html");
const APP_CSS: &str = include_str!("../admin/app.css");
// Only these names are public. Never serve arbitrary paths below /admin.
macro_rules! module {
    ($name:literal) => {
        (
            concat!("/admin/", $name),
            include_str!(concat!("../admin/", $name)),
        )
    };
}
const MODULES: &[(&str, &str)] = &[
    module!("activity.js"),
    module!("api.js"),
    module!("app.js"),
    module!("configs.js"),
    module!("dialogs.js"),
    module!("entries.js"),
    module!("knowledge.js"),
    module!("login.js"),
    module!("maintenance.js"),
    module!("navigation.js"),
    module!("overview.js"),
    module!("settings.js"),
    module!("tokens.js"),
    module!("view.js"),
];

/// The logged-in operator, attached by `require_session`.
#[derive(Clone)]
pub struct CurrentUser {
    pub username: String,
    /// Empty in anonymous mode, where there is no session to speak of.
    pub session_id: String,
}

pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/admin/api/overview", get(overview))
        .route("/admin/api/kbs", get(list_kbs).post(create_kb))
        .route(
            "/admin/api/kbs/{kb}",
            get(kb_detail).patch(rename_kb).delete(delete_kb),
        )
        .route("/admin/api/kbs/{kb}/backup.tar.gz", get(kb_backup))
        .route("/admin/api/kbs/{kb}/entries/delete", post(delete_entries))
        .route(
            "/admin/api/kbs/{kb}/entries/{category}/{id}",
            get(download_entry).delete(delete_entry),
        )
        .route("/admin/api/configs", get(list_slots))
        .route(
            "/admin/api/configs/{slot}",
            patch(rename_slot).delete(delete_slot),
        )
        .route(
            "/admin/api/configs/{slot}/versions/{at}",
            delete(delete_slot_version),
        )
        .route("/admin/api/tokens", get(list_tokens).post(create_token))
        .route(
            "/admin/api/tokens/{id}",
            delete(revoke_token).patch(rename_token),
        )
        .route("/admin/api/tokens/{id}/reveal", get(reveal_token))
        .route("/admin/api/activity", get(activity))
        .route("/admin/api/maintenance", get(maintenance))
        .route("/admin/api/maintenance/clear-tmp", post(clear_tmp))
        .route("/admin/api/maintenance/dedupe", post(dedupe))
        .route("/admin/api/backup.tar.gz", get(full_backup))
        .route("/admin/api/checks", get(checks))
        .route("/admin/api/config", get(read_config).put(write_config))
        .route("/admin/api/restart", post(restart))
        .route("/admin/api/logout", post(logout))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            require_session,
        ));

    let mut router = Router::new()
        // Outside the session layer, obviously: this is where you go to get one.
        .route("/admin/api/login", post(login))
        .route("/admin/api/session", get(whoami))
        .merge(api)
        .with_state(state)
        // The page itself is public. It is a login form until the API answers,
        // and gating it would only mean serving a 401 to a browser that has no
        // way to render one.
        .route("/admin", get(|| async { redirect("/admin/") }))
        .route(
            "/admin/",
            get(|| async { asset(INDEX_HTML, "text/html; charset=utf-8") }),
        )
        .route(
            "/admin/app.css",
            get(|| async { asset(APP_CSS, "text/css; charset=utf-8") }),
        );
    for &(url, source) in MODULES {
        router = router.route(
            url,
            get(move || async move { asset(source, "text/javascript; charset=utf-8") }),
        );
    }
    router
}

fn redirect(to: &'static str) -> Response {
    (
        StatusCode::TEMPORARY_REDIRECT,
        [(header::LOCATION, HeaderValue::from_static(to))],
    )
        .into_response()
}

fn asset(body: &'static str, content_type: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            // The assets are compiled in, so their identity is the binary's.
            // No-cache rather than a long max-age: an operator who upgrades the
            // server and gets yesterday's console has a bug report nobody can
            // reproduce.
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache, must-revalidate"),
            ),
        ],
        body,
    )
        .into_response()
}

// ─── Overview ────────────────────────────────────────────────────────────────

async fn overview(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    blocking(move || collect_overview(&state)).await
}

// Keep every filesystem probe on the blocking pool. Copy only public status
// fields and release the config read lock before querying the filesystem.
fn collect_overview(state: &AppState) -> Json<Value> {
    let summaries = state.store.list_kbs().unwrap_or_default();
    let strays = state.store.stray_staging();
    let duplicates = state.store.duplicate_payloads().len();
    let bytes: u64 = summaries
        .iter()
        .map(|s| state.store.kb_bytes(&s.meta.id))
        .sum();
    let (anonymous, bind, data_dir, config_path, file_error) = {
        let config = state.config();
        (
            config.server.allow_anonymous,
            config.server.bind,
            config.server.data_dir.clone(),
            config.file_path.clone(),
            config.file_error.clone(),
        )
    };
    let space = std::fs::canonicalize(&data_dir).ok().and_then(|path| {
        Some((
            fs2::available_space(&path).ok()?,
            fs2::total_space(&path).ok()?,
        ))
    });
    let notices = OverviewHealth {
        anonymous,
        config_path: &config_path,
        file_error: file_error.as_deref(),
        writable: config_writable(&config_path),
        stray_count: strays.len(),
        stray_bytes: strays.iter().map(|s| s.size).sum(),
        duplicates,
        space,
    }
    .notices();

    let day_ago = now_ms().saturating_sub(24 * 3_600_000);
    let response = json!({
        "server": {
            "version": env!("CARGO_PKG_VERSION"),
            "startedAtMs": state.started_at_ms,
            "uptimeMs": now_ms().saturating_sub(state.started_at_ms),
            "bind": bind.to_string(),
            "dataDir": data_dir.display().to_string(),
            "configPath": config_path.display().to_string(),
            "anonymous": anonymous,
        },
        "stats": {
            "kbs": summaries.len(),
            "entries": summaries.iter().map(|s| s.entry_count).sum::<usize>(),
            "bytes": bytes,
            "writes24h": state.audit.write_count_since(day_ago),
        },
        "notices": notices,
        "recent": state.audit.query(&AuditFilter { limit: 8, ..Default::default() }),
    });
    Json(response)
}

struct OverviewHealth<'a> {
    anonymous: bool,
    config_path: &'a std::path::Path,
    file_error: Option<&'a str>,
    writable: bool,
    stray_count: usize,
    stray_bytes: u64,
    duplicates: usize,
    // Both fields must be available to judge the free-space threshold.
    space: Option<(u64, u64)>,
}

impl OverviewHealth<'_> {
    fn notices(self) -> Vec<Value> {
        let Self {
            anonymous,
            config_path,
            file_error,
            writable,
            stray_count,
            stray_bytes,
            duplicates,
            space,
        } = self;
        let mut notices: Vec<Value> = Vec::new();
        if anonymous {
            notices.push(json!({
                "id": "anonymous",
                "level": "error",
                "title": "匿名模式开着",
                "body": "任何人都能读写全部知识库。若在公网，等于全盘公开。",
                "action": "config",
                "actionLabel": "查看关闭方法",
            }));
        }
        if let Some(error) = file_error {
            notices.push(json!({
                "id": "config-broken",
                "level": "error",
                "title": "配置文件解析失败，正在用默认值运行",
                "body": format!("{}：{error}", config_path.display()),
                "action": "config",
                "actionLabel": "去配置页",
            }));
        }
        if !writable {
            notices.push(json!({
                "id": "config-readonly",
                "level": "warn",
                "title": "配置文件不可写",
                "body": format!(
                    "{} 写不了，后台里的改动保存不下去。手工编辑它，或者改掉它的权限。",
                    config_path.display()
                ),
                "action": "config",
                "actionLabel": "去配置页",
            }));
        }
        if stray_count > 0 {
            notices.push(json!({
            "id": "tmp",
            "level": "warn",
            "title": format!("tmp/ 有 {} 个残留文件（{}）", stray_count, human_bytes(stray_bytes)),
            "body": "中断上传留下的暂存，不含任何已提交数据，可随时清空。",
            "action": "maintenance",
            "actionLabel": "去维护页清理",
        }));
        }
        if duplicates > 0 {
            notices.push(json!({
                "id": "duplicates",
                "level": "warn",
                "title": format!("{} 个条目存在两个 zip", duplicates),
                "body": "服务端按 mtime 取新的，下次写入会自清。手动清理只是提前回收空间。",
                "action": "maintenance",
                "actionLabel": "去维护页处理",
            }));
        }
        if let Some((available, total)) =
            space.filter(|&(free, total)| u128::from(free) * 10 < u128::from(total))
        {
            notices.push(json!({
                "id": "disk",
                "level": "warn",
                "title": format!(
                    "磁盘剩余 {}%（{}）",
                    u128::from(available) * 100 / u128::from(total),
                    human_bytes(available)
                ),
                "body": "数据目录所在分区快满了。写入失败会返回 storage_error。",
                "action": "maintenance",
                "actionLabel": "查看按库占用",
            }));
        }
        notices
    }
}

fn config_writable(path: &std::path::Path) -> bool {
    std::fs::OpenOptions::new().append(true).open(path).is_ok()
}

// ─── Activity ────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ActivityQuery {
    kb: Option<String>,
    device: Option<String>,
    action: Option<String>,
    hours: Option<u64>,
    failures: Option<bool>,
    limit: Option<usize>,
}

async fn activity(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ActivityQuery>,
) -> Json<Value> {
    let hours = query.hours.unwrap_or(24).clamp(1, 24 * 90);
    let since = now_ms().saturating_sub(hours * 3_600_000);
    let filter = AuditFilter {
        kb: query.kb.filter(|v| !v.is_empty()),
        device: query.device.filter(|v| !v.is_empty()),
        action: query.action.filter(|v| !v.is_empty()),
        since_ms: since,
        only_failures: query.failures.unwrap_or(false),
        limit: query.limit.unwrap_or(200).clamp(1, 1000),
    };
    let events = state.audit.query(&filter);

    // 24 buckets over the window, whatever the window is: the chart is "when did
    // things happen", and it reads the same whether the span is a day or a month.
    let buckets = 24usize;
    let bucket_ms = (hours * 3_600_000) / buckets as u64;
    Json(json!({
        "events": events,
        "devices": state.audit.devices(),
        "writer": state.audit.writer_status(),
        "histogram": state.audit.histogram(since, bucket_ms.max(1), buckets),
        "sinceMs": since,
        "bucketMs": bucket_ms,
    }))
}

// ─── Maintenance ─────────────────────────────────────────────────────────────

async fn maintenance(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let (summaries, strays, duplicates) = blocking(move || {
        (
            handle.store.list_kbs().unwrap_or_default(),
            handle.store.stray_staging(),
            handle.store.duplicate_payloads(),
        )
    })
    .await?;

    let handle = Arc::clone(&state);
    let ids: Vec<(String, String)> = summaries
        .iter()
        .map(|s| (s.meta.id.clone(), s.meta.name.clone()))
        .collect();
    let (by_kb, config_bytes) = blocking(move || {
        let by_kb = ids
            .into_iter()
            .map(|(id, name)| {
                let bytes = handle.store.kb_bytes(&id);
                maint::KbUsage { id, name, bytes }
            })
            .collect::<Vec<_>>();
        (by_kb, handle.store.config_bytes())
    })
    .await?;

    let data_dir = state.config().server.data_dir.clone();
    let mut usage = blocking(move || maint::disk_usage(&data_dir, by_kb, config_bytes)).await?;
    usage.by_kb.sort_by_key(|kb| std::cmp::Reverse(kb.bytes));

    Ok(Json(json!({
        "disk": usage,
        "strays": strays,
        "duplicates": duplicates,
    })))
}

async fn clear_tmp(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let (files, bytes) = blocking(move || handle.store.clear_staging()).await?;
    Ok(Json(json!({ "files": files, "bytes": bytes })))
}

async fn dedupe(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let (files, bytes) = blocking(move || handle.store.remove_duplicate_payloads()).await?;
    Ok(Json(json!({ "files": files, "bytes": bytes })))
}

async fn checks(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let bind = state.config().server.bind;
    let probe = maint::probe_unauthenticated(bind).await;
    let config = state.config();
    Json(json!({
        "checks": maint::run_checks(&config, forwarded_proto(&headers).as_deref(), probe),
    }))
}

// ─── Plumbing ────────────────────────────────────────────────────────────────

fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn human_duration(ms: u64) -> String {
    let seconds = ms / 1000;
    if seconds < 60 {
        format!("{seconds} 秒")
    } else {
        format!("{} 分 {} 秒", seconds / 60, seconds % 60)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::{auth::cookie_value, knowledge::attachment};

    #[tokio::test]
    async fn restart_drains_audit_before_reusing_the_data_directory() {
        let temp = tempfile::tempdir().unwrap();
        let config = || {
            let mut cfg = config::Config::edited(
                temp.path().join("fixture.toml"),
                config::PathOrigin::Cli,
                "[server]\nbind='127.0.0.1:0'\nallow_anonymous=true\n",
            )
            .unwrap();
            cfg.server.data_dir = temp.path().to_owned();
            cfg
        };
        let bound = crate::bind(config()).await.unwrap();
        let state = Arc::clone(bound.state());
        let result = restart(
            State(state.clone()),
            Extension(CurrentUser {
                username: "fixture".to_owned(),
                session_id: String::new(),
            }),
        )
        .await;
        assert_eq!(result.0["ok"], true);
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            bound.run(std::future::pending()),
        )
        .await
        .unwrap()
        .unwrap();
        let next = crate::bind(config()).await.unwrap();
        assert_eq!(next.state().audit.snapshot()[0].action, "restart");
        next.run(async {}).await.unwrap();
    }

    #[test]
    fn cookies_are_parsed_out_of_a_crowded_header() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("theme=dark; aiw_kb_admin=abc123; other=1"),
        );
        assert_eq!(
            cookie_value(&headers, COOKIE_NAME),
            Some("abc123".to_string())
        );
        assert_eq!(cookie_value(&headers, "nope"), None);
    }

    #[test]
    fn a_chinese_filename_survives_the_content_disposition() {
        let value = attachment("爱丽丝.zip");
        let text = value.to_str().unwrap();
        assert!(text.starts_with("attachment; filename*=UTF-8''"));
        assert!(text.contains("%E7%88%B1"), "{text}");
        assert!(text.ends_with(".zip"));
    }

    #[test]
    fn forwarded_proto_takes_the_first_hop() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https, http"));
        assert_eq!(forwarded_proto(&headers).as_deref(), Some("https"));
    }

    #[test]
    fn byte_sizes_read_like_a_file_manager() {
        assert_eq!(human_bytes(512), "512 B");
        assert_eq!(human_bytes(15_234), "14.9 KB");
        assert_eq!(human_bytes(64_200_000_000), "59.8 GB");
    }
}

#[cfg(test)]
mod console_tests {
    //! Exercise the embedded console through the same listener as the shipped binary.
    use super::{config, MODULES};
    use std::net::SocketAddr;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn request(addr: SocketAddr, path: &str, body: &str, cookie: &str) -> String {
        let mut conn = tokio::net::TcpStream::connect(addr).await.unwrap();
        let method = if body.is_empty() { "GET" } else { "POST" };
        let msg=format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCookie: {cookie}\r\n\r\n{body}",body.len());
        conn.write_all(msg.as_bytes()).await.unwrap();
        let mut reply = String::new();
        conn.read_to_string(&mut reply).await.unwrap();
        reply
    }

    #[test]
    fn overview_notices_preserve_order_and_ignore_unknown_disk_space() {
        let notices = |space| {
            super::OverviewHealth {
                anonymous: true,
                config_path: std::path::Path::new("fixture"),
                file_error: Some("fixture"),
                writable: false,
                stray_count: 1,
                stray_bytes: 10,
                duplicates: 2,
                space,
            }
            .notices()
            .into_iter()
            .map(|n| n["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
        };
        let expected = [
            "anonymous",
            "config-broken",
            "config-readonly",
            "tmp",
            "duplicates",
        ];
        assert_eq!(notices(None), expected);
        assert_eq!(notices(Some((0, 0))), expected);
        assert_eq!(notices(Some((10, 100))), expected);
        assert_eq!(notices(Some((u64::MAX, u64::MAX))), expected);
        assert_eq!(notices(Some((9, 100))).last().unwrap(), "disk");
    }

    #[tokio::test]
    async fn modules_are_public_but_private_routes_require_session() {
        let tmp = tempfile::tempdir().unwrap();
        let mut cfg = config::Config::edited(
            tmp.path().join("test.toml"),
            config::PathOrigin::Cli,
            r#"
[server]
bind="127.0.0.1:0"
[admin]
username="tester"
password="a synthetic password"
[[tokens]]
name="test"
value="synthetic-test-token-for-the-sync-api"
"#,
        )
        .unwrap();
        cfg.server.data_dir = tmp.path().to_owned();
        let bound = crate::bind(cfg).await.unwrap();
        let addr = bound.listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let serve = tokio::spawn(bound.run(async {
            let _ = rx.await;
        }));
        let page = request(addr, "/admin/", "", "").await;
        assert!(page.contains(r#"<script type="module" src="/admin/app.js">"#));
        assert!(request(addr, "/admin", "", "")
            .await
            .starts_with("HTTP/1.1 307"));
        let missing = request(addr, "/admin/missing.js", "", "").await;
        assert!(
            missing.starts_with("HTTP/1.1 401") || missing.starts_with("HTTP/1.1 404"),
            "{missing}"
        );
        assert!(!missing.contains("text/javascript"));
        for &(url, source) in MODULES {
            let js = request(addr, url, "", "").await;
            assert!(js.starts_with("HTTP/1.1 200"), "{url}");
            assert!(js.contains("text/javascript; charset=utf-8"));
            assert!(js.contains("no-cache, must-revalidate"));
            assert!(js.ends_with(source));
            for line in source.lines().filter(|line| line.starts_with("import ")) {
                let module = line.split('"').nth(1).unwrap().strip_prefix("./").unwrap();
                assert!(
                    MODULES
                        .iter()
                        .any(|(path, _)| path.strip_prefix("/admin/") == Some(module)),
                    "unregistered module in {url}: {module}"
                );
            }
        }
        let private = "/admin/api/kbs";
        let denied = request(addr, private, "", "").await;
        assert!(denied.starts_with("HTTP/1.1 401"));
        let overview = "/admin/api/overview";
        assert!(request(addr, overview, "", "")
            .await
            .starts_with("HTTP/1.1 401"));
        let login = request(
            addr,
            "/admin/api/login",
            r#"{"username":"tester","password":"a synthetic password"}"#,
            "",
        )
        .await;
        let cookie = login
            .lines()
            .find_map(|line| line.strip_prefix("set-cookie: "))
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        assert!(request(addr, private, "", cookie)
            .await
            .starts_with("HTTP/1.1 200"));
        let status = request(addr, overview, "", cookie).await;
        assert!(status.starts_with("HTTP/1.1 200"));
        let (_, body) = status.split_once("\r\n\r\n").unwrap();
        let json: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(json["stats"]["kbs"], 0);
        assert_eq!(json["stats"]["bytes"], 0);
        assert_eq!(json["server"]["anonymous"], false);
        assert!(json["notices"].is_array() && json["recent"].is_array());
        assert!(!body.contains("a synthetic password") && !body.contains("synthetic-test-token"));
        tx.send(()).unwrap();
        serve.await.unwrap().unwrap();
    }
}
