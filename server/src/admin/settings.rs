use super::tokens::env_locked;
use super::*;

// ─── Configuration ───────────────────────────────────────────────────────────

/// One row of the config page.
///
/// A struct rather than nine positional arguments: `key`, `label`, `kind`,
/// `env_var` and `help` are all strings, and a call site that lists them in the
/// wrong order compiles and produces a page that labels every setting wrongly.
struct Row {
    key: &'static str,
    label: &'static str,
    /// `text` · `number` · `bool` · `password` — how the page draws it.
    kind: &'static str,
    value: Value,
    default: Value,
    /// The environment variable that overrides it, if any.
    env_var: &'static str,
    needs_restart: bool,
    help: &'static str,
}

impl Row {
    fn to_json(&self, config: &crate::config::Config) -> Value {
        json!({
            "key": self.key,
            "label": self.label,
            "kind": self.kind,
            "value": self.value,
            "default": self.default,
            // Read from the live config rather than passed in, so a row can
            // never claim a provenance that disagrees with what is running.
            "source": config.source_of(self.key).as_str(),
            "envVar": self.env_var,
            "needsRestart": self.needs_restart,
            "help": self.help,
        })
    }
}

pub(super) async fn read_config(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Value>, ApiError> {
    blocking(move || {
        let (config, text) = confedit::snapshot(&state.config).map_err(ApiError::bad_request)?;
        Ok(config_page(config, text))
    })
    .await?
}

fn config_page(config: config::Config, file_text: String) -> Json<Value> {
    let admin = config.admin.as_ref();

    let rows = [
        Row {
            key: "server.bind",
            label: "监听地址",
            kind: "text",
            value: json!(config.server.bind.to_string()),
            default: json!(config::DEFAULT_BIND),
            env_var: "AIW_KB_BIND",
            needs_restart: true,
            help: "默认只听回环。要让局域网里的其他机器连上，改成 0.0.0.0:8787——并且在前面套一层 TLS。",
        },
        Row {
            key: "server.data_dir",
            label: "数据目录",
            kind: "text",
            value: json!(config.server.data_dir.display().to_string()),
            default: json!(config::DEFAULT_DATA_DIR),
            env_var: "AIW_KB_DATA_DIR",
            needs_restart: true,
            help: "所有知识库落盘的根目录。整个目录打包就是一次完整备份。",
        },
        Row {
            key: "server.max_entry_mb",
            label: "单条目上限（MB）",
            kind: "number",
            value: json!(config.server.max_entry_mb),
            default: json!(config::DEFAULT_MAX_ENTRY_MB),
            env_var: "AIW_KB_MAX_ENTRY_MB",
            needs_restart: false,
            help: "一个条目（含配图）的上传上限，超出返回 413。调大它时记得同步调大反向代理的 body 上限。",
        },
        Row {
            key: "server.config_max_mb",
            label: "配置备份上限（MB）",
            kind: "number",
            value: json!(config.server.config_max_mb),
            default: json!(config::DEFAULT_CONFIG_MAX_MB),
            env_var: "AIW_KB_CONFIG_MAX_MB",
            needs_restart: false,
            help: "app 推上来的一份配置备份（供应商 / 模型 / Prompt / 偏好）的上传上限。一份通常只有几十 KB，这里给得宽只是为了不误伤。",
        },
        Row {
            key: "server.config_versions",
            label: "配置备份保留版本数",
            kind: "number",
            value: json!(config.server.config_versions),
            default: json!(config::DEFAULT_CONFIG_VERSIONS),
            env_var: "AIW_KB_CONFIG_VERSIONS",
            needs_restart: false,
            help: "每个备份档保留几个历史版本。旧版本在新版本落盘之后才裁掉，所以调小它不会立刻删东西——下一次上传才生效。",
        },
        Row {
            key: "server.allow_anonymous",
            label: "关闭同步 API 鉴权",
            kind: "bool",
            value: json!(config.server.allow_anonymous),
            default: json!(false),
            env_var: "AIW_KB_ALLOW_ANONYMOUS",
            needs_restart: false,
            help: "打开后任何能访问到这台机器的人都能读写全部知识库，管理后台也不再需要登录。仅用于本机试跑。",
        },
        Row {
            key: "server.log",
            label: "日志级别",
            kind: "text",
            value: json!(config.server.log),
            default: json!(config::DEFAULT_LOG),
            env_var: "RUST_LOG",
            needs_restart: true,
            help: "想看每个请求：aiw_kb_server=debug,tower_http=debug",
        },
        Row {
            key: "admin.username",
            label: "后台用户名",
            kind: "text",
            value: json!(admin.map(|a| a.username.clone()).unwrap_or_default()),
            default: json!("admin"),
            env_var: "AIW_KB_ADMIN_USER",
            needs_restart: false,
            help: "管理后台的登录账号。与 app 里填的同步 token 不是一回事。",
        },
        Row {
            key: "admin.password",
            label: "后台密码",
            kind: "password",
            value: json!(admin.map(|a| a.password.clone()).unwrap_or_default()),
            default: json!(""),
            env_var: "AIW_KB_ADMIN_PASSWORD",
            needs_restart: false,
            help: "明文存在配置文件里，保护它的是文件权限。改掉它会把其他浏览器上的登录状态全部踢掉。",
        },
        Row {
            key: "admin.session_hours",
            label: "会话有效期（小时）",
            kind: "number",
            value: json!(admin.map(|a| a.session_hours).unwrap_or(config::DEFAULT_SESSION_HOURS)),
            default: json!(config::DEFAULT_SESSION_HOURS),
            env_var: "AIW_KB_ADMIN_SESSION_HOURS",
            needs_restart: false,
            help: "登录后多久需要重新登录。",
        },
    ];

    Json(json!({
        "file": {
            "path": config.file_path.display().to_string(),
            "origin": config.file_origin.as_str(),
            "exists": config.file_exists,
            "writable": config_writable(&config.file_path),
            "error": config.file_error,
            "text": file_text,
        },
        "rows": rows.iter().map(|row| row.to_json(&config)).collect::<Vec<_>>(),
        "restartHint": "改完需要重启的项，保存后点「重启服务」——只有在 systemd / Docker 等会自动拉起进程的方式下才有用。",
    }))
}

#[derive(Deserialize)]
pub(super) struct WriteConfigBody {
    /// Dotted key → new value. Only keys the page offered are accepted.
    updates: serde_json::Map<String, Value>,
}

pub(super) async fn write_config(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<WriteConfigBody>,
) -> Result<Json<Value>, ApiError> {
    let sources = state.config().sources.clone();

    let mut settings: Vec<Setting> = Vec::new();
    let mut password_changed = false;
    let mut needs_restart: Vec<&'static str> = Vec::new();

    for (key, value) in body.updates.iter() {
        // Refusing an environment-overridden key rather than writing it: the
        // write would succeed, the file would show the new value, and the server
        // would keep running on the old one. Silently doing nothing is the one
        // outcome a config page must never produce.
        if sources.get(key.as_str()) == Some(&Source::Env) {
            return Err(env_locked(key));
        }
        match key.as_str() {
            "server.bind" => {
                let raw = as_str(value)?;
                raw.parse::<std::net::SocketAddr>().map_err(|e| {
                    ApiError::bad_request(format!(
                        "{raw:?} 不是合法的监听地址（要写成 127.0.0.1:8787 这样）：{e}"
                    ))
                })?;
                needs_restart.push("监听地址");
                settings.push(Setting::Str("server.bind", raw));
            }
            "server.data_dir" => {
                let raw = as_str(value)?;
                if raw.trim().is_empty() {
                    return Err(ApiError::bad_request("数据目录不能是空的"));
                }
                needs_restart.push("数据目录");
                settings.push(Setting::Str("server.data_dir", raw));
            }
            "server.max_entry_mb" => {
                let n = as_int(value)?;
                if !(1..=1024).contains(&n) {
                    return Err(ApiError::bad_request("单条目上限要在 1 到 1024 之间"));
                }
                settings.push(Setting::Int("server.max_entry_mb", n));
            }
            "server.config_max_mb" => {
                let n = as_int(value)?;
                if !(1..=64).contains(&n) {
                    return Err(ApiError::bad_request("配置备份上限要在 1 到 64 之间"));
                }
                settings.push(Setting::Int("server.config_max_mb", n));
            }
            "server.config_versions" => {
                let n = as_int(value)?;
                if !(1..=100).contains(&n) {
                    return Err(ApiError::bad_request("保留版本数要在 1 到 100 之间"));
                }
                settings.push(Setting::Int("server.config_versions", n));
            }
            "server.allow_anonymous" => {
                settings.push(Setting::Bool("server.allow_anonymous", as_bool(value)?));
            }
            "server.log" => {
                needs_restart.push("日志级别");
                settings.push(Setting::Str("server.log", as_str(value)?));
            }
            "admin.username" => {
                let raw = as_str(value)?;
                if raw.trim().is_empty() {
                    return Err(ApiError::bad_request("用户名不能是空的"));
                }
                password_changed = true;
                settings.push(Setting::Str("admin.username", raw));
            }
            "admin.password" => {
                let raw = as_str(value)?;
                if raw.len() < 6 {
                    return Err(ApiError::bad_request("密码至少 6 个字符"));
                }
                password_changed = true;
                settings.push(Setting::Str("admin.password", raw));
            }
            "admin.session_hours" => {
                let n = as_int(value)?;
                if !(1..=8760).contains(&n) {
                    return Err(ApiError::bad_request("会话有效期要在 1 到 8760 小时之间"));
                }
                settings.push(Setting::Int("admin.session_hours", n));
            }
            other => return Err(ApiError::bad_request(format!("不认识的配置项 {other:?}"))),
        }
    }

    if settings.is_empty() {
        return Ok(Json(json!({ "changed": 0, "needsRestart": [] })));
    }
    let changed = settings.len();
    let editor = state.clone();
    blocking(move || {
        confedit::apply(&editor.config, &settings)?;
        if password_changed {
            editor.sessions.revoke_others(&user.session_id);
        }
        Ok::<_, String>(())
    })
    .await?
    .map_err(ApiError::bad_request)?;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "config".into(),
        kb: None,
        path: None,
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 200,
        detail: Some(format!("改了 {changed} 项")),
    };
    state.audit.record(event).await;

    Ok(Json(json!({
        "changed": changed,
        "needsRestart": needs_restart,
        "reloadError": null,
    })))
}

fn as_str(value: &Value) -> Result<String, ApiError> {
    value
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad_request("这一项要填文字"))
}

fn as_int(value: &Value) -> Result<i64, ApiError> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse().ok()))
        .ok_or_else(|| ApiError::bad_request("这一项要填数字"))
}

fn as_bool(value: &Value) -> Result<bool, ApiError> {
    value
        .as_bool()
        .ok_or_else(|| ApiError::bad_request("这一项只能是开或关"))
}

/// Exit, and let whatever started this process start it again.
///
/// The process does **not** re-exec itself: under systemd that would leave a
/// child outside the unit's cgroup, and under Docker it would keep a container
/// alive whose PID 1 is not the server. Exiting cleanly is the only restart that
/// behaves the same everywhere — which is also why the console says out loud
/// that this needs a supervisor.
pub(super) async fn restart(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
) -> Json<Value> {
    tracing::warn!(
        "restart requested from the admin console by {}",
        user.username
    );
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "restart".into(),
        kb: None,
        path: None,
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 200,
        detail: None,
    };
    state.audit.record(event).await;
    state.restart.send_replace(true);
    Json(json!({ "ok": true }))
}
