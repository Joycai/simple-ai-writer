//! Writing the config file back, without destroying it.
//!
//! The admin console edits the same file an operator edits by hand, which makes
//! exactly one thing non-negotiable: **their comments and ordering survive.** A
//! config file's comments are where the reasoning lives — why this bind address,
//! why this limit was raised — and a console that serialized its own struct over
//! the top would delete all of it on the first save. Nobody edits a file by hand
//! twice after that happens.
//!
//! So edits go through `toml_edit`'s document model, which keeps every byte it
//! was not asked to change. Keys the console does not know about are left
//! untouched for the same reason: an operator may be running a newer file than
//! this binary understands, and silently dropping the parts it cannot parse is
//! the worst way to find that out.

use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, RwLock};

use toml_edit::{DocumentMut, Item, Table, Value};

use crate::config::{random_hex, Config, TokenEntry};

pub type Result<T> = std::result::Result<T, String>;

/// One setting the console may change, as `("server.bind", value)`.
pub enum Setting {
    Str(&'static str, String),
    Int(&'static str, i64),
    Bool(&'static str, bool),
}

impl Setting {
    fn key(&self) -> &'static str {
        match self {
            Setting::Str(k, _) | Setting::Int(k, _) | Setting::Bool(k, _) => k,
        }
    }

    fn value(&self) -> Value {
        match self {
            Setting::Str(_, v) => Value::from(v.clone()),
            Setting::Int(_, v) => Value::from(*v),
            Setting::Bool(_, v) => Value::from(*v),
        }
    }
}

fn read(path: &Path) -> Result<DocumentMut> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("读不到配置文件 {}：{e}", path.display()))?;
    text.parse::<DocumentMut>()
        .map_err(|_| "配置文件不是合法的 TOML".to_owned())
}

// The tray can outlive a server instance and its in-flight workers. One
// process-wide writer lock covers both, while normal config reads continue.
static WRITER: Mutex<()> = Mutex::new(());

/// The admin page shows the disk text and effective values side by side.
/// Capture both on the same side of an edit without locking API readers.
pub(crate) fn snapshot(live: &RwLock<Config>) -> Result<(Config, String)> {
    let _writer = WRITER.lock().map_err(|_| "配置写入已停止，请重启服务")?;
    let config = live.read().map_err(|_| "配置不可用")?.clone();
    let text = std::fs::read_to_string(&config.file_path).unwrap_or_default();
    Ok((config, text))
}

fn update(
    live: &RwLock<Config>,
    edit: impl FnOnce(&mut DocumentMut) -> Result<bool>,
) -> Result<bool> {
    update_with(live, edit, commit)
}

fn update_with(
    live: &RwLock<Config>,
    edit: impl FnOnce(&mut DocumentMut) -> Result<bool>,
    persist: impl FnOnce(&Path, &str) -> Result<()>,
) -> Result<bool> {
    let _writer = WRITER.lock().map_err(|_| "配置写入已停止，请重启服务")?;
    let (path, origin) = {
        let config = live.read().map_err(|_| "配置不可用")?;
        (config.file_path.clone(), config.file_origin)
    };
    let mut doc = read(&path)?;
    if !edit(&mut doc)? {
        return Ok(false);
    }
    let text = doc.to_string();
    let next = Config::edited(path.clone(), origin, &text)?;
    persist(&path, &text)?;
    // No fallible reload or await after rename.
    *live.write().unwrap_or_else(|e| e.into_inner()) = next;
    Ok(true)
}

fn commit(path: &Path, text: &str) -> Result<()> {
    let tmp = path.with_file_name(format!(".config-{}.tmp", random_hex(12)));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|e| format!("写不了 {}：{e}", tmp.display()))?;
    let written = file
        .write_all(text.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file); // Close our handle before replacing the destination on Windows.
    written
        .and_then(|()| std::fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("保存不了 {}：{e}", path.display())
        })
}

/// Ensure `[section]` exists and hand back a mutable reference to it.
fn section<'a>(doc: &'a mut DocumentMut, name: &str) -> Result<&'a mut Table> {
    if !doc.contains_key(name) {
        let mut table = Table::new();
        // Not implicit: an operator opening the file should see `[admin]`
        // written out, not a dotted key they then have to reason about.
        table.set_implicit(false);
        doc.insert(name, Item::Table(table));
    }
    doc[name]
        .as_table_mut()
        .ok_or_else(|| format!("配置项 {name} 不是表"))
}

/// Replace one key's value, keeping everything written around it.
///
/// `Table::insert` on an existing key replaces the whole key-value *including
/// its decor* — and in a TOML file "decor" is where the comments live. The
/// comment explaining why `max_entry_mb` was raised sits in the decor attached
/// to that key, so inserting over it silently deletes the operator's note about
/// the very line they are changing. Editing the value in place leaves the key
/// (and the comment above it) untouched, and carrying the old value's own decor
/// across keeps a trailing `# …` on the same line.
fn set_value(table: &mut Table, key: &str, value: Value) {
    if let Some(item) = table.get_mut(key) {
        if let Some(existing) = item.as_value() {
            let decor = existing.decor().clone();
            let mut fresh = value;
            *fresh.decor_mut() = decor;
            *item = Item::Value(fresh);
            return;
        }
    }
    table.insert(key, Item::Value(value));
}

/// The tray asks before draining the server and copying files. A directory
/// change from the console in that interval invalidates that confirmation.
/// Compare under the same writer lock as the comment-preserving publication.
pub fn switch_data_dir(confirmed: Config, path: String) -> Result<Config> {
    let expected = confirmed.server.data_dir.clone();
    let file = confirmed.file_path.clone();
    let origin = confirmed.file_origin;
    let live = RwLock::new(confirmed);
    update(&live, |doc| {
        let latest = Config::edited(file, origin, &doc.to_string())?;
        if latest.source_of("server.data_dir") == crate::config::Source::Env
            || latest.server.data_dir != expected
        {
            return Err("数据目录配置已变化，请重新选择。".into());
        }
        set_value(section(doc, "server")?, "data_dir", Value::from(path));
        Ok(true)
    })?;
    Ok(live.into_inner().unwrap_or_else(|e| e.into_inner()))
}

/// Apply a batch of settings in one save.
///
/// Batched because a save from the console is one user action: applying half of
/// it and failing on the rest would leave the file in a state the operator never
/// asked for and cannot see.
pub fn apply(live: &RwLock<Config>, settings: &[Setting]) -> Result<()> {
    update(live, |doc| {
        for setting in settings {
            let (table_name, key) = setting
                .key()
                .split_once('.')
                .ok_or_else(|| format!("不认识的配置项 {:?}", setting.key()))?;
            let table = section(doc, table_name)?;
            set_value(table, key, setting.value());
        }
        Ok(true)
    })
    .map(|_| ())
}

/// Append a `[[tokens]]` entry.
pub fn add_token(live: &RwLock<Config>, name: &str, value: &str, created_at_ms: u64) -> Result<()> {
    update(live, |doc| {
        let array = doc
            .entry("tokens")
            .or_insert_with(|| Item::ArrayOfTables(Default::default()))
            .as_array_of_tables_mut()
            .ok_or_else(|| "配置文件里的 tokens 不是 [[tokens]] 数组".to_string())?;
        let mut table = Table::new();
        table.insert("name", Item::Value(Value::from(name)));
        table.insert("value", Item::Value(Value::from(value)));
        table.insert(
            "created_at_ms",
            Item::Value(Value::from(created_at_ms as i64)),
        );
        array.push(table);
        Ok(true)
    })
    .map(|_| ())
}

/// Remove the `[[tokens]]` entry whose value hashes to `id`.
///
/// Matched by the derived id rather than by index: the console's list and the
/// file can be out of step by any hand edit in between, and deleting "the third
/// one" would then delete the wrong credential.
pub fn remove_token(live: &RwLock<Config>, id: &str) -> Result<bool> {
    update(live, |doc| {
        let Some(array) = doc
            .get_mut("tokens")
            .and_then(|i| i.as_array_of_tables_mut())
        else {
            return Ok(false);
        };
        let before = array.len();
        array.retain(|table| {
            table
                .get("value")
                .and_then(|v| v.as_str())
                .map(|value| TokenEntry::derive_id(value) != id)
                .unwrap_or(true)
        });
        Ok(array.len() != before)
    })
}

/// Rename a `[[tokens]]` entry.
pub fn rename_token(live: &RwLock<Config>, id: &str, name: &str) -> Result<bool> {
    update(live, |doc| {
        let Some(array) = doc
            .get_mut("tokens")
            .and_then(|i| i.as_array_of_tables_mut())
        else {
            return Ok(false);
        };
        let mut hit = false;
        for table in array.iter_mut() {
            let matches = table
                .get("value")
                .and_then(|v| v.as_str())
                .map(|value| TokenEntry::derive_id(value) == id)
                .unwrap_or(false);
            if matches {
                table.insert("name", Item::Value(Value::from(name)));
                hit = true;
            }
        }
        Ok(hit)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"# 这行注释必须活下来
[server]
# 为什么是 0.0.0.0：家里的另外两台机器要连
bind = "0.0.0.0:8787"

# 调大过一次：白鹿书院那个条目带了 40 张图
max_entry_mb = 64            # 反代那边也改了
allow_anonymous = false

[[tokens]]
name = "书房 iMac"
value = "aiw_abcdefghijklmnop"
"#;

    fn sample_file() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("aiw-kb.toml");
        std::fs::write(&path, SAMPLE).unwrap();
        (dir, path)
    }

    fn live(path: &Path) -> RwLock<Config> {
        RwLock::new(Config::edited(path.into(), crate::config::PathOrigin::Cli, SAMPLE).unwrap())
    }

    #[test]
    fn tray_switch_rejects_a_changed_source_and_keeps_unrelated_updates() {
        let (_dir, path) = sample_file();
        let config = live(&path);
        let confirmed = config.read().unwrap().clone();
        apply(&config, &[Setting::Int("server.max_entry_mb", 12)]).unwrap();
        let next = switch_data_dir(confirmed.clone(), "new-dir".into()).unwrap();
        assert_eq!(next.server.max_entry_mb, 12);
        assert_eq!(next.server.data_dir, Path::new("new-dir"));
        let after = std::fs::read_to_string(&path).unwrap();
        assert!(after.contains("这行注释必须活下来"));
        assert!(switch_data_dir(confirmed, "stale-dir".into()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), after);
    }

    #[test]
    fn concurrent_changes_read_the_last_commit_and_publish_together() {
        let (_dir, path) = sample_file();
        let config = live(&path);
        let start = std::sync::Barrier::new(3);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                apply(&config, &[Setting::Int("server.max_entry_mb", 128)]).unwrap();
            });
            scope.spawn(|| {
                start.wait();
                add_token(&config, "added", "aiw_new_device_1234", 42).unwrap();
            });
            start.wait();
        });
        let (state, text) = snapshot(&config).unwrap();
        assert!(text.contains("max_entry_mb = 128") && text.contains("aiw_new_device_1234"));
        assert_eq!(state.server.max_entry_mb, 128);
        assert!(state.tokens.iter().any(|token| token.name == "added"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o077,
                0
            );
        }
    }

    #[test]
    fn invalid_candidate_keeps_disk_and_live_config_and_allows_retry() {
        let (_dir, path) = sample_file();
        let config = live(&path);
        let id = TokenEntry::derive_id("aiw_abcdefghijklmnop");
        assert!(remove_token(&config, &id).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), SAMPLE);
        assert_eq!(config.read().unwrap().tokens.len(), 1);
        assert!(rename_token(&config, &id, "new name").unwrap());
        assert_eq!(config.read().unwrap().tokens[0].name, "new name");
    }

    #[test]
    fn failed_commit_does_not_publish_and_retry_uses_original_file() {
        let (_dir, path) = sample_file();
        let config = live(&path);
        let result = update_with(
            &config,
            |doc| {
                set_value(
                    section(doc, "server")?,
                    "max_entry_mb",
                    Value::from(128_i64),
                );
                Ok(true)
            },
            |_, _| Err("disk full".into()),
        );
        assert_eq!(result.unwrap_err(), "disk full");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), SAMPLE);
        assert_eq!(config.read().unwrap().server.max_entry_mb, 64);
        apply(&config, &[Setting::Int("server.max_entry_mb", 80)]).unwrap();
        assert_eq!(config.read().unwrap().server.max_entry_mb, 80);
    }

    #[test]
    fn failed_replace_removes_own_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("directory");
        std::fs::create_dir(&target).unwrap();
        assert!(commit(&target, SAMPLE).is_err());
        assert!(target.is_dir());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn keeps_comments_and_untouched_keys() {
        let (_dir, path) = sample_file();
        apply(&live(&path), &[Setting::Int("server.max_entry_mb", 128)]).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("# 这行注释必须活下来"));
        assert!(text.contains("# 为什么是 0.0.0.0：家里的另外两台机器要连"));
        assert!(text.contains("bind = \"0.0.0.0:8787\""));
        assert!(text.contains("max_entry_mb = 128"));
        // The two that a plain `insert` silently eats: the comment above the key
        // being changed, and the one trailing it on the same line. Both explain
        // *this* setting, so losing them on the one save that touches it is the
        // worst possible time to lose them.
        assert!(
            text.contains("# 调大过一次：白鹿书院那个条目带了 40 张图"),
            "the comment above the edited key was deleted:\n{text}"
        );
        assert!(
            text.contains("# 反代那边也改了"),
            "the trailing comment on the edited line was deleted:\n{text}"
        );
    }

    #[test]
    fn a_bool_keeps_its_comment_too() {
        let (_dir, path) = sample_file();
        apply(
            &live(&path),
            &[Setting::Bool("server.allow_anonymous", true)],
        )
        .unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("allow_anonymous = true"));
        assert!(text.contains("# 调大过一次"), "{text}");
    }

    #[test]
    fn creates_a_missing_section() {
        let (_dir, path) = sample_file();
        apply(
            &live(&path),
            &[
                Setting::Str("admin.username", "admin".into()),
                Setting::Str("admin.password", "hunter2".into()),
            ],
        )
        .unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("[admin]"));
        assert!(text.contains("password = \"hunter2\""));
    }

    #[test]
    fn adds_and_removes_tokens_by_derived_id() {
        let (_dir, path) = sample_file();
        add_token(&live(&path), "阳台的 iPad", "aiw_zzzzzzzzzzzzzzzz", 1000).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("阳台的 iPad"));

        let id = TokenEntry::derive_id("aiw_abcdefghijklmnop");
        assert!(remove_token(&live(&path), &id).unwrap());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("书房 iMac"));
        assert!(text.contains("阳台的 iPad"), "the other one survives");

        assert!(
            !remove_token(&live(&path), "0123456789ab").unwrap(),
            "an unknown id is a no-op, not an error"
        );
    }

    #[test]
    fn renames_a_token_without_touching_its_value() {
        let (_dir, path) = sample_file();
        let id = TokenEntry::derive_id("aiw_abcdefghijklmnop");
        assert!(rename_token(&live(&path), &id, "客厅 iMac").unwrap());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("客厅 iMac"));
        assert!(text.contains("value = \"aiw_abcdefghijklmnop\""));
    }

    #[test]
    fn refuses_a_file_that_is_not_toml() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("broken.toml");
        std::fs::write(&path, "[server\nbind =").unwrap();
        let err = apply(&live(&path), &[Setting::Int("server.max_entry_mb", 1)]).unwrap_err();
        assert!(err.contains("合法的 TOML"), "{err}");
    }
}
