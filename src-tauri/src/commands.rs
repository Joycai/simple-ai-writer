//! The custom filesystem commands.
//!
//! Every one of them is `async` and does its work through `crate::blocking`:
//! a sync command runs on the main thread, and these are called hundreds of
//! times in a row by a knowledge-base scan, each stalling the window's event
//! loop for one canonicalize plus one syscall. The scope check goes into the
//! blocking task with the rest — it canonicalizes too, twice for a path that
//! does not exist — which is why `FsScope` is `Clone` (an `Arc` inside).

use crate::blocking::blocking;
use crate::scope::FsScope;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use tauri::{command, State};

#[derive(Serialize, Deserialize, Clone)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Option<Vec<FileNode>>,
}

/// Categories a project is scaffolded with when the frontend passes none —
/// the built-in "novel" profile, kept in sync with `NOVEL_PROFILE` in
/// `src/lib/profile/model.ts`. Only reached by an older frontend calling
/// without the argument; the app always sends the active profile's list.
const DEFAULT_LORE_CATEGORIES: [&str; 7] = [
    "characters",
    "world",
    "factions",
    "items",
    "skills",
    "style",
    "custom",
];

/// A lore category id is a single directory name, so it must be one path
/// component of `[A-Za-z0-9][A-Za-z0-9_-]*`, at most 40 characters.
///
/// The frontend validates this too (`parseProfile`), but that check is
/// convenience: `profile.json` is hand-editable and reaches us through the
/// webview, so a name like `..` or `a/b` would otherwise let a crafted profile
/// create directories outside `.ai-writer/lore`. Validate here as well — this
/// side is the boundary that has to hold.
///
/// The rule is deliberately identical to `CATEGORY_ID_RE` in
/// `src/lib/profile/model.ts`, down to requiring an alphanumeric first
/// character. Being *looser* here is not a safety hole, but it does create a
/// folder the frontend then silently drops from the profile — so a category the
/// author wrote by hand would exist on disk and never appear in the app.
fn valid_category(name: &str) -> bool {
    let mut chars = name.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_alphanumeric()) {
        return false;
    }
    name.len() <= 40 && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Scaffold the .ai-writer directory structure inside a project folder.
///
/// `categories` comes from the project's workspace profile (see
/// `src/lib/profile`) and decides the `.ai-writer/lore/<category>` folders. It
/// is additive: switching a project's profile creates the new profile's folders
/// and leaves the old ones (and the entities in them) untouched on disk.
#[command]
pub async fn scaffold_project(
    project_path: String,
    categories: Option<Vec<String>>,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&project_path)?;
        let root = Path::new(&project_path);

        let categories = categories.filter(|c| !c.is_empty()).unwrap_or_else(|| {
            DEFAULT_LORE_CATEGORIES
                .iter()
                .map(|s| s.to_string())
                .collect()
        });

        if let Some(bad) = categories.iter().find(|c| !valid_category(c)) {
            return Err(format!("Invalid lore category name: {bad}"));
        }

        // Only the app's own data tree. The workspace root itself is where the
        // author's documents live, organised however they like — no scaffolded
        // writing/ (or the never-read output/) directory dictating a layout.
        let lore_root = root.join(".ai-writer").join("lore");
        let dirs: Vec<_> = categories.iter().map(|c| lore_root.join(c)).collect();

        for dir in &dirs {
            #[cfg(all(target_os = "macos", feature = "app-store"))]
            crate::scope::check_project_target(root, dir)?;
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }

        Ok(())
    })
    .await
}

/// Write raw bytes to a file, creating it if it does not exist.
///
/// `data` is **base64**, not a JSON array of numbers. The IPC payload is JSON
/// either way, and a 4 MB PNG as `[137,80,78,71,...]` is roughly 15 million
/// characters for serde to parse element by element; the same image as base64
/// is about 5.5 million and decodes in one pass. A session of conversational
/// image editing writes every candidate of every round, so this is the hot
/// path it looks like it isn't.
#[command]
pub async fn fs_write_binary_file(
    path: String,
    data: String,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        let bytes = BASE64
            .decode(data.as_bytes())
            .map_err(|e| format!("not valid base64: {e}"))?;
        if let Some(parent) = Path::new(&path).parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&path, bytes).map_err(|e| e.to_string())
    })
    .await
}

/// Write UTF-8 text to a file, creating it if it does not exist.
#[command]
pub async fn fs_write_text_file(
    path: String,
    content: String,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        if let Some(parent) = Path::new(&path).parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&path, content).map_err(|e| e.to_string())
    })
    .await
}

/// A null content validates a dependency unless removal is requested. The original
/// bytes, including their encoding, are kept for rollback until every rename succeeds.
#[derive(Deserialize)]
pub struct LoreFileChange {
    file: String,
    expected: Option<String>,
    content: Option<String>,
    #[serde(default)]
    remove: bool,
}

fn is_lore_sibling(file: &str, windows: bool) -> bool {
    // On Windows a backslash can separate components and a colon can select a
    // drive or alternate stream. On POSIX both are ordinary filename bytes.
    (file == "state-groups.json" || file.ends_with(".md"))
        && !file.contains(['/', '\0'])
        && !(windows && file.contains(['\\', ':']))
}

fn publish_lore_batch(
    dir: &Path,
    roster: Option<&[String]>,
    changes: &[LoreFileChange],
    scope: Option<&FsScope>,
) -> Result<bool, String> {
    use std::collections::BTreeSet;
    use std::io::{ErrorKind, Write};
    let check = |path: &Path| -> Result<(), String> {
        if let Some(scope) = scope {
            scope.check(path.to_str().ok_or("Invalid file path")?)?;
        }
        if let Ok(meta) = fs::symlink_metadata(path) {
            if !meta.is_file() {
                return Err("Expected a regular lore file".to_owned());
            }
        }
        Ok(())
    };
    let lock_path = dir.join(".state-groups.lock");
    check(&lock_path)?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    if let Some(expected) = roster {
        let mut actual = BTreeSet::new();
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let file = entry.file_name().to_string_lossy().into_owned();
            if file.ends_with(".md")
                && file != "index.md"
                && file != "images.md"
                && !entry.file_type().map_err(|e| e.to_string())?.is_dir()
            {
                actual.insert(file);
            }
        }
        if actual != expected.iter().cloned().collect() {
            return Ok(false);
        }
    }
    let mut seen = BTreeSet::new();
    let mut staged = Vec::new();
    for change in changes {
        if !is_lore_sibling(&change.file, cfg!(windows)) || !seen.insert(&change.file) {
            return Err("Expected distinct entry-local lore filenames".to_owned());
        }
        let path = dir.join(&change.file);
        check(&path)?;
        let bytes = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        let current = bytes.as_ref().map(|v| decode_text(v.clone())).transpose()?;
        if current != change.expected {
            return Ok(false);
        }
        let draft = if change.remove {
            if change.content.is_some()
                || change.expected.is_none()
                || ["index.md", "images.md", "state-groups.json"]
                    .iter()
                    .any(|reserved| change.file.eq_ignore_ascii_case(reserved))
            {
                return Err("Invalid lore file removal".to_owned());
            }
            None
        } else if let Some(content) = change.content.as_ref() {
            let mut draft = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
            draft
                .write_all(content.as_bytes())
                .map_err(|e| e.to_string())?;
            Some(draft)
        } else {
            continue;
        };
        let mut backup = None;
        if let Some(bytes) = bytes {
            let permissions = fs::metadata(&path)
                .map_err(|e| e.to_string())?
                .permissions();
            if permissions.readonly() {
                return Err("Read-only lore file".to_owned());
            }
            if let Some(file) = &draft {
                file.as_file()
                    .set_permissions(permissions.clone())
                    .map_err(|e| e.to_string())?;
            }
            let mut copy = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
            copy.write_all(&bytes).map_err(|e| e.to_string())?;
            copy.as_file()
                .set_permissions(permissions)
                .map_err(|e| e.to_string())?;
            backup = Some(copy);
        }
        staged.push(StagedLoreFile {
            path,
            draft,
            backup,
        });
    }
    commit_lore_files(staged)?;
    Ok(true)
}

struct StagedLoreFile {
    path: std::path::PathBuf,
    draft: Option<tempfile::NamedTempFile>,
    backup: Option<tempfile::NamedTempFile>,
}

fn commit_lore_files(staged: Vec<StagedLoreFile>) -> Result<(), String> {
    let mut applied: Vec<(std::path::PathBuf, Option<tempfile::NamedTempFile>)> = Vec::new();
    for StagedLoreFile {
        path,
        draft,
        backup,
    } in staged
    {
        let result = match draft {
            Some(draft) if backup.is_some() => draft.persist(&path).map(drop).map_err(|e| e.error),
            Some(draft) => draft
                .persist_noclobber(&path)
                .map(drop)
                .map_err(|e| e.error),
            None => fs::remove_file(&path),
        };
        if let Err(error) = result {
            let mut errors = vec![error.to_string()];
            for (path, old) in applied.into_iter().rev() {
                if let Some(old) = old {
                    if let Err(failure) = old.persist(&path) {
                        errors.push(format!(
                            "Could not restore {}: {}",
                            path.display(),
                            failure.error
                        ));
                        // Keep the original bytes available for manual recovery.
                        if let Ok((_, recovery)) = failure.file.keep() {
                            errors.push(format!("Original saved at {}", recovery.display()));
                        }
                    }
                } else if let Err(failure) = fs::remove_file(&path) {
                    errors.push(format!("Could not remove {}: {}", path.display(), failure));
                }
            }
            return Err(errors.join("; "));
        }
        applied.push((path, backup));
    }
    Ok(())
}

#[command]
pub async fn fs_publish_lore_batch(
    dir: String,
    roster: Option<Vec<String>>,
    files: Vec<LoreFileChange>,
    scope: State<'_, FsScope>,
) -> Result<bool, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&dir)?;
        publish_lore_batch(Path::new(&dir), roster.as_deref(), &files, Some(&scope))
    })
    .await
}

#[command]
pub async fn fs_publish_lore_text(
    path: String,
    expected: Option<String>,
    content: String,
    scope: State<'_, FsScope>,
) -> Result<bool, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        let path = Path::new(&path);
        let file = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("Missing file name")?
            .to_owned();
        let dir = path.parent().ok_or("Missing entry directory")?;
        publish_lore_batch(
            dir,
            None,
            &[LoreFileChange {
                file,
                expected,
                content: Some(content),
                remove: false,
            }],
            Some(&scope),
        )
    })
    .await
}

/// Decode file bytes into text, guessing the encoding the way an editor does.
///
/// The order matters:
/// 1. **BOM** — checked even before the UTF-8 fast path, because a UTF-8 BOM
///    *is* valid UTF-8 and would otherwise survive as a U+FEFF prefix that
///    breaks frontmatter detection (`---` no longer starts the file). It also
///    has to precede the binary check: a UTF-16 file is full of NUL bytes.
///    `encoding_rs`'s `decode` sniffs all three BOMs and strips them.
/// 2. **Strict UTF-8** — real UTF-8 virtually never fails this, and GBK
///    virtually never passes it, so no detector gets a chance to second-guess
///    a well-formed file.
/// 3. **NUL ⇒ binary** — none of the legacy encodings chardetng can name uses
///    0x00, so a buffer containing one is a binary file. "Decoding" it would
///    hand the editor garbage that a later save writes back over the original;
///    an honest error is the only safe answer. (BOM-less UTF-16 lands here
///    too — rare enough that erroring beats guessing.)
/// 4. **chardetng** over the whole buffer — GBK/GB18030, Shift_JIS, Big5,
///    EUC-KR, windows-125x…; undecodable sequences become U+FFFD rather than
///    an error, same as VSCode.
///
/// Whatever the source encoding, the result is a Rust `String` — UTF-8 — so
/// the next save through `fs_write_text_file` rewrites the file as UTF-8.
///
/// `pub(crate)` for `cmd.rs`: what a shell command prints is text in whatever
/// code page the program chose, which is exactly this problem again.
pub(crate) fn decode_text(bytes: Vec<u8>) -> Result<String, String> {
    const BOMS: [&[u8]; 3] = [&[0xEF, 0xBB, 0xBF], &[0xFF, 0xFE], &[0xFE, 0xFF]];
    if BOMS.iter().any(|bom| bytes.starts_with(bom)) {
        let (text, _, _) = encoding_rs::UTF_8.decode(&bytes);
        return Ok(text.into_owned());
    }
    match String::from_utf8(bytes) {
        Ok(text) => Ok(text),
        Err(err) => {
            let bytes = err.into_bytes();
            if bytes.contains(&0) {
                return Err("not a text file (contains NUL bytes)".into());
            }
            let mut detector =
                chardetng::EncodingDetector::new(chardetng::Iso2022JpDetection::Allow);
            detector.feed(&bytes, true);
            let encoding = detector.guess(None, chardetng::Utf8Detection::Allow);
            let (text, _, _) = encoding.decode(&bytes);
            Ok(text.into_owned())
        }
    }
}

/// The size of a file plus its first `max_bytes` bytes, in one round trip.
///
/// The one reader that answers "how big is it?" without paying for the whole
/// file. Audio and video are the reason: a transcription proposal needs the
/// size (to quote it, and to refuse a file over the limit) and, for a WAV,
/// only the header — reading a 1.5 GB recording into the webview heap to
/// learn two numbers is not a cost the author agreed to, and the refusal has
/// to happen before the read, not after it.
///
/// `size` is the file's real length even when `head` is a prefix, which is
/// what lets `wavDurationSeconds` compute a streamed WAV's duration (its data
/// chunk runs to EOF and its length field is a sentinel) instead of measuring
/// the prefix it was handed. Base64 out for the same reason
/// [`fs_write_binary_file`] takes it in.
#[derive(Serialize)]
pub struct FileHead {
    pub size: u64,
    /// Base64 of the first `max_bytes` bytes — fewer when the file is smaller.
    pub head: String,
}

/// The scope-free half, so a test can reach it: the file's length and its
/// first `max_bytes` bytes.
fn read_head_bytes(path: &Path, max_bytes: u64) -> std::io::Result<(u64, Vec<u8>)> {
    use std::io::Read;
    let size = fs::metadata(path)?.len();
    let mut file = fs::File::open(path)?;
    // `usize` on a 32-bit target cannot hold what a 64-bit length can; the
    // caller's ceiling is kilobytes, so clamping is the honest conversion.
    let want = usize::try_from(max_bytes.min(size)).unwrap_or(usize::MAX);
    let mut buf = vec![0u8; want];
    let mut filled = 0;
    while filled < want {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) => return Err(e),
        }
    }
    buf.truncate(filled);
    Ok((size, buf))
}

/// Optional narrower fence for consumers whose resources belong to one project.
/// The ordinary application scope still applies; this can only remove access.
fn project_read_path(
    path: &Path,
    project_root: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    let Some(root) = project_root else {
        return Ok(path.to_path_buf());
    };
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let file = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !file.starts_with(&root) || !file.is_file() {
        return Err("Resource is outside the project".into());
    }
    Ok(file)
}

#[command]
pub async fn fs_read_head(
    path: String,
    max_bytes: u64,
    project_root: Option<String>,
    scope: State<'_, FsScope>,
) -> Result<FileHead, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        if let Some(root) = project_root.as_deref() {
            scope.check(root)?;
        }
        let path = project_read_path(Path::new(&path), project_root.as_deref())?;
        let (size, buf) = read_head_bytes(&path, max_bytes).map_err(|e| e.to_string())?;
        Ok(FileHead {
            size,
            head: BASE64.encode(&buf),
        })
    })
    .await
}

const WORKSPACE_INSTRUCTIONS: &str = "AGENTS.md";
const WORKSPACE_INSTRUCTIONS_LIMIT: u64 = 32 * 1024;

// Match the app's POSIX path identity even on a case-insensitive volume.
#[cfg(not(windows))]
fn require_exact_workspace_instructions_name(path: &Path) -> Result<(), String> {
    let root = path.parent().ok_or("Missing workspace directory")?;
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        if entry.map_err(|e| e.to_string())?.file_name() == WORKSPACE_INSTRUCTIONS {
            return Ok(());
        }
    }
    Err("The workspace rules file must be named AGENTS.md exactly.".into())
}

/// Open only the project rule file itself, including on Windows junctions/reparse points.
fn open_workspace_instructions(path: &Path) -> Result<Option<fs::File>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    #[cfg(not(windows))]
    require_exact_workspace_instructions_name(path)?;
    if !metadata.is_file() {
        return Err("AGENTS.md must be a regular file in the project root.".into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("AGENTS.md must be a regular file in the project root.".into());
        }
    }
    if !metadata.is_file() {
        return Err("AGENTS.md must be a regular file in the project root.".into());
    }
    Ok(Some(file))
}

#[derive(Serialize)]
pub struct WorkspaceInstructions {
    content: String,
    truncated: bool,
}

fn read_workspace_instructions(
    path: &Path,
    full: bool,
) -> Result<Option<WorkspaceInstructions>, String> {
    let Some(mut file) = open_workspace_instructions(path)? else {
        return Ok(None);
    };
    read_workspace_instructions_file(&mut file, full).map(Some)
}

fn read_workspace_instructions_file(
    file: &mut fs::File,
    full: bool,
) -> Result<WorkspaceInstructions, String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    if full {
        file.read_to_end(&mut bytes)
    } else {
        file.take(WORKSPACE_INSTRUCTIONS_LIMIT + 1)
            .read_to_end(&mut bytes)
    }
    .map_err(|e| e.to_string())?;
    let truncated = !full && bytes.len() as u64 > WORKSPACE_INSTRUCTIONS_LIMIT;
    if truncated {
        bytes.truncate(WORKSPACE_INSTRUCTIONS_LIMIT as usize);
        if let Err(err) = std::str::from_utf8(&bytes) {
            if err.error_len().is_none() {
                bytes.truncate(err.valid_up_to());
            }
        }
    }
    Ok(WorkspaceInstructions {
        content: decode_text(bytes)?,
        truncated,
    })
}

#[command]
pub async fn fs_read_workspace_instructions(
    project_root: String,
    full: bool,
    scope: State<'_, FsScope>,
) -> Result<Option<WorkspaceInstructions>, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&project_root)?;
        let root = fs::canonicalize(project_root).map_err(|e| e.to_string())?;
        read_workspace_instructions(&root.join(WORKSPACE_INSTRUCTIONS), full)
    })
    .await
}

fn write_workspace_instructions(
    root: &Path,
    expected: Option<&str>,
    content: &str,
) -> Result<(), String> {
    use std::io::Write;
    let path = root.join(WORKSPACE_INSTRUCTIONS);
    let mut draft = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    draft
        .write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    match expected {
        None => draft
            .persist_noclobber(&path)
            .map(|_| ())
            .map_err(|e| e.to_string()),
        Some(expected) => {
            let changed = || {
                "AGENTS.md changed after the proposal. Read it again before updating it.".to_owned()
            };
            let mut file = open_workspace_instructions(&path)?.ok_or_else(changed)?;
            if read_workspace_instructions_file(&mut file, true)?.content != expected {
                return Err(changed());
            }
            let permissions = file.metadata().map_err(|e| e.to_string())?.permissions();
            drop(file);
            draft
                .as_file()
                .set_permissions(permissions)
                .map_err(|e| e.to_string())?;
            // Publish by replacing the directory entry, so even a link planted after the check is never followed.
            draft.persist(&path).map(|_| ()).map_err(|e| e.to_string())
        }
    }
}

#[command]
pub async fn fs_write_workspace_instructions(
    project_root: String,
    expected: Option<String>,
    content: String,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&project_root)?;
        let root = fs::canonicalize(project_root).map_err(|e| e.to_string())?;
        write_workspace_instructions(&root, expected.as_deref(), &content)
    })
    .await
}

/// A bounded slice of a file — up to `max_bytes` from `offset` — plus its length.
///
/// [`fs_read_head`]'s sibling, for the containers whose duration is *not* in
/// the first 64 KB: an MP4 / M4A written without "fast start" keeps `moov` at
/// the end, an Ogg file's total length is the last page's granule position, and
/// an MP3's first frame can sit behind a large ID3 cover image. A transcription
/// card has to know the duration before the author approves (the synchronous
/// endpoint refuses anything over five minutes), and reading the whole
/// recording to learn one number is exactly what [`fs_read_head`] exists to
/// avoid — so each call is capped at [`MAX_RANGE_BYTES`], and callers make a
/// handful at most.
#[derive(Serialize)]
pub struct FileRange {
    pub size: u64,
    /// Base64 of the bytes read — empty when `offset` is at or past the end.
    pub bytes: String,
}

/// The most one `fs_read_range` call returns, whatever the caller asks for.
const MAX_RANGE_BYTES: u64 = 1024 * 1024;

/// The scope-free half, so a test can reach it.
fn read_range_bytes(path: &Path, offset: u64, max_bytes: u64) -> std::io::Result<(u64, Vec<u8>)> {
    use std::io::{Read, Seek, SeekFrom};
    let size = fs::metadata(path)?.len();
    if offset >= size {
        return Ok((size, Vec::new()));
    }
    let mut file = fs::File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let want =
        usize::try_from(max_bytes.min(MAX_RANGE_BYTES).min(size - offset)).unwrap_or(usize::MAX);
    let mut buf = vec![0u8; want];
    let mut filled = 0;
    while filled < want {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) => return Err(e),
        }
    }
    buf.truncate(filled);
    Ok((size, buf))
}

#[command]
pub async fn fs_read_range(
    path: String,
    offset: u64,
    max_bytes: u64,
    project_root: Option<String>,
    scope: State<'_, FsScope>,
) -> Result<FileRange, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        if let Some(root) = project_root.as_deref() {
            scope.check(root)?;
        }
        let path = project_read_path(Path::new(&path), project_root.as_deref())?;
        let (size, buf) = read_range_bytes(&path, offset, max_bytes).map_err(|e| e.to_string())?;
        Ok(FileRange {
            size,
            bytes: BASE64.encode(&buf),
        })
    })
    .await
}

/// Read text from a file, guessing the encoding when it isn't UTF-8 —
/// see [`decode_text`].
#[command]
pub async fn fs_read_text_file(
    path: String,
    local_root: Option<String>,
    scope: State<'_, FsScope>,
) -> Result<String, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        let path = local_resource_path(&scope, &path, local_root.as_deref())?;
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        decode_text(bytes)
    })
    .await
}

/// Resource reads below a project directory may narrow scope and refuse links.
fn local_resource_path(
    scope: &FsScope,
    path: &str,
    local_root: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    let target = Path::new(path);
    if let Some(root) = local_root {
        scope.check(root)?;
        crate::scope::check_project_target(Path::new(root), target)?;
    }
    scope.check(path)?;
    Ok(target.to_path_buf())
}

#[derive(Default)]
pub struct ProjectFileLocks(
    std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, fs::File>>>,
);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "action")]
pub enum ProjectFileLock {
    Probe,
    Acquire { token: String, wait: bool },
    Release { token: String },
}

fn open_project_lock(path: &Path, create: bool) -> std::io::Result<Option<fs::File>> {
    match fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .truncate(false)
        .open(path)
    {
        Ok(file) => Ok(Some(file)),
        Err(error) if !create && error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn try_project_lock(file: &fs::File) -> Result<bool, String> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(error)) => Err(error.to_string()),
    }
}

/// OS locks survive dialog closes and are released automatically on process exit.
/// Keep the file on disk so concurrent callers always lock the same inode.
#[command]
pub async fn fs_project_file_lock(
    path: String,
    local_root: String,
    operation: ProjectFileLock,
    scope: State<'_, FsScope>,
    held: State<'_, ProjectFileLocks>,
) -> Result<bool, String> {
    let scope = scope.inner().clone();
    let held = held.inner().0.clone();
    blocking(move || {
        if let ProjectFileLock::Release { token } = operation {
            held.lock().map_err(|e| e.to_string())?.remove(&token);
            return Ok(true);
        }
        let path = local_resource_path(&scope, &path, Some(&local_root))?;
        match operation {
            ProjectFileLock::Probe => {
                let Some(file) = open_project_lock(&path, false).map_err(|e| e.to_string())? else {
                    return Ok(false);
                };
                Ok(!try_project_lock(&file)?)
            }
            ProjectFileLock::Acquire { token, wait } => {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let file = open_project_lock(&path, true)
                    .map_err(|e| e.to_string())?
                    .ok_or("Could not open project lock")?;
                if wait {
                    file.lock().map_err(|e| e.to_string())?;
                } else if !try_project_lock(&file)? {
                    return Ok(false);
                }
                held.lock().map_err(|e| e.to_string())?.insert(token, file);
                Ok(true)
            }
            ProjectFileLock::Release { .. } => unreachable!(),
        }
    })
    .await
}

#[command]
pub async fn fs_read_local_binary_file(
    path: String,
    local_root: String,
    scope: State<'_, FsScope>,
) -> Result<tauri::ipc::Response, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        let path = local_resource_path(&scope, &path, Some(&local_root))?;
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
}

/// Append UTF-8 text to a file, creating it (and parent dirs) if missing.
#[command]
pub async fn fs_append_text_file(
    path: String,
    content: String,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        use std::io::Write;
        scope.check(&path)?;
        if let Some(parent) = Path::new(&path).parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        file.write_all(content.as_bytes())
            .map_err(|e| e.to_string())
    })
    .await
}

/// Create a directory and all missing parent directories.
#[command]
pub async fn fs_create_dir(path: String, scope: State<'_, FsScope>) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        fs::create_dir_all(&path).map_err(|e| e.to_string())
    })
    .await
}

/// What [`fs_stat`] reports about one path.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub is_dir: bool,
    pub size: u64,
    /// Last modification, in milliseconds since the Unix epoch. `None` where the
    /// filesystem keeps no such time.
    pub modified_ms: Option<u64>,
}

/// One path's kind, size and last modification; `None` when nothing is there.
///
/// Asked per path, by the one card and the one refusal that need it — not carried
/// on every [`FileNode`]: the tree is read whole on every project open, and a
/// metadata call per entry would be paid for two sentences that each concern a
/// single file.
#[command]
pub async fn fs_stat(
    path: String,
    local_root: Option<String>,
    scope: State<'_, FsScope>,
) -> Result<Option<FileStat>, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        let path = local_resource_path(&scope, &path, local_root.as_deref())?;
        let meta = match fs::metadata(path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        Ok(Some(FileStat {
            is_dir: meta.is_dir(),
            size: meta.len(),
            modified_ms,
        }))
    })
    .await
}

/// Check whether a path exists.
#[command]
pub async fn fs_exists(path: String, scope: State<'_, FsScope>) -> Result<bool, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        Ok(Path::new(&path).exists())
    })
    .await
}

/// Remove a directory and all its contents.
#[command]
pub async fn fs_remove_dir(path: String, scope: State<'_, FsScope>) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        fs::remove_dir_all(&path).map_err(|e| e.to_string())
    })
    .await
}

/// Rename / move a file or directory. Missing parent dirs of the target are
/// created so callers can move entities into not-yet-scaffolded folders.
#[command]
pub async fn fs_rename(from: String, to: String, scope: State<'_, FsScope>) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&from)?;
        scope.check(&to)?;
        if let Some(parent) = Path::new(&to).parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&from, &to).map_err(|e| e.to_string())
    })
    .await
}

fn replace_file_at(from: &Path, to: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(from).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Expected a regular source file".to_owned());
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        #[cfg(windows)]
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists || to.exists() => {
            fs::remove_file(to).map_err(|err| err.to_string())?;
            fs::rename(from, to).map_err(|err| err.to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Atomically replace `to` with the staged regular file `from` (creating missing
/// parent directories and overwriting an existing target cleanly on Windows too).
#[command]
pub async fn fs_replace_file(
    from: String,
    to: String,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&from)?;
        scope.check(&to)?;
        replace_file_at(Path::new(&from), Path::new(&to))
    })
    .await
}

/// True when `target` is `base` itself or lives inside it, compared on whole
/// path components after normalization.
///
/// Copying a directory into its own subtree would otherwise recurse forever,
/// writing until the disk fills. The frontend refuses such a drop too, but this
/// is the side that has to hold: `fs_copy` takes two arbitrary paths.
fn is_within(base: &Path, target: &Path) -> bool {
    let b: Vec<_> = base.components().collect();
    let t: Vec<_> = target.components().collect();
    t.len() >= b.len() && t[..b.len()] == b[..]
}

/// Copy a file, or a directory with everything under it. The destination must
/// not already exist — the caller picks a free name (see `resolveCopyTarget` in
/// `src/lib/fs/moveCopy.ts`), so silently merging into or overwriting an
/// existing entry is never what was meant.
#[command]
pub async fn fs_copy(from: String, to: String, scope: State<'_, FsScope>) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&from)?;
        scope.check(&to)?;
        let src = Path::new(&from);
        let dst = Path::new(&to);

        if !src.exists() {
            return Err(format!("Source does not exist: {from}"));
        }
        if dst.exists() {
            return Err(format!("Destination already exists: {to}"));
        }
        if src.is_dir() && is_within(src, dst) {
            return Err("Cannot copy a folder into itself.".to_string());
        }

        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if src.is_dir() {
            copy_dir_all(src, dst)
        } else {
            fs::copy(src, dst).map(|_| ()).map_err(|e| e.to_string())
        }
    })
    .await
}

fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let target = dst.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Remove a single file. Missing files are a no-op so callers can be tolerant.
#[command]
pub async fn fs_remove_file(path: String, scope: State<'_, FsScope>) -> Result<(), String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        let p = Path::new(&path);
        if !p.exists() {
            return Ok(());
        }
        fs::remove_file(p).map_err(|e| e.to_string())
    })
    .await
}

/// List one level of a directory (name + is_dir). Returns [] if path doesn't exist.
#[command]
pub async fn fs_read_dir(path: String, scope: State<'_, FsScope>) -> Result<Vec<FileNode>, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&path)?;
        let p = Path::new(&path);
        if !p.exists() {
            return Ok(vec![]);
        }
        let mut entries: Vec<FileNode> = fs::read_dir(p)
            .map_err(|e| e.to_string())?
            .filter_map(|e| e.ok())
            .map(|e| {
                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                let name = e.file_name().to_string_lossy().to_string();
                let full_path = e.path().to_string_lossy().to_string();
                FileNode {
                    name,
                    path: full_path,
                    is_dir,
                    children: None,
                }
            })
            .collect();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    })
    .await
}

/// Recursively list files under a directory (max depth 5).
#[command]
pub async fn read_dir_recursive(
    dir_path: String,
    scope: State<'_, FsScope>,
) -> Result<Vec<FileNode>, String> {
    let scope = scope.inner().clone();
    blocking(move || {
        scope.check(&dir_path)?;
        read_dir_inner(Path::new(&dir_path), 0)
    })
    .await
}

fn read_dir_inner(path: &Path, depth: u8) -> Result<Vec<FileNode>, String> {
    // Deep enough that freely-organised projects never lose files from the
    // tree, shallow enough to stop a symlink cycle from recursing forever.
    if depth > 12 {
        return Ok(vec![]);
    }

    let mut entries: Vec<FileNode> = fs::read_dir(path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| {
            // skip all hidden files/dirs (dotfiles)
            let name = e.file_name();
            !name.to_string_lossy().starts_with('.')
        })
        .map(|e| {
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let name = e.file_name().to_string_lossy().to_string();
            let full_path = e.path().to_string_lossy().to_string();
            let children = if is_dir {
                read_dir_inner(&e.path(), depth + 1).ok()
            } else {
                None
            };
            FileNode {
                name,
                path: full_path,
                is_dir,
                children,
            }
        })
        .collect();

    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.cmp(&b.name),
    });

    Ok(entries)
}

/// Open a project file with the OS default application — for an .html that is
/// the system browser, which is the whole point (HTML preview's 在浏览器打开).
///
/// Goes through this command rather than the opener plugin's own `openPath`
/// permission: that permission's scope is *static* capability config, while
/// which folders are projects here is decided at runtime by `FsScope`. Calling
/// the plugin from the Rust side keeps the containment check and the open in
/// one place, gated the same way as every other `fs_*` command.
#[command]
pub fn open_with_default_app(
    path: String,
    app: tauri::AppHandle,
    scope: State<'_, FsScope>,
) -> Result<(), String> {
    scope.check(&path)?;
    // Hand the OS its *own* spelling. The frontend normalises every path to
    // forward slashes (see `src/lib/paths.ts`), and with the
    // `shellexecute-on-windows` feature this ends at `ShellExecuteExW` with the
    // string passed through verbatim as `lpFile` — the Windows shell does not
    // parse separators the way the file APIs do, so `D:/书/稿.html` can open
    // the wrong thing or nothing. Rebuilding from `components()` yields the
    // host separator on both platforms and is a no-op on Linux/macOS.
    let native: std::path::PathBuf = Path::new(&path).components().collect();
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(native.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn project_file_lock_blocks_other_handles_until_released() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project.lock");
        assert!(super::open_project_lock(&path, false).unwrap().is_none());
        let owner = super::open_project_lock(&path, true).unwrap().unwrap();
        let contender = super::open_project_lock(&path, false).unwrap().unwrap();
        assert!(super::try_project_lock(&owner).unwrap());
        assert!(!super::try_project_lock(&contender).unwrap());
        drop(owner);
        assert!(super::try_project_lock(&contender).unwrap());
    }

    use super::{
        decode_text, is_within, project_read_path, read_head_bytes, read_range_bytes,
        read_workspace_instructions, valid_category, write_workspace_instructions, MAX_RANGE_BYTES,
        WORKSPACE_INSTRUCTIONS, WORKSPACE_INSTRUCTIONS_LIMIT,
    };
    use std::path::Path;

    #[cfg(unix)]
    #[test]
    fn local_resource_reads_reject_links_to_other_entries_in_the_same_project() {
        use std::{fs, os::unix::fs::symlink};
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let source = root.join("entry");
        fs::create_dir(&source).unwrap();
        let local = source.join("local.txt");
        let link = source.join("linked.txt");
        let other = root.join("other-entry.txt");
        fs::write(&local, "local").unwrap();
        fs::write(&other, "other").unwrap();
        symlink(&other, &link).unwrap();
        let scope = crate::scope::FsScope::new();
        scope.allow(root);
        let scoped_root = root.to_str();
        assert_eq!(
            super::local_resource_path(&scope, local.to_str().unwrap(), scoped_root).unwrap(),
            local
        );
        assert!(super::local_resource_path(&scope, link.to_str().unwrap(), scoped_root).is_err());
        assert!(super::local_resource_path(&scope, link.to_str().unwrap(), None).is_ok());
    }

    #[test]
    fn state_group_sibling_names_follow_the_host_filesystem() {
        for windows in [false, true] {
            for name in ["state-groups.json", "黑裙#1.md"] {
                assert!(super::is_lore_sibling(name, windows), "{name:?}");
            }
            for name in [
                "",
                ".",
                "..",
                "x.txt",
                "../outside.md",
                "/absolute.md",
                "a/b.md",
                "x\0.md",
            ] {
                assert!(!super::is_lore_sibling(name, windows), "{name:?}");
            }
        }
        for name in ["notes:test.md", r"local\notes.md"] {
            assert!(super::is_lore_sibling(name, false), "{name:?}");
            assert!(!super::is_lore_sibling(name, true), "{name:?}");
        }
        for name in [
            r"C:\elsewhere.md",
            "C:relative.md",
            r"\\server\share\file.md",
            r"..\outside.md",
        ] {
            assert!(!super::is_lore_sibling(name, true), "{name:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn state_group_save_preserves_posix_attachment_names() {
        use super::{publish_lore_batch, LoreFileChange};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let scope = crate::scope::FsScope::new();
        scope.allow(root);
        let manifest = "state-groups.json";
        let before = r#"{"version":2,"groups":[]}"#;
        let after =
            r#"{"version":2,"groups":[{"id":"outfit","name":"服装","description":"实际穿着"}]}"#;
        let attachment = "notes:test.md";
        let member = r"evening\look.md";
        let old_member = "---\nfacet: 黑裙\n---\n裙摆";
        let new_member = "---\nfacet: 黑裙\nstateGroup: outfit\n---\n裙摆";
        std::fs::write(root.join(manifest), before).unwrap();
        std::fs::write(root.join(member), old_member).unwrap();
        std::fs::write(root.join(attachment), "notes").unwrap();
        let change = |file: &str, expected: &str, content: Option<&str>| LoreFileChange {
            file: file.to_owned(),
            expected: Some(expected.to_owned()),
            content: content.map(str::to_owned),
            remove: false,
        };
        let roster = [attachment.to_owned(), member.to_owned()];
        assert!(publish_lore_batch(
            root,
            Some(&roster),
            &[
                change(manifest, before, Some(after)),
                change(attachment, "notes", None),
                change(member, old_member, Some(new_member))
            ],
            Some(&scope),
        )
        .unwrap());
        assert_eq!(std::fs::read_to_string(root.join(manifest)).unwrap(), after);
        assert_eq!(
            std::fs::read_to_string(root.join(member)).unwrap(),
            new_member
        );
        assert_eq!(
            std::fs::read_to_string(root.join(attachment)).unwrap(),
            "notes"
        );
    }

    #[test]
    fn state_group_rename_preserves_members_with_the_volumes_case_rules() {
        use super::{publish_lore_batch, LoreFileChange};
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let manifest = "state-groups.json";
        let original = r#"{"version":2,"groups":[{"id":"wardrobe","name":"Old","description":"Currently worn"}]}"#;
        let renamed = original.replace(r#""Old""#, r#""New""#);
        fs::write(root.join(manifest), original).unwrap();

        let mut members = vec![(
            "Red.md",
            "---\nfacet: Scarlet\nstateGroup: wardrobe\n---\nSilk",
        )];
        fs::write(root.join("Red.md"), members[0].1).unwrap();
        if !root.join("red.md").exists() {
            let second = "---\nfacet: Crimson\nstateGroup: wardrobe\n---\nSatin";
            fs::write(root.join("red.md"), second).unwrap();
            members.push(("red.md", second));
        }

        let roster: Vec<_> = members.iter().map(|(name, _)| (*name).to_owned()).collect();
        let mut changes: Vec<_> = members
            .iter()
            .map(|(name, raw)| LoreFileChange {
                file: (*name).to_owned(),
                expected: Some((*raw).to_owned()),
                content: None,
                remove: false,
            })
            .collect();
        changes.push(LoreFileChange {
            file: manifest.to_owned(),
            expected: Some(original.to_owned()),
            content: Some(renamed.clone()),
            remove: false,
        });
        assert!(publish_lore_batch(root, Some(&roster), &changes, None).unwrap());
        assert_eq!(fs::read_to_string(root.join(manifest)).unwrap(), renamed);
        for (name, raw) in members {
            assert_eq!(fs::read_to_string(root.join(name)).unwrap(), raw);
        }
    }

    #[test]
    fn split_publish_failure_restores_every_file_after_removals_creations_and_replacements() {
        use super::{commit_lore_files, StagedLoreFile};
        use std::{collections::BTreeMap, fs, io::Write};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let snapshot = || -> BTreeMap<_, _> {
            fs::read_dir(root)
                .unwrap()
                .map(|entry| {
                    let entry = entry.unwrap();
                    (entry.file_name(), fs::read(entry.path()).unwrap())
                })
                .collect()
        };
        for (file, bytes) in [
            (
                "index.md",
                b"---\r\nname: original\r\n---\r\ncore".as_slice(),
            ),
            (
                "state-groups.json",
                b"{\r\n  \"version\": 2, \"groups\": []\r\n}\r\n",
            ),
            ("keep.md", b"first facet"),
            ("delete.md", &[0xff, 0xfe, b'x', 0]),
            ("notes.md", b"unrelated attachment"),
        ] {
            fs::write(root.join(file), bytes).unwrap();
        }
        let before = snapshot();
        let stage = |file: &str, new: Option<&[u8]>, replace: bool| {
            let copy = |bytes: &[u8]| {
                let mut tmp = tempfile::NamedTempFile::new_in(root).unwrap();
                tmp.write_all(bytes).unwrap();
                tmp
            };
            let path = root.join(file);
            let backup = replace.then(|| copy(&fs::read(&path).unwrap()));
            StagedLoreFile {
                path,
                draft: new.map(copy),
                backup,
            }
        };
        let changes = vec![
            stage(
                "state-groups.json",
                Some(br#"{"version":2,"groups":[],"deleted":["outfit"]}"#),
                true,
            ),
            stage("delete.md", None, true),
            stage("keep.md", Some(b"replacement"), true),
            stage("new.md", Some(b"new facet"), false),
            stage("index.md", Some(b"new core"), true),
            // The absent-file precondition raced with a creator. This rename
            // fails on the real filesystem after all preceding operations.
            stage("notes.md", Some(b"must not overwrite"), false),
        ];
        assert!(commit_lore_files(changes).is_err());
        assert_eq!(snapshot(), before);
    }

    #[test]
    fn split_batch_can_replace_the_whole_facet_set_and_core() {
        use super::{publish_lore_batch, LoreFileChange};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("old.md"), "old facet").unwrap();
        std::fs::write(root.join("index.md"), "old core").unwrap();
        std::fs::write(root.join("notes.md"), "attachment").unwrap();
        let change =
            |file: &str, expected: Option<&str>, content: Option<&str>, remove| LoreFileChange {
                file: file.to_owned(),
                expected: expected.map(str::to_owned),
                content: content.map(str::to_owned),
                remove,
            };
        let changes = [
            change("old.md", Some("old facet"), None, true),
            change("notes.md", Some("attachment"), None, false),
            change("new.md", None, Some("new facet"), false),
            change("index.md", Some("old core"), Some("new core"), false),
        ];
        assert!(publish_lore_batch(
            root,
            Some(&["old.md".into(), "notes.md".into()]),
            &changes,
            None
        )
        .unwrap());
        assert!(!root.join("old.md").exists());
        for (file, content) in [
            ("new.md", "new facet"),
            ("index.md", "new core"),
            ("notes.md", "attachment"),
        ] {
            assert_eq!(std::fs::read_to_string(root.join(file)).unwrap(), content);
        }
    }

    #[test]
    fn split_cannot_remove_a_reserved_file_through_a_case_alias() {
        use super::{publish_lore_batch, LoreFileChange};
        let temp = tempfile::tempdir().unwrap();
        for filename in [
            "index.md",
            "INDEX.md",
            "images.md",
            "IMAGES.md",
            "state-groups.json",
        ] {
            let path = temp.path().join(filename);
            std::fs::write(&path, b"original").unwrap();
            let file = LoreFileChange {
                file: filename.to_owned(),
                expected: Some("original".to_owned()),
                content: None,
                remove: true,
            };
            assert!(publish_lore_batch(temp.path(), None, &[file], None).is_err());
            assert_eq!(std::fs::read(path).unwrap(), b"original");
        }
    }

    #[test]
    fn state_group_publish_serializes_competing_writers_and_preserves_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state-groups.json");
        let publish = |expected: Option<&str>, content: &str| {
            super::publish_lore_batch(
                dir.path(),
                None,
                &[super::LoreFileChange {
                    file: "state-groups.json".to_owned(),
                    expected: expected.map(str::to_owned),
                    content: Some(content.to_owned()),
                    remove: false,
                }],
                None,
            )
            .unwrap()
        };
        assert!(publish(None, "initial"));
        let results = std::thread::scope(|scope| {
            let a = scope.spawn(|| publish(Some("initial"), "one"));
            let b = scope.spawn(|| publish(Some("initial"), "two"));
            [a.join().unwrap(), b.join().unwrap()]
        });
        assert_eq!(results.into_iter().filter(|won| *won).count(), 1);
        assert!(!publish(None, "stale"));
        assert!(!publish(Some("initial"), "stale"));
        let written = std::fs::read_to_string(path).unwrap();
        assert!(written == "one" || written == "two");
    }

    #[test]
    fn state_group_batch_checks_directory_members_and_all_versions_before_writing() {
        use super::{publish_lore_batch, LoreFileChange};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("look.md"), "original").unwrap();
        std::fs::write(root.join("late.md"), "new member").unwrap();
        let change = |file: &str, expected: &str, content: &str| LoreFileChange {
            file: file.to_owned(),
            expected: Some(expected.to_owned()),
            content: Some(content.to_owned()),
            remove: false,
        };
        let changes = [
            change("look.md", "original", "updated"),
            change("late.md", "stale", "wrong"),
        ];
        assert!(!publish_lore_batch(root, Some(&["look.md".to_owned()]), &changes, None).unwrap());
        assert!(!publish_lore_batch(root, None, &changes, None).unwrap());
        assert_eq!(
            std::fs::read_to_string(root.join("look.md")).unwrap(),
            "original"
        );
        let invalid = [
            change("look.md", "original", "updated"),
            change("../parent.md", "", ""),
        ];
        assert!(publish_lore_batch(root, None, &invalid, None).is_err());
        assert_eq!(
            std::fs::read_to_string(root.join("look.md")).unwrap(),
            "original"
        );
        assert!(publish_lore_batch(
            root,
            None,
            &[
                change("look.md", "original", "updated"),
                change("late.md", "new member", "changed")
            ],
            None
        )
        .unwrap());
    }

    #[test]
    fn workspace_instructions_are_created_without_clobbering_and_rewritten_only_if_current() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(WORKSPACE_INSTRUCTIONS);
        assert!(read_workspace_instructions(&path, false).unwrap().is_none());
        write_workspace_instructions(root.path(), None, "rules").unwrap();
        assert!(write_workspace_instructions(root.path(), None, "duplicate").is_err());
        assert!(write_workspace_instructions(root.path(), Some("stale"), "update").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "rules");
        write_workspace_instructions(root.path(), Some("rules"), "new rules").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new rules");
    }

    #[test]
    fn workspace_instructions_truncate_at_a_complete_utf8_character() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(WORKSPACE_INSTRUCTIONS);
        let prefix = "a".repeat(WORKSPACE_INSTRUCTIONS_LIMIT as usize - 1);
        let text = format!("{prefix}中");
        std::fs::write(&path, &text).unwrap();
        let bounded = read_workspace_instructions(&path, false).unwrap().unwrap();
        assert!(bounded.truncated);
        assert_eq!(bounded.content, prefix);
        assert_eq!(
            read_workspace_instructions(&path, true)
                .unwrap()
                .unwrap()
                .content,
            text
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn workspace_instructions_require_exact_posix_spelling_even_on_case_insensitive_volumes() {
        let root = tempfile::tempdir().unwrap();
        let lower = root.path().join("agents.md");
        let exact = root.path().join(WORKSPACE_INSTRUCTIONS);
        std::fs::write(&lower, "rules").unwrap();
        assert!(super::require_exact_workspace_instructions_name(&exact).is_err());
        std::fs::remove_file(&lower).unwrap();
        std::fs::write(&exact, "rules").unwrap();
        assert!(super::require_exact_workspace_instructions_name(&exact).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn workspace_instructions_refuse_symbolic_links_for_reads_and_writes() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("manuscript.md");
        std::fs::write(&target, "original").unwrap();
        let path = root.path().join(WORKSPACE_INSTRUCTIONS);
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert!(read_workspace_instructions(&path, false).is_err());
        assert!(write_workspace_instructions(root.path(), None, "rules").is_err());
        assert!(write_workspace_instructions(root.path(), Some("original"), "update").is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "original");
    }

    /// The whole point of this reader: `size` is the file's real length even
    /// when the bytes handed back are a prefix. A streamed WAV writes a
    /// sentinel where its data length belongs, so that number is the only way
    /// to recover its duration — measuring the prefix instead reports an hour
    /// of audio as half a second, on a card quoting what it will cost.
    #[test]
    fn read_head_reports_the_whole_size_with_a_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.wav");
        std::fs::write(&path, vec![7u8; 5000]).unwrap();

        let (size, head) = read_head_bytes(&path, 100).unwrap();
        assert_eq!(size, 5000);
        assert_eq!(head.len(), 100);
        assert!(head.iter().all(|b| *b == 7));
    }

    #[test]
    fn read_head_stops_at_the_end_of_a_short_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("b.bin");
        std::fs::write(&path, b"abc").unwrap();

        let (size, head) = read_head_bytes(&path, 64 * 1024).unwrap();
        assert_eq!(size, 3);
        assert_eq!(head, b"abc");

        // An empty file is a real answer, not an error — the caller refuses it
        // with a sentence of its own.
        let empty = dir.path().join("c.bin");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(read_head_bytes(&empty, 64 * 1024).unwrap(), (0, vec![]));
    }

    #[test]
    fn read_head_fails_on_a_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_head_bytes(&dir.path().join("nope.wav"), 16).is_err());
    }

    #[test]
    fn read_range_returns_the_slice_and_the_real_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.bin");
        std::fs::write(&path, b"0123456789").unwrap();

        assert_eq!(
            read_range_bytes(&path, 3, 4).unwrap(),
            (10, b"3456".to_vec())
        );
        // Clipped at the end of the file, not an error.
        assert_eq!(
            read_range_bytes(&path, 8, 16).unwrap(),
            (10, b"89".to_vec())
        );
        // At or past the end: an empty slice, still with the size.
        assert_eq!(read_range_bytes(&path, 10, 4).unwrap(), (10, vec![]));
        assert_eq!(read_range_bytes(&path, 99, 4).unwrap(), (10, vec![]));
    }

    #[test]
    fn read_range_is_capped_whatever_the_caller_asks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.bin");
        std::fs::write(&path, vec![7u8; (MAX_RANGE_BYTES + 10) as usize]).unwrap();
        let (size, bytes) = read_range_bytes(&path, 0, u64::MAX).unwrap();
        assert_eq!(size, MAX_RANGE_BYTES + 10);
        assert_eq!(bytes.len() as u64, MAX_RANGE_BYTES);
    }

    #[test]
    fn utf8_passes_through_unchanged() {
        let text = "# 第一章\n\n她说：「走吧。」\n";
        assert_eq!(decode_text(text.as_bytes().to_vec()).unwrap(), text);
    }

    #[test]
    fn utf8_bom_is_stripped() {
        // A surviving U+FEFF prefix would break frontmatter detection — the
        // file would no longer start with `---`.
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("---\ntitle: x\n---\n".as_bytes());
        assert_eq!(decode_text(bytes).unwrap(), "---\ntitle: x\n---\n");
    }

    #[test]
    fn gbk_is_detected_and_decoded() {
        // "第一章：风起" in GBK — decoding it as UTF-8 is what used to error.
        // (encode's third value is *had_errors*, hence the negation.)
        let (gbk, _, had_errors) = encoding_rs::GBK.encode("第一章：风起");
        assert!(!had_errors, "test string must be GBK-encodable");
        assert_eq!(decode_text(gbk.into_owned()).unwrap(), "第一章：风起");
    }

    #[test]
    fn shift_jis_is_detected_and_decoded() {
        // The translate feature's users have Japanese source files.
        let text = "第一章　風の音がした。彼女は振り返った。";
        let (sjis, _, had_errors) = encoding_rs::SHIFT_JIS.encode(text);
        assert!(!had_errors);
        assert_eq!(decode_text(sjis.into_owned()).unwrap(), text);
    }

    #[test]
    fn utf16le_bom_is_decoded() {
        // Notepad's historical "Unicode" default — full of NUL bytes, so this
        // also proves the BOM check runs before the binary check.
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "chapter 一".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_text(bytes).unwrap(), "chapter 一");
    }

    #[test]
    fn utf16be_bom_is_decoded() {
        let mut bytes = vec![0xFE, 0xFF];
        for unit in "第一章".encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        assert_eq!(decode_text(bytes).unwrap(), "第一章");
    }

    #[test]
    fn binary_content_is_refused_not_garbled() {
        // A PNG header: guessing an encoding here would hand the editor
        // garbage that the next save writes back over the image.
        let bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];
        assert!(decode_text(bytes).is_err());
    }

    #[test]
    fn is_within_matches_on_whole_components() {
        let base = Path::new("/project/writing/卷一");
        assert!(is_within(base, base), "a path contains itself");
        assert!(is_within(base, Path::new("/project/writing/卷一/第1章.md")));
        assert!(is_within(
            base,
            Path::new("/project/writing/卷一/子卷/深处")
        ));
        // The prefix-string trap: a sibling that merely starts with the name.
        assert!(!is_within(base, Path::new("/project/writing/卷一-备份")));
        assert!(!is_within(base, Path::new("/project/writing/卷二")));
        assert!(!is_within(base, Path::new("/project/writing")));
    }

    #[test]
    fn accepts_plain_category_names() {
        for name in ["characters", "npcs", "world_2", "side-quests", "a"] {
            assert!(valid_category(name), "{name} should be accepted");
        }
    }

    #[test]
    fn rejects_names_that_are_not_a_single_path_component() {
        // The whole point of the check: a crafted profile.json must not be able
        // to steer directory creation out of .ai-writer/lore.
        for name in ["", "..", ".", "a/b", r"a\b", "../../etc", "C:", "a b", "él"] {
            assert!(!valid_category(name), "{name:?} should be rejected");
        }
    }

    #[test]
    fn rejects_absurdly_long_names() {
        assert!(!valid_category(&"a".repeat(41)));
        assert!(valid_category(&"a".repeat(40)));
    }

    #[test]
    fn requires_an_alphanumeric_first_character() {
        // Matches CATEGORY_ID_RE on the frontend. Accepting these would create a
        // folder that `parseProfile` then drops, leaving a category on disk that
        // the app never shows.
        for name in ["_scratch", "-npcs", "__", "-"] {
            assert!(!valid_category(name), "{name:?} should be rejected");
        }
        assert!(valid_category("npcs_2"));
        assert!(valid_category("side-quests"));
    }
    #[test]
    fn project_reads_reject_other_roots_and_allow_local_assets() {
        let project = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let local = project.path().join("image.png");
        let outside = other.path().join("image.png");
        std::fs::write(&local, b"image").unwrap();
        std::fs::write(&outside, b"image").unwrap();
        let root = project.path().to_str();
        assert_eq!(
            project_read_path(&local, root).unwrap(),
            local.canonicalize().unwrap()
        );
        assert!(project_read_path(&outside, root).is_err());
        assert!(project_read_path(project.path(), root).is_err());
        #[cfg(unix)]
        {
            let link = project.path().join("escape.png");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(project_read_path(&link, root).is_err());
            let good_link = project.path().join("local.png");
            std::os::unix::fs::symlink(&local, &good_link).unwrap();
            assert!(project_read_path(&good_link, root).is_ok());
        }
    }

    #[test]
    fn replace_file_at_overwrites_existing_target_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let staged = dir.path().join("staged.tmp");
        let target = dir.path().join("deck.pptx");
        std::fs::write(&target, b"old-bytes").unwrap();
        std::fs::write(&staged, b"new-bytes").unwrap();
        super::replace_file_at(&staged, &target).unwrap();
        assert!(!staged.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"new-bytes");
    }
}

/// This machine's name, for the knowledge-base sync server's "last written by".
///
/// Sent as `X-Source-Device` on every sync write so the binding picker can say
/// which machine a knowledge base was last touched from. Purely a label —
/// nothing authenticates or authorises on it, which is why an unavailable
/// hostname degrades to an empty string rather than an error: the sync works
/// fine without one, it just says "unknown".
///
/// The hostname is what the author already recognises ("MacBook-Pro"), and it
/// is the same value on every project on this machine, which is what makes it
/// useful for telling machines apart.
#[command]
pub fn device_label() -> String {
    gethostname::gethostname().to_string_lossy().to_string()
}
