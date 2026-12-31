use super::*;

// ─── Knowledge bases ─────────────────────────────────────────────────────────

fn kb_json(summary: &KbSummary, bytes: u64, digest: Option<String>) -> Value {
    json!({
        "id": summary.meta.id,
        "name": summary.meta.name,
        "createdAtMs": summary.meta.created_at_ms,
        "entryCount": summary.entry_count,
        "updatedAtMs": summary.updated_at_ms,
        "lastDevice": summary.last_device,
        "bytes": bytes,
        "digest": digest,
    })
}

pub(super) async fn list_kbs(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let rows = blocking(move || {
        let summaries = handle.store.list_kbs().unwrap_or_default();
        summaries
            .into_iter()
            .map(|summary| {
                let bytes = handle.store.kb_bytes(&summary.meta.id);
                // The digest is what tells an operator two machines are in step,
                // so it is worth the extra walk on a page that lists three rows.
                let digest = handle
                    .store
                    .manifest(&summary.meta.id)
                    .ok()
                    .map(|m| m.digest);
                kb_json(&summary, bytes, digest)
            })
            .collect::<Vec<_>>()
    })
    .await?;
    Ok(Json(json!({ "kbs": rows })))
}

#[derive(Deserialize)]
pub(super) struct CreateKbBody {
    name: String,
    id: Option<String>,
}

pub(super) async fn create_kb(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<CreateKbBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let handle = Arc::clone(&state);
    let id = body.id.clone();
    let summary = blocking(move || handle.store.create_kb(&body.name, id.as_deref())).await??;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "create-kb".into(),
        kb: Some(summary.meta.id.clone()),
        path: None,
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 201,
        detail: None,
    };
    state.audit.record(event).await;
    Ok((StatusCode::CREATED, Json(kb_json(&summary, 0, None))))
}

pub(super) async fn kb_detail(
    State(state): State<Arc<AppState>>,
    Path(kb): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let (manifest, bytes) = blocking(move || {
        let manifest = handle.store.manifest(&kb);
        let bytes = handle.store.kb_bytes(&kb);
        (manifest, bytes)
    })
    .await?;
    let manifest = manifest?;

    // Category counts are computed here rather than in the page: the page would
    // have to walk the same array to get them, and on a base with a few thousand
    // entries that is a walk per keystroke in the filter box.
    let mut categories: Vec<(String, usize, u64)> = Vec::new();
    for entry in &manifest.entries {
        let category = entry.path.split('/').next().unwrap_or("").to_string();
        match categories.iter_mut().find(|(name, _, _)| *name == category) {
            Some(row) => {
                row.1 += 1;
                row.2 += entry.size;
            }
            None => categories.push((category, 1, entry.size)),
        }
    }
    categories.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));

    Ok(Json(json!({
        "kb": kb_json(&manifest.kb, bytes, Some(manifest.digest.clone())),
        "categories": categories
            .into_iter()
            .map(|(name, count, bytes)| json!({ "name": name, "count": count, "bytes": bytes }))
            .collect::<Vec<_>>(),
        "entries": manifest.entries,
    })))
}

#[derive(Deserialize)]
pub(super) struct RenameKbBody {
    name: String,
}

pub(super) async fn rename_kb(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(kb): Path<String>,
    Json(body): Json<RenameKbBody>,
) -> Result<Json<Value>, ApiError> {
    let handle = Arc::clone(&state);
    let id = kb.clone();
    let summary = blocking(move || handle.store.rename_kb(&id, &body.name)).await??;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "rename-kb".into(),
        kb: Some(kb),
        path: None,
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 200,
        detail: Some(format!("改名为 {}", summary.meta.name)),
    };
    state.audit.record(event).await;
    Ok(Json(kb_json(&summary, 0, None)))
}

pub(super) async fn delete_kb(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(kb): Path<String>,
) -> Result<StatusCode, ApiError> {
    let handle = Arc::clone(&state);
    let id = kb.clone();
    blocking(move || handle.store.delete_kb(&id)).await??;
    let event = AuditEvent {
        at_ms: now_ms(),
        action: "delete-kb".into(),
        kb: Some(kb),
        path: None,
        device: Some(format!("管理后台 · {}", user.username)),
        token: None,
        status: 204,
        detail: None,
    };
    state.audit.record(event).await;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn download_entry(
    State(state): State<Arc<AppState>>,
    Path((kb, category, id)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let handle = Arc::clone(&state);
    let file_name = format!("{id}.zip");
    let (bytes, hash) = blocking(move || handle.store.read_entry(&kb, &category, &id)).await??;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/zip"),
            ),
            (header::ETAG, format_etag(&hash)),
            (header::CONTENT_DISPOSITION, attachment(&file_name)),
        ],
        bytes,
    )
        .into_response())
}

pub(super) async fn delete_entry(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path((kb, category, id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let handle = Arc::clone(&state);
    let label = format!("{category}/{id}");
    let kb_id = kb.clone();
    blocking(move || {
        handle
            .store
            // No precondition: the operator is looking at the row they clicked,
            // which is a stronger statement of intent than a hash comparison
            // against a manifest the page fetched a minute ago.
            .delete_entry(&kb, &category, &id, crate::store::Precondition::None, None)
    })
    .await??;
    let event = EntryLog {
        action: "delete",
        kb: &kb_id,
        path: &label,
        device: Some(&format!("管理后台 · {}", user.username)),
        token: None,
        status: 204,
        detail: None,
    };
    state.audit.entry(event).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct DeleteEntriesBody {
    paths: Vec<String>,
}

pub(super) async fn delete_entries(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(kb): Path<String>,
    Json(body): Json<DeleteEntriesBody>,
) -> Result<Json<Value>, ApiError> {
    let device = format!("管理后台 · {}", user.username);
    let mut deleted = 0usize;
    let mut failed: Vec<Value> = Vec::new();
    for path in body.paths {
        let Some((category, id)) = path.split_once('/') else {
            failed.push(json!({ "path": path, "message": "路径里没有分类" }));
            continue;
        };
        let handle = Arc::clone(&state);
        let (category, id) = (category.to_string(), id.to_string());
        let kb_id = kb.clone();
        let result = blocking(move || {
            handle.store.delete_entry(
                &kb_id,
                &category,
                &id,
                crate::store::Precondition::None,
                None,
            )
        })
        .await?;
        match result {
            Ok(()) => {
                deleted += 1;
                let event = EntryLog {
                    action: "delete",
                    kb: &kb,
                    path: &path,
                    device: Some(&device),
                    token: None,
                    status: 204,
                    detail: None,
                };
                state.audit.entry(event).await;
            }
            // One failure does not abandon the rest: a batch delete of forty
            // entries where the third is already gone should remove the other
            // thirty-nine and say so.
            Err(e) => failed.push(json!({ "path": path, "message": e.to_string() })),
        }
    }
    Ok(Json(json!({ "deleted": deleted, "failed": failed })))
}

// ─── Backups ─────────────────────────────────────────────────────────────────

pub(super) fn attachment(file_name: &str) -> HeaderValue {
    // RFC 5987 for the name, because entry ids and knowledge-base names are
    // routinely Chinese and a bare filename= would arrive mangled.
    let encoded: String = file_name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{encoded}"))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"))
}

fn format_etag(hash: &str) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{hash}\""))
        .unwrap_or_else(|_| HeaderValue::from_static("\"\""))
}

fn archive_response(stream: tokio::io::DuplexStream, file_name: &str) -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/gzip"),
            ),
            (header::CONTENT_DISPOSITION, attachment(file_name)),
        ],
        Body::from_stream(tokio_util::io::ReaderStream::new(stream)),
    )
        .into_response()
}

pub(super) async fn kb_backup(
    State(state): State<Arc<AppState>>,
    Path(kb): Path<String>,
) -> Result<Response, ApiError> {
    let handle = Arc::clone(&state);
    let id = kb.clone();
    blocking(move || handle.store.require_kb(&id)).await??;
    let root = state.store.kb_path(&kb);
    Ok(archive_response(
        maint::spawn_tar_gz(root, kb.clone()),
        &format!("{kb}.tar.gz"),
    ))
}

pub(super) async fn full_backup(State(state): State<Arc<AppState>>) -> Response {
    let root = state.store.root().to_path_buf();
    archive_response(
        maint::spawn_tar_gz(root, "data".into()),
        "aiw-kb-data.tar.gz",
    )
}
