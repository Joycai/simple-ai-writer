use super::*;

// ─── Session ─────────────────────────────────────────────────────────────────

pub(super) fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';')
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(key, _)| *key == name)
        .map(|(_, value)| value.to_string())
}

pub(super) fn forwarded_proto(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(',').next().unwrap_or(v).trim().to_ascii_lowercase())
}

fn client_ip(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_string())
        .unwrap_or_else(|| "本机".into())
}

fn unauthorized() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", "请先登录管理后台")
}

pub(super) async fn require_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let anonymous = state.config().server.allow_anonymous;
    if anonymous {
        request.extensions_mut().insert(CurrentUser {
            username: "匿名".into(),
            session_id: String::new(),
        });
        return Ok(next.run(request).await);
    }

    let id = cookie_value(request.headers(), COOKIE_NAME).ok_or_else(unauthorized)?;
    let session = state.sessions.touch(&id).ok_or_else(unauthorized)?;
    request.extensions_mut().insert(CurrentUser {
        username: session.username,
        session_id: id,
    });
    Ok(next.run(request).await)
}

#[derive(Deserialize)]
pub(super) struct LoginBody {
    username: String,
    password: String,
}

pub(super) async fn login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Result<Response, ApiError> {
    let (admin, session_hours) = {
        let config = state.config();
        match &config.admin {
            Some(admin) => (
                (admin.username.clone(), admin.password.clone()),
                admin.session_hours,
            ),
            None => {
                return Err(ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "admin_disabled",
                    format!(
                        "配置文件里没有 [admin] 段，管理后台是关着的。在 {} 里加上 \
                         username 和 password，然后重启服务。",
                        config.file_path.display()
                    ),
                ))
            }
        }
    };

    let agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let outcome = state.sessions.login(LoginAttempt {
        presented_user: &body.username,
        presented_password: &body.password,
        expected_user: &admin.0,
        expected_password: &admin.1,
        session_hours,
        agent,
        ip: &client_ip(&headers),
    });

    match outcome {
        LoginOutcome::Ok(id) => {
            let secure = forwarded_proto(&headers).as_deref() == Some("https");
            let cookie = format!(
                "{COOKIE_NAME}={id}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age={}{}",
                session_hours * 3600,
                if secure { "; Secure" } else { "" }
            );
            let event = AuditEvent {
                at_ms: now_ms(),
                action: "admin-login".into(),
                kb: None,
                path: None,
                device: Some(client_ip(&headers)),
                token: None,
                status: 200,
                detail: None,
            };
            state.audit.record(event).await;
            Ok((
                [(header::SET_COOKIE, cookie)],
                Json(json!({ "username": admin.0 })),
            )
                .into_response())
        }
        LoginOutcome::Wrong => {
            let event = AuditEvent {
                at_ms: now_ms(),
                action: "admin-login".into(),
                kb: None,
                path: None,
                device: Some(client_ip(&headers)),
                token: None,
                status: 401,
                detail: Some("用户名或密码不正确".into()),
            };
            state.audit.record(event).await;
            Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "bad_credentials",
                "用户名或密码不正确",
            ))
        }
        LoginOutcome::Locked(remaining_ms) => Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "locked_out",
            format!("失败次数过多，请在 {} 后重试", human_duration(remaining_ms)),
        )),
    }
}

pub(super) async fn logout(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
) -> Response {
    if !user.session_id.is_empty() {
        state.sessions.revoke(&user.session_id);
    }
    (
        [(
            header::SET_COOKIE,
            format!("{COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0"),
        )],
        Json(json!({ "ok": true })),
    )
        .into_response()
}

/// Who am I — the SPA's first call, and the one that decides login vs console.
pub(super) async fn whoami(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let config = state.config();
    let anonymous = config.server.allow_anonymous;
    let configured = config.admin.is_some();
    drop(config);

    if anonymous {
        return Json(json!({
            "authenticated": true,
            "anonymous": true,
            "username": "匿名",
            "adminConfigured": configured,
        }));
    }
    let session = cookie_value(&headers, COOKIE_NAME).and_then(|id| state.sessions.touch(&id));
    Json(json!({
        "authenticated": session.is_some(),
        "anonymous": false,
        "adminConfigured": configured,
        "username": session.as_ref().map(|s| s.username.clone()),
        "expiresAtMs": session.as_ref().map(|s| s.expires_at_ms),
        "lockedForMs": state.sessions.locked_for(),
    }))
}
