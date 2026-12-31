use super::*;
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

#[cfg(test)]
mod tests {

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
}
