//! Tray data-directory selection. All functions can block, even the metadata
//! checks on a disconnected network drive. Keep them off the event loop.
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug)]
pub(crate) struct Selection {
    source: Option<PathBuf>,
    target: PathBuf,
    pub old_has_data: bool,
    pub target_clean: bool,
}

fn same_directory(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn has_entries(path: &Path) -> io::Result<bool> {
    Ok(fs::read_dir(path)?.next().transpose()?.is_some())
}

impl Selection {
    pub(crate) fn inspect(current: &Path, picked: &Path) -> io::Result<Self> {
        let target = fs::canonicalize(picked)?;
        let source = match fs::canonicalize(current) {
            Ok(path) => Some(path),
            Err(e) if e.kind() == io::ErrorKind::NotFound && !current.try_exists()? => None,
            Err(e) => return Err(e),
        };
        if let Some(root) = source.as_ref() {
            if target.ancestors().any(|p| same_directory(p, root)) {
                return Err(io::Error::other(
                    "请选择原数据目录以外的目录，不能使用其子目录。",
                ));
            }
        }
        let old_has_data = source
            .as_deref()
            .map(has_entries)
            .transpose()?
            .unwrap_or(false);
        let target_clean = !has_entries(&target)?;
        Ok(Self {
            source,
            target,
            old_has_data,
            target_clean,
        })
    }

    /// Resolve the user's original paths again after shutdown, before any
    /// writes. Never start a copy into a directory that has acquired content.
    pub(crate) fn prepare(
        self,
        current: &Path,
        picked: &Path,
        migrate: bool,
        cancel: &AtomicBool,
    ) -> io::Result<()> {
        check_cancel(cancel)?;
        let now = Self::inspect(current, picked)?;
        if self.source != now.source
            || self.target != now.target
            || self.target_clean != now.target_clean
        {
            return Err(io::Error::other("目录已变化，请重新选择。"));
        }
        if migrate {
            if !now.target_clean {
                return Err(io::Error::other("目标目录已有内容，无法搬运。"));
            }
            let src = now
                .source
                .ok_or_else(|| io::Error::other("找不到原数据目录。"))?;
            copy_tree(&src, &now.target, cancel, &mut [0u8; 65536])?;
        } else if !self.old_has_data && now.old_has_data {
            return Err(io::Error::other("原数据目录出现新内容，请重新确认。"));
        }
        if fs::canonicalize(picked)? != now.target {
            return Err(io::Error::other("目标目录已变化，请重新选择。"));
        }
        check_cancel(cancel)
    }
}

fn check_cancel(cancel: &AtomicBool) -> io::Result<()> {
    if cancel.load(Ordering::Acquire) {
        return Err(io::Error::other("已取消搬运。"));
    }
    Ok(())
}

fn copy_tree(src: &Path, dst: &Path, cancel: &AtomicBool, buffer: &mut [u8]) -> io::Result<()> {
    let mut pending = vec![(src.to_path_buf(), dst.to_path_buf())];
    while let Some((src, dst)) = pending.pop() {
        check_cancel(cancel)?;
        for entry in fs::read_dir(src)? {
            check_cancel(cancel)?;
            let entry = entry?;
            let target = dst.join(entry.file_name());
            let source = entry.path();
            let meta = fs::symlink_metadata(&source)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
                if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(io::Error::other("原数据目录中存在重解析点，已中止搬运。"));
                }
            }
            if meta.is_dir() {
                fs::create_dir(&target)?;
                pending.push((source, target));
            } else if meta.is_file() {
                let mut input = fs::File::open(&source)?;
                let mut out = fs::File::create_new(&target)?;
                loop {
                    check_cancel(cancel)?;
                    let n = input.read(buffer)?;
                    if n == 0 {
                        break;
                    }
                    out.write_all(&buffer[..n])?;
                }
                // Duplicate payload resolution chooses the newest file.
                out.set_modified(meta.modified()?)?;
                out.sync_all()?;
                out.set_permissions(meta.permissions())?;
            } else {
                return Err(io::Error::other(
                    "原数据目录包含链接或特殊文件，已中止搬运。",
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_preserves_source_and_contents() {
        let src = tempfile::tempdir().unwrap();
        let dst = tempfile::tempdir().unwrap();
        fs::create_dir_all(src.path().join("kbs/k1/entries")).unwrap();
        fs::write(src.path().join("kbs/k1/meta.json"), b"{}").unwrap();
        fs::write(src.path().join("audit.log"), vec![1; 128000]).unwrap();
        let mtime = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        fs::OpenOptions::new()
            .write(true)
            .open(src.path().join("audit.log"))
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let plan = Selection::inspect(src.path(), dst.path()).unwrap();
        assert!(plan.old_has_data && plan.target_clean);
        plan.prepare(src.path(), dst.path(), true, &AtomicBool::new(false))
            .unwrap();
        for root in [src.path(), dst.path()] {
            assert_eq!(fs::read(root.join("kbs/k1/meta.json")).unwrap(), b"{}");
            assert!(root.join("kbs/k1/entries").is_dir());
            assert_eq!(
                fs::metadata(root.join("audit.log"))
                    .unwrap()
                    .modified()
                    .unwrap(),
                mtime
            );
            assert_eq!(fs::read(root.join("audit.log")).unwrap(), vec![1; 128000]);
        }
    }

    #[test]
    fn rejects_self_descendants_and_normalized_aliases() {
        let src = tempfile::tempdir().unwrap();
        let child = src.path().join("child");
        fs::create_dir(&child).unwrap();
        for dst in [
            src.path().to_path_buf(),
            child.clone(),
            child.join(".."),
            child.join("../child"),
        ] {
            assert!(Selection::inspect(src.path(), &dst).is_err());
        }
    }

    #[test]
    fn changed_target_and_cancellation_never_overwrite() {
        let src = tempfile::tempdir().unwrap();
        let dst = tempfile::tempdir().unwrap();
        let (a, b) = (src.path(), dst.path());
        fs::write(a.join("file"), b"source").unwrap();
        let selection = || Selection::inspect(a, b).unwrap();
        let cancelled = AtomicBool::new(true);
        assert!(selection().prepare(a, b, true, &cancelled).is_err());
        assert!(!has_entries(b).unwrap());
        let pending = selection();
        fs::write(b.join("file"), b"target").unwrap();
        let ready = AtomicBool::new(false);
        assert!(pending.prepare(a, b, true, &ready).is_err());
        assert!(selection().prepare(a, b, true, &ready).is_err());
        assert!(copy_tree(a, b, &ready, &mut [0; 512]).is_err());
        assert_eq!(fs::read(b.join("file")).unwrap(), b"target");
        selection().prepare(a, b, false, &ready).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_link_into_source_and_links_inside_it() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let (a, b) = (root.path().join("src"), root.path().join("dst"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        symlink(&a, root.path().join("alias")).unwrap();
        assert!(Selection::inspect(&a, &root.path().join("alias")).is_err());
        symlink(&b, a.join("cycle")).unwrap();
        let plan = Selection::inspect(&a, &b).unwrap();
        assert!(plan.prepare(&a, &b, true, &AtomicBool::new(false)).is_err());
    }
}
