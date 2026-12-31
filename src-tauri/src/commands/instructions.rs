use super::*;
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

#[cfg(test)]
mod tests {
    use super::*;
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
}
