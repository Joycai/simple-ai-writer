use super::*;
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
}
