use super::*;

// ─── Tokens ──────────────────────────────────────────────────────────────────

fn token_json(token: &TokenEntry, last_used: Option<&AuditEvent>) -> Value {
    json!({
        "id": token.id,
        "name": token.name,
        "prefix": token.prefix(),
        "createdAtMs": token.created_at_ms,
        "fromEnv": token.from_env,
        "lastUsedAtMs": last_used.map(|e| e.at_ms),
        "lastUsedDevice": last_used.and_then(|e| e.device.clone()),
    })
}

pub(super) async fn list_tokens(State(state): State<Arc<AppState>>) -> Json<Value> {
    let events = state.audit.snapshot();
    let config = state.config();
    let rows: Vec<Value> = config
        .tokens
        .iter()
        .map(|token| {
            let prefix = token.prefix();
            let last = events
                .iter()
                .rev()
                .find(|e| e.token.as_deref() == Some(prefix.as_str()));
            token_json(token, last)
        })
        .collect();
    Json(json!({
        "tokens": rows,
        // The page needs this to explain why the list is read-only, and it is
        // not derivable from the rows: an env-configured list has no file to
        // write back to at all.
        "fromEnv": config.source_of("tokens") == Source::Env,
        "configPath": config.file_path.display().to_string(),
    }))
}

#[derive(Deserialize)]
pub(super) struct CreateTokenBody {
    name: String,
}

pub(super) async fn create_token(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CreateTokenBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if state.config().source_of("tokens") == Source::Env {
        return Err(env_locked("tokens"));
    }
    let name = body.name.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("给它起个名字，好认出是哪台机器"));
    }
    let name = name.to_owned();
    let (name, value) = blocking(move || {
        let value = config::generate_token();
        confedit::add_token(&state.config, &name, &value, now_ms())?;
        Ok::<_, String>((name, value))
    })
    .await?
    .map_err(ApiError::bad_request)?;
    Ok((
        StatusCode::CREATED,
        // The only response that carries the whole value. The list never does —
        // not because the server cannot (it is clear text in the file), but
        // because a page that prints every credential in full is a page nobody
        // can safely screenshot.
        Json(json!({ "name": name, "value": value })),
    ))
}

pub(super) async fn reveal_token(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let config = state.config();
    let token = config
        .tokens
        .iter()
        .find(|t| t.id == id)
        .ok_or_else(|| ApiError::not_found("没有这个 token"))?;
    Ok(Json(json!({ "value": token.value })))
}

pub(super) async fn revoke_token(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    if state.config().source_of("tokens") == Source::Env {
        return Err(env_locked("tokens"));
    }
    if !blocking(move || confedit::remove_token(&state.config, &id))
        .await?
        .map_err(ApiError::bad_request)?
    {
        return Err(ApiError::not_found("没有这个 token"));
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct RenameTokenBody {
    name: String,
}

pub(super) async fn rename_token(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<RenameTokenBody>,
) -> Result<StatusCode, ApiError> {
    if state.config().source_of("tokens") == Source::Env {
        return Err(env_locked("tokens"));
    }
    if !blocking(move || confedit::rename_token(&state.config, &id, body.name.trim()))
        .await?
        .map_err(ApiError::bad_request)?
    {
        return Err(ApiError::not_found("没有这个 token"));
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(super) fn env_locked(what: &str) -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "env_override",
        format!(
            "{what} 当前由环境变量提供，配置文件里的值没有生效——在这里改了也不会有用。\
             去掉那个环境变量并重启，才能在后台管理它。"
        ),
    )
}
