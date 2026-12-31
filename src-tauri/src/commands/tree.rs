use super::*;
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

#[cfg(test)]
mod tests {
    use super::is_within;
    use std::path::Path;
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
}
