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

pub(crate) mod instructions;
pub(crate) mod locks;
pub(crate) mod lore;
mod text;
pub(crate) mod tree;
pub(crate) use text::decode_text;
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
    use super::{
        project_read_path, read_head_bytes, read_range_bytes, valid_category, MAX_RANGE_BYTES,
    };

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
