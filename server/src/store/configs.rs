//! Versioned encrypted configuration slots, independent of knowledge-base payloads.
use super::*;

// ─── Application-config backups ──────────────────────────────────────────────
//
// A second, much smaller resource living beside the knowledge bases:
//
// ```text
// configs/tmp/                                   staging for atomic renames
// configs/<slot>/meta.json                       { id, name, createdAtMs }
// configs/<slot>/versions/<atMs>.<hash>.bin      the envelope the app uploaded
// configs/<slot>/versions/<atMs>.<hash>.meta     that version's display metadata
// ```
//
// It repeats the knowledge-base design where the reasoning still holds and
// departs from it in exactly two places, both deliberate:
//
// **The hash is computed here, not supplied.** An entry's hash cannot be
// recomputed from its zip (compression choices, entry order, timestamps), which
// is the whole reason `EntryWrite` carries one. A config version is the byte
// string the client itself composed — hashing it here is deterministic, agrees
// with what the client computed, and removes one client-supplied value that a
// precondition depends on.
//
// **There is a sidecar file, which `entries/` forbids.** The rule there is that
// a sidecar holding the *hash* can disagree with the payload, and the client's
// three-way rail cannot see that it has. This sidecar holds `device`,
// `appVersion` and the like — a label on a list row. Losing it costs one line of
// decoration, which is the same trade `last-write.json` already makes. It is
// written *before* the payload's commit rename, so the payload's arrival is
// still the single commit point and a crash leaves an ignored orphan.

/// `configs/<slot>/meta.json` — the two facts fixed at creation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlotMeta {
    pub id: String,
    pub name: String,
    #[serde(rename = "createdAtMs")]
    pub created_at_ms: u64,
}

/// One stored config version.
#[derive(Debug, Clone, Serialize)]
pub struct SlotVersion {
    /// When it was stored, epoch millis — and its identity within the slot.
    ///
    /// Unlike an entry's mtime this **is** load-bearing: it orders the versions
    /// and addresses one of them in a URL. It is therefore taken from the clock
    /// at write time and forced strictly upward (see `put_config`), never read
    /// back off the filesystem, so copying the data directory cannot reorder a
    /// slot's history.
    #[serde(rename = "atMs")]
    pub at_ms: u64,
    pub hash: String,
    pub size: u64,
    /// The client's own display metadata, verbatim. `None` when the sidecar is
    /// missing or unreadable, which reads as "unknown" everywhere it is shown.
    pub meta: Option<String>,
}

/// What a client is shown for a config backup slot it might restore from.
#[derive(Debug, Clone, Serialize)]
pub struct SlotSummary {
    #[serde(flatten)]
    pub meta: SlotMeta,
    #[serde(rename = "versionCount")]
    pub version_count: usize,
    /// The version a bare `GET /v1/configs/{slot}` returns; `None` for a slot
    /// created but never written to.
    pub current: Option<SlotVersion>,
}

/// Everything one config upload carries besides *which slot* it goes to.
#[derive(Debug, Clone)]
pub struct ConfigWrite<'a> {
    /// The envelope bytes, exactly as the client composed them.
    pub bytes: &'a [u8],
    /// Opaque display metadata; stored verbatim, never parsed.
    pub meta: Option<&'a str>,
    pub precondition: Precondition,
    /// How many versions to keep after this one lands.
    pub keep: usize,
}

impl Store {
    // ── Application-config backups ──────────────────────────────────────────

    pub(super) fn configs_dir(&self) -> PathBuf {
        self.root.join("configs")
    }

    fn slot_dir(&self, slot: &str) -> PathBuf {
        self.configs_dir().join(slot)
    }

    pub(super) fn versions_dir(&self, slot: &str) -> PathBuf {
        self.slot_dir(slot).join("versions")
    }

    /// The slot's write lock. Namespaced away from the knowledge-base keys so a
    /// slot and a base that happen to share an id do not serialize against each
    /// other — they are unrelated resources and one waiting on the other would
    /// be a stall nobody could explain from the outside.
    fn slot_lock(&self, slot: &str) -> Arc<Mutex<()>> {
        self.lock_for(&format!("config:{slot}"))
    }

    fn read_slot_meta(&self, slot: &str) -> Option<SlotMeta> {
        let raw = fs::read_to_string(self.slot_dir(slot).join("meta.json")).ok()?;
        serde_json::from_str::<SlotMeta>(&raw).ok()
    }

    /// Every stored version of one slot, newest first.
    ///
    /// Derived by walking `versions/` — no index, same rule as the manifest. A
    /// file whose name this module could not have written is skipped rather
    /// than reported: it can only have been dropped in by hand, and an orphaned
    /// `.meta` from a crashed upload is exactly that shape.
    fn slot_versions(&self, slot: &str) -> Vec<SlotVersion> {
        let dir = self.versions_dir(slot);
        let mut out = Vec::new();
        let Ok(files) = fs::read_dir(&dir) else {
            return out;
        };
        for file in files.flatten() {
            let file_name = file.file_name().to_string_lossy().to_string();
            let Some((at_ms, hash)) = split_version_name(&file_name) else {
                continue;
            };
            let Ok(meta) = file.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            out.push(SlotVersion {
                at_ms,
                hash: hash.clone(),
                size: meta.len(),
                meta: fs::read_to_string(dir.join(format!("{at_ms}.{hash}.meta")))
                    .ok()
                    .filter(|m| ids::validate_slot_meta(m).is_ok()),
            });
        }
        // Hash breaks a same-millisecond tie so the answer is stable across
        // calls and machines. `put_config` makes that tie impossible for writes
        // it performed, but a restored backup can carry one.
        out.sort_by(|a, b| (b.at_ms, b.hash.as_str()).cmp(&(a.at_ms, a.hash.as_str())));
        out
    }

    fn summarise_slot(&self, meta: SlotMeta) -> SlotSummary {
        let versions = self.slot_versions(&meta.id);
        SlotSummary {
            meta,
            version_count: versions.len(),
            current: versions.into_iter().next(),
        }
    }

    pub fn list_slots(&self) -> Result<Vec<SlotSummary>> {
        let mut out = Vec::new();
        let dir = match fs::read_dir(self.configs_dir()) {
            Ok(d) => d,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(out),
            Err(e) => return Err(e.into()),
        };
        for entry in dir.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            // `tmp` is staging, not a slot; and a directory without a readable
            // meta.json is a half-finished create, skipped for the same reason
            // `list_kbs` skips one.
            if name == "tmp" {
                continue;
            }
            if let Some(meta) = self.read_slot_meta(&name) {
                out.push(self.summarise_slot(meta));
            }
        }
        out.sort_by(|a, b| a.meta.id.cmp(&b.meta.id));
        Ok(out)
    }

    pub fn require_slot(&self, slot: &str) -> Result<SlotSummary> {
        ids::validate_slot_id(slot)?;
        let meta = self
            .read_slot_meta(slot)
            .ok_or_else(|| StoreError::NoSuchSlot(slot.to_string()))?;
        Ok(self.summarise_slot(meta))
    }

    pub fn create_slot(&self, name: &str, requested_id: Option<&str>) -> Result<SlotSummary> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StoreError::Invalid("a name is required".into()));
        }
        if name.chars().count() > 80 {
            return Err(StoreError::Invalid("that name is too long".into()));
        }

        let id = match requested_id {
            Some(id) => {
                ids::validate_slot_id(id)?;
                if self.slot_dir(id).exists() {
                    return Err(StoreError::SlotExists(id.to_string()));
                }
                id.to_string()
            }
            None => {
                let base = ids::slug_for_kb_name(name);
                let mut candidate = base.clone();
                let mut n = 2;
                while self.slot_dir(&candidate).exists() {
                    candidate = format!("{base}-{n}");
                    n += 1;
                    if n > 1000 {
                        return Err(StoreError::Invalid(
                            "could not find a free id for that name".into(),
                        ));
                    }
                }
                candidate
            }
        };

        let meta = SlotMeta {
            id: id.clone(),
            name: name.to_string(),
            created_at_ms: now_ms(),
        };
        let dir = self.slot_dir(&id);
        fs::create_dir_all(dir.join("versions"))?;
        fs::create_dir_all(self.configs_dir().join("tmp"))?;
        // meta.json last, for the same reason `create_kb` writes it last.
        fs::write(
            dir.join("meta.json"),
            serde_json::to_vec_pretty(&meta).unwrap(),
        )?;
        Ok(self.summarise_slot(meta))
    }

    pub fn rename_slot(&self, slot: &str, name: &str) -> Result<SlotSummary> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StoreError::Invalid("a name is required".into()));
        }
        if name.chars().count() > 80 {
            return Err(StoreError::Invalid("that name is too long".into()));
        }
        let lock = self.slot_lock(slot);
        let _guard = lock.lock().expect("slot lock poisoned");

        let mut meta = self
            .read_slot_meta(slot)
            .ok_or_else(|| StoreError::NoSuchSlot(slot.to_string()))?;
        meta.name = name.to_string();
        fs::write(
            self.slot_dir(slot).join("meta.json"),
            serde_json::to_vec_pretty(&meta).unwrap(),
        )?;
        Ok(self.summarise_slot(meta))
    }

    /// Store a new version and prune the slot's history to `keep`.
    ///
    /// The hash is `sha256` of the uploaded bytes, computed here — see the
    /// section comment for why this resource may do what `put_entry` may not.
    pub fn put_config(&self, slot: &str, write: ConfigWrite<'_>) -> Result<(PutOutcome, String)> {
        let ConfigWrite {
            bytes,
            meta,
            precondition,
            keep,
        } = write;
        self.require_slot(slot)?;
        if bytes.is_empty() {
            return Err(StoreError::Invalid("the config payload is empty".into()));
        }
        if let Some(meta) = meta {
            ids::validate_slot_meta(meta)?;
        }

        let lock = self.slot_lock(slot);
        let _guard = lock.lock().expect("slot lock poisoned");

        let existing = self.slot_versions(slot);
        check_precondition(&precondition, existing.first().map(|v| v.hash.as_str()))?;

        let hash = crate::hex_lower(Sha256::digest(bytes));
        // Forced strictly upward past the newest stored version. Two uploads in
        // the same millisecond would otherwise produce two versions sharing an
        // `atMs`, and `atMs` is this resource's *address* — the URL that fetches
        // one of them would be ambiguous, and "newest" would be decided by a
        // hash tiebreak rather than by which upload actually came second.
        let at_ms = match existing.first() {
            Some(newest) if newest.at_ms >= now_ms() => newest.at_ms + 1,
            _ => now_ms(),
        };

        let versions = self.versions_dir(slot);
        fs::create_dir_all(&versions)?;
        let tmp_dir = self.configs_dir().join("tmp");
        fs::create_dir_all(&tmp_dir)?;

        // The sidecar goes down first and is not part of the commit: the
        // payload's rename is still the single point at which this version
        // exists. A crash between the two leaves a `.meta` that `slot_versions`
        // never looks at, because it only reads sidecars for payloads it found.
        if let Some(meta) = meta {
            let _ = fs::write(versions.join(format!("{at_ms}.{hash}.meta")), meta);
        }

        let tmp_path = tmp_dir.join(format!(
            "put-{}-{}-{}.bin",
            at_ms,
            std::process::id(),
            TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&tmp_path, bytes)?;
        let final_path = versions.join(format!("{at_ms}.{hash}.bin"));
        if let Err(e) = fs::rename(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            let _ = fs::remove_file(versions.join(format!("{at_ms}.{hash}.meta")));
            return Err(e.into());
        }

        // Pruning is best-effort and happens after the commit, like the
        // knowledge-base sweep: a failure leaves one extra old version, whereas
        // failing the request would report a write that did in fact land.
        self.prune_versions(slot, keep);

        Ok((
            if existing.is_empty() {
                PutOutcome::Created
            } else {
                PutOutcome::Replaced
            },
            hash,
        ))
    }

    /// Keep the newest `keep` versions of a slot, delete the rest.
    fn prune_versions(&self, slot: &str, keep: usize) {
        let keep = keep.max(1);
        let versions = self.slot_versions(slot);
        if versions.len() <= keep {
            return;
        }
        let dir = self.versions_dir(slot);
        for old in &versions[keep..] {
            let _ = fs::remove_file(dir.join(format!("{}.{}.bin", old.at_ms, old.hash)));
            let _ = fs::remove_file(dir.join(format!("{}.{}.meta", old.at_ms, old.hash)));
        }
    }

    /// Read one config version — the newest when `at_ms` is `None`.
    pub fn read_config(&self, slot: &str, at_ms: Option<u64>) -> Result<(Vec<u8>, SlotVersion)> {
        self.require_slot(slot)?;
        let versions = self.slot_versions(slot);
        let version = match at_ms {
            None => versions
                .into_iter()
                .next()
                .ok_or_else(|| StoreError::NoSuchVersion("(latest)".into()))?,
            Some(at) => versions
                .into_iter()
                .find(|v| v.at_ms == at)
                .ok_or_else(|| StoreError::NoSuchVersion(at.to_string()))?,
        };
        let path = self
            .versions_dir(slot)
            .join(format!("{}.{}.bin", version.at_ms, version.hash));
        Ok((fs::read(path)?, version))
    }

    pub fn list_config_versions(&self, slot: &str) -> Result<Vec<SlotVersion>> {
        self.require_slot(slot)?;
        Ok(self.slot_versions(slot))
    }

    /// Delete one version. Refuses to empty a slot that way — a slot with no
    /// versions is a slot the author has to notice they emptied, so removing the
    /// last one is `delete_slot`'s job and says so.
    pub fn delete_config_version(&self, slot: &str, at_ms: u64) -> Result<()> {
        self.require_slot(slot)?;
        let lock = self.slot_lock(slot);
        let _guard = lock.lock().expect("slot lock poisoned");

        let versions = self.slot_versions(slot);
        if versions.len() <= 1 {
            return Err(StoreError::Invalid(
                "this is the only version left — delete the whole backup instead".into(),
            ));
        }
        let version = versions
            .into_iter()
            .find(|v| v.at_ms == at_ms)
            .ok_or_else(|| StoreError::NoSuchVersion(at_ms.to_string()))?;
        let dir = self.versions_dir(slot);
        fs::remove_file(dir.join(format!("{}.{}.bin", version.at_ms, version.hash)))?;
        let _ = fs::remove_file(dir.join(format!("{}.{}.meta", version.at_ms, version.hash)));
        Ok(())
    }

    pub fn delete_slot(&self, slot: &str) -> Result<()> {
        self.require_slot(slot)?;
        let lock = self.slot_lock(slot);
        let _guard = lock.lock().expect("slot lock poisoned");

        let dir = self.slot_dir(slot);
        let _ = fs::remove_file(dir.join("meta.json"));
        fs::remove_dir_all(&dir)?;
        self.locks
            .lock()
            .expect("lock map poisoned")
            .remove(&format!("config:{slot}"));
        Ok(())
    }

    /// Total bytes every stored config version occupies.
    pub fn config_bytes(&self) -> u64 {
        self.list_slots()
            .unwrap_or_default()
            .iter()
            .map(|slot| {
                self.slot_versions(&slot.meta.id)
                    .iter()
                    .map(|v| v.size)
                    .sum::<u64>()
            })
            .sum()
    }
}
/// Split `<atMs>.<hash>.bin` back into its two halves.
///
/// Split from the *left*, unlike an entry's name: both halves here are produced
/// by this module (decimal digits and a hex digest), neither can contain a dot,
/// and the first dot is therefore always the separator. Anything else — an
/// orphaned `.meta`, a file an operator dropped in — returns `None` and is
/// skipped by every caller.
fn split_version_name(file_name: &str) -> Option<(u64, String)> {
    let stem = file_name.strip_suffix(".bin")?;
    let (at_ms, hash) = stem.split_once('.')?;
    if ids::validate_hash(hash).is_err() {
        return None;
    }
    Some((at_ms.parse::<u64>().ok()?, hash.to_string()))
}
