use super::*;

// ─── 配置备份 ────────────────────────────────────────────────────────────────
//
// Read and delete only. There is deliberately **no download** here: a config
// backup is the author's credential material — encrypted whenever it carries API
// keys, with a password this server never sees — and an operator has no task
// that requires holding it. The whole-data-directory backup already covers
// `configs/`, so nothing is unrecoverable; what is absent is a second, casual
// way out of the box for the one blob on this server that is not the author's
// prose.
//
// The `meta` string on each version is the client's own envelope header. It is
// handed to the page verbatim and decoded there, not here — the server not
// parsing it is the invariant that lets the envelope format keep moving without
// a redeploy (`docs/feature/knowledge-base/config-backup-plan.md` §2 ①).

pub(super) async fn list_slots(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let rows = blocking(move || {
        handle
            .store
            .list_slots()
            .unwrap_or_default()
            .into_iter()
            .map(|slot| {
                let versions = handle
                    .store
                    .list_config_versions(&slot.meta.id)
                    .unwrap_or_default();
                json!({
                    "id": slot.meta.id,
                    "name": slot.meta.name,
                    "createdAtMs": slot.meta.created_at_ms,
                    "bytes": versions.iter().map(|v| v.size).sum::<u64>(),
                    "versions": versions,
                })
            })
            .collect::<Vec<_>>()
    })
    .await?;
    Ok(Json(json!({ "slots": rows })))
}

#[derive(Deserialize)]
pub(super) struct RenameSlotBody {
    name: String,
}

pub(super) async fn rename_slot(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(slot): Path<String>,
    Json(body): Json<RenameSlotBody>,
) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let id = slot.clone();
    let summary = blocking(move || handle.store.rename_slot(&id, &body.name)).await??;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "config-rename".into(),
        kb: None,
        path: Some(format!("configs/{slot}")),
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 200,
        detail: Some(format!("改名为 {}", summary.meta.name)),
    };
    state.audit.record(event).await;
    Ok(Json(
        json!({ "id": summary.meta.id, "name": summary.meta.name }),
    ))
}

pub(super) async fn delete_slot(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(slot): Path<String>,
) -> Result<StatusCode, ApiError> {
    let handle = Arc::clone(&state);
    let id = slot.clone();
    blocking(move || handle.store.delete_slot(&id)).await??;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "config-delete".into(),
        kb: None,
        path: Some(format!("configs/{slot}")),
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 204,
        detail: Some("整个备份档".into()),
    };
    state.audit.record(event).await;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn delete_slot_version(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path((slot, at)): Path<(String, u64)>,
) -> Result<StatusCode, ApiError> {
    let handle = Arc::clone(&state);
    let id = slot.clone();
    blocking(move || handle.store.delete_config_version(&id, at)).await??;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "config-delete".into(),
        kb: None,
        path: Some(format!("configs/{slot}")),
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 204,
        detail: Some(format!("版本 {at}")),
    };
    state.audit.record(event).await;
    Ok(StatusCode::NO_CONTENT)
}
