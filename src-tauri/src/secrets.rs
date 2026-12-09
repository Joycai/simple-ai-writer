//! API-key storage backed by the OS credential manager
//! (Windows Credential Manager / macOS Keychain / Linux Secret Service).
//!
//! Replaces both the earlier stronghold vault (whose Rust actor deadlocked on
//! some macOS setups) and the interim plaintext SQLite storage.
//!
//! The IPC surface is the same everywhere — save/load/delete one secret by id —
//! but the storage shape is not: macOS folds *every* secret into a single
//! keychain item, the other platforms keep one credential per id. Both `store`
//! modules below carry the reasoning for their own half.

use crate::blocking::blocking;
use keyring::Entry;
use tauri::command;

/// Service name under which all provider keys are registered.
#[cfg(not(feature = "app-store"))]
const SERVICE: &str = "com.simple-ai-writer.app";
#[cfg(feature = "app-store")]
const SERVICE: &str = "com.simple-ai-writer.app.appstore";

/// Reject provider ids that can't name a credential, before any platform call.
///
/// Every command runs this first, and it deliberately touches nothing outside
/// this file so it stays unit-testable: as of keyring 4, `Entry::new` lazily
/// initialises the platform credential store on first use, which on a headless
/// Linux CI runner means dialling a Secret Service that isn't running. Argument
/// validation is ours to test; reachability of the user's keychain is not — and
/// an id rejected here must produce the same error either way.
fn validate_provider_id(provider_id: &str) -> Result<(), String> {
    if provider_id.is_empty() {
        return Err("provider_id must not be empty".into());
    }
    // The macOS bundle lives under a reserved account name in the same service.
    // Provider ids are nanoids and the two other callers prefix theirs
    // (`kbsync:` / `cfgpwd:`), so nothing can reach this by accident — but an
    // id that collided would overwrite the item holding every other secret,
    // which is worth an enforced invariant rather than an argument.
    #[cfg(target_os = "macos")]
    if provider_id == store::BUNDLE_ACCOUNT {
        return Err(format!(
            "provider_id must not be {:?}",
            store::BUNDLE_ACCOUNT
        ));
    }
    Ok(())
}

fn entry(account: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, account).map_err(|e| e.to_string())
}

// Keychain work runs on the blocking pool (`crate::blocking`), never on an
// async-runtime worker: one call can block for as long as it takes the author
// to answer a macOS Keychain dialog, and the one-time migration below answers
// a whole row of them.

/// Save (or overwrite) the API key for a provider.
#[command]
pub async fn secret_save(provider_id: String, api_key: String) -> Result<(), String> {
    if api_key.starts_with(crate::vertex::SECRET_PREFIX) {
        return Err("Reserved credential format".into());
    }
    save(&provider_id, &api_key).await
}

/// Load the API key for a provider. Returns `None` when no key is stored.
#[command]
pub async fn secret_load(provider_id: String) -> Result<Option<String>, String> {
    Ok(load(&provider_id)
        .await?
        .filter(|key| !key.starts_with(crate::vertex::SECRET_PREFIX)))
}

/// Delete the API key for a provider. Missing entries are a no-op.
#[command]
pub async fn secret_delete(provider_id: String) -> Result<(), String> {
    validate_provider_id(&provider_id)?;
    let id = provider_id.clone();
    blocking(move || store::delete(&provider_id)).await?;
    crate::vertex::invalidate(&id);
    Ok(())
}

pub(crate) async fn save(provider_id: &str, secret: &str) -> Result<(), String> {
    validate_provider_id(provider_id)?;
    let id = provider_id.to_owned();
    let secret = secret.to_owned();
    blocking(move || store::save(&id, &secret)).await
}

pub(crate) async fn load(provider_id: &str) -> Result<Option<String>, String> {
    validate_provider_id(provider_id)?;
    let id = provider_id.to_owned();
    blocking(move || store::load(&id)).await
}

/// What a wholesale wipe managed to remove.
///
/// A count rather than `()` because the caller has to *decide* on it: the
/// frontend wipes `config.db` only when `failed` is zero, since those rows are
/// the only record of which keyring accounts exist. Dropping them over a
/// keyring that refused would strand every secret it still holds under a name
/// nothing can reproduce.
#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretWipe {
    /// Secrets actually removed.
    pub removed: usize,
    /// Secrets the platform store refused to delete. A missing entry is not one
    /// of these — "already gone" is the outcome that was asked for.
    pub failed: usize,
}

/// Delete every secret this app stores. Behind 设置 → 数据维护 → 重置应用配置.
///
/// `provider_ids` is what the frontend can *name* — the provider rows, the sync
/// server's token, any backup password it knows about. That list is the whole
/// scope on Windows and Linux, where each secret is its own credential and
/// nothing here can enumerate them; on macOS every secret is folded into one
/// keychain item, so the item is cleared outright and the argument is a floor
/// rather than the list. The asymmetry is the storage shape's, not a policy —
/// see the two `store` modules.
#[command]
pub async fn secret_clear_all(provider_ids: Vec<String>) -> Result<SecretWipe, String> {
    let result = blocking(move || store::clear_all(&provider_ids)).await?;
    crate::vertex::clear_tokens();
    Ok(result)
}

/// One credential per id.
///
/// The shape every platform used before macOS grew a bundle, and still the
/// right one here: the Windows Credential Manager never prompts for a
/// credential its own user owns (and caps one credential's blob at 2560 bytes,
/// which a dozen API keys would overrun), and the Secret Service unlocks a
/// whole collection at a time rather than an item at a time. Neither has
/// anything to gain from a bundle and Windows has something to lose.
#[cfg(not(target_os = "macos"))]
mod store {
    use super::{entry, validate_provider_id, SecretWipe};

    pub fn save(provider_id: &str, api_key: &str) -> Result<(), String> {
        entry(provider_id)?
            .set_password(api_key)
            .map_err(|e| e.to_string())
    }

    pub fn load(provider_id: &str) -> Result<Option<String>, String> {
        match entry(provider_id)?.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn delete(provider_id: &str) -> Result<(), String> {
        match entry(provider_id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Delete each named credential, and report rather than stop.
    ///
    /// One store failure must not hide the rest: a Secret Service that refuses
    /// one item will usually refuse them all, and the caller needs the *count*
    /// to decide whether the wipe may continue — so every id is attempted and
    /// the tally comes back whole.
    pub fn clear_all(provider_ids: &[String]) -> Result<SecretWipe, String> {
        let mut wipe = SecretWipe::default();
        for id in provider_ids {
            if validate_provider_id(id).is_err() {
                continue;
            }
            match entry(id).and_then(|e| match e.delete_credential() {
                Ok(()) => Ok(true),
                // Nothing stored under that id — the asked-for outcome, not a
                // failure, and not something that was removed either.
                Err(keyring::Error::NoEntry) => Ok(false),
                Err(e) => Err(e.to_string()),
            }) {
                Ok(true) => wipe.removed += 1,
                Ok(false) => {}
                Err(e) => {
                    eprintln!("[secrets] could not delete {id:?}: {e}");
                    wipe.failed += 1;
                }
            }
        }
        Ok(wipe)
    }
}

/// Every secret in **one** keychain item.
///
/// keyring's macOS backend writes into the file-based login keychain, where
/// each item carries its own ACL and the trust that ACL records is the
/// requesting binary's *code-signing identity*. This app ships ad-hoc
/// (linker-signed, `TeamIdentifier=not set`), so that identity is a hash of the
/// binary and changes with every build: after every update macOS re-asks for
/// the login password, once per item, and "始终允许" only ever covers the one
/// item the dialog was about. With a credential per provider that was one
/// dialog per configured provider — 18 on the author's machine, on every
/// update. One item makes it one dialog.
///
/// Signing the app with a stable Developer ID would remove the dialogs
/// altogether (the ACL would then record a requirement naming the bundle id and
/// the team, which survives a rebuild); this is the half that costs nothing and
/// also shrinks the *first* prompt after such a switch to a single item.
#[cfg(target_os = "macos")]
mod store {
    use std::collections::{BTreeMap, HashMap};
    use std::sync::Mutex;

    use super::{entry, validate_provider_id, SecretWipe, SERVICE};

    /// Account name of the one item that holds them all.
    pub(super) const BUNDLE_ACCOUNT: &str = "all-secrets";

    /// id → secret. Ordered so the stored JSON doesn't churn between writes.
    type Bundle = BTreeMap<String, String>;

    /// Serialises this process's access to the one item, and carries whether the
    /// pre-bundle items have been folded in yet.
    ///
    /// Every write is a read-modify-write of one shared blob, so two of them at
    /// once — several sub-agents resolving their keys in parallel, say — could
    /// otherwise lose one. Holding the same lock across the migration is what
    /// makes it happen exactly once even under that concurrency.
    static ACCESS: Mutex<bool> = Mutex::new(false);

    fn read_bundle() -> Result<Bundle, String> {
        match entry(BUNDLE_ACCOUNT)?.get_password() {
            Ok(json) => serde_json::from_str(&json).map_err(|e| {
                // Deliberately an error rather than an empty bundle: treating
                // unreadable JSON as "no secrets" would let the next save
                // overwrite every key the author has.
                format!("the keychain item holding the API keys is not valid JSON: {e}")
            }),
            Err(keyring::Error::NoEntry) => Ok(Bundle::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write_bundle(bundle: &Bundle) -> Result<(), String> {
        let entry = entry(BUNDLE_ACCOUNT)?;
        if bundle.is_empty() {
            // An empty JSON object would be a keychain item holding nothing;
            // removing it keeps "no secrets stored" looking the same as it does
            // on a fresh install.
            return match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(e.to_string()),
            };
        }
        let json = serde_json::to_string(bundle).map_err(|e| e.to_string())?;
        entry.set_password(&json).map_err(|e| e.to_string())
    }

    /// Read the bundle, folding the pre-bundle items in on the first call.
    ///
    /// A migration that can't read an item (the author dismissed its dialog)
    /// leaves that item where it is and reports the rest — it runs again on the
    /// next launch. Failing the caller instead would make an unreadable
    /// leftover break every key the author *can* read.
    fn with_bundle<T>(work: impl FnOnce(&mut Bundle) -> Result<T, String>) -> Result<T, String> {
        // The guarded value is a bool, so a panic elsewhere has nothing to
        // corrupt — recovering beats poisoning every later call.
        let mut migrated = ACCESS.lock().unwrap_or_else(|e| e.into_inner());
        let mut bundle = read_bundle()?;
        if !*migrated {
            *migrated = true;
            if let Err(e) = migrate_into(&mut bundle) {
                eprintln!("[secrets] could not fold the pre-bundle keychain items in: {e}");
            }
        }
        work(&mut bundle)
    }

    /// Move every remaining per-provider item into `bundle` and delete it.
    ///
    /// `Entry::search` only loads attributes, so enumerating is silent; it is
    /// reading each item's password that costs one dialog. That is the price of
    /// the move, paid once — and it is why this enumerates rather than asking
    /// the frontend for the ids it knows: a provider the author deleted, or an
    /// id one of the three callers forgot to report, would otherwise be a
    /// secret silently left behind in a store nothing reads any more.
    fn migrate_into(bundle: &mut Bundle) -> Result<(), String> {
        // `read_bundle` above has already run, which is what initialises
        // keyring's default store — `Entry::search` needs one to exist.
        let spec = HashMap::from([("service", SERVICE)]);
        let found = keyring_core::Entry::search(&spec).map_err(|e| e.to_string())?;

        let mut moved = Vec::new();
        for item in found {
            let Some((_, account)) = item.get_specifiers() else {
                continue;
            };
            if account == BUNDLE_ACCOUNT {
                continue;
            }
            match item.get_password() {
                Ok(secret) => {
                    // The bundle is the newer store, so it wins: an old item
                    // carrying an id already in there can only be one an earlier
                    // pass wrote but could not delete.
                    bundle.entry(account).or_insert(secret);
                    moved.push(item);
                }
                Err(e) => eprintln!("[secrets] leaving {account:?} in its own keychain item: {e}"),
            }
        }
        if moved.is_empty() {
            return Ok(());
        }

        // Write before deleting, so an interruption at worst duplicates a secret
        // rather than destroying one.
        write_bundle(bundle)?;
        for item in moved {
            if let Err(e) = item.delete_credential() {
                eprintln!("[secrets] moved a key into the bundle but could not delete it: {e}");
            }
        }
        Ok(())
    }

    pub fn save(provider_id: &str, api_key: &str) -> Result<(), String> {
        validate_provider_id(provider_id)?;
        with_bundle(|bundle| {
            bundle.insert(provider_id.to_string(), api_key.to_string());
            write_bundle(bundle)
        })
    }

    pub fn load(provider_id: &str) -> Result<Option<String>, String> {
        validate_provider_id(provider_id)?;
        with_bundle(|bundle| Ok(bundle.get(provider_id).cloned()))
    }

    pub fn delete(provider_id: &str) -> Result<(), String> {
        validate_provider_id(provider_id)?;
        with_bundle(|bundle| {
            if bundle.remove(provider_id).is_none() {
                return Ok(());
            }
            write_bundle(bundle)
        })
    }

    /// Empty the bundle, which deletes the item holding it.
    ///
    /// The caller's id list is ignored on purpose: `with_bundle` has just
    /// folded any pre-bundle items in, so what is in hand is *every* secret
    /// this app stores — including the ones the frontend could not have named
    /// (a remembered backup password for a slot it never listed). An item the
    /// migration could not read is the one exception, and it has already
    /// reported itself on stderr.
    pub fn clear_all(_provider_ids: &[String]) -> Result<SecretWipe, String> {
        with_bundle(|bundle| {
            let removed = bundle.len();
            bundle.clear();
            write_bundle(bundle)?;
            Ok(SecretWipe { removed, failed: 0 })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distribution_channels_use_distinct_keychain_services() {
        let expected = if cfg!(feature = "app-store") {
            "com.simple-ai-writer.app.appstore"
        } else {
            "com.simple-ai-writer.app"
        };
        assert_eq!(SERVICE, expected);
    }

    #[test]
    fn rejects_empty_provider_id() {
        assert!(validate_provider_id("").is_err());
    }

    #[test]
    fn accepts_valid_provider_id() {
        assert!(validate_provider_id("openai-default").is_ok());
    }

    /// The guard must reject an empty id on its own, without reaching the
    /// platform store — otherwise it could be bypassed and the error the
    /// frontend sees would depend on whether a keychain happens to be available.
    #[test]
    fn guard_runs_before_any_platform_call() {
        match validate_provider_id("") {
            Err(message) => assert_eq!(message, "provider_id must not be empty"),
            Ok(()) => panic!("empty provider_id should not be accepted"),
        }
    }

    /// The one id that would overwrite every other secret on macOS.
    #[cfg(target_os = "macos")]
    #[test]
    fn rejects_the_reserved_bundle_account() {
        assert!(validate_provider_id(store::BUNDLE_ACCOUNT).is_err());
    }

    /// Where secrets are one credential each, an empty list must reach the
    /// platform store zero times — the reset flow calls this even on a machine
    /// that never configured a provider, and a headless CI runner has no
    /// Secret Service to dial. (macOS cannot make the same promise and should
    /// not: it has to read its one item to know what is in it.)
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn clearing_nothing_touches_no_store() {
        let wipe = store::clear_all(&[]).expect("an empty wipe cannot fail");
        assert_eq!((wipe.removed, wipe.failed), (0, 0));
    }

    /// An id the guard rejects is skipped, not counted as a failure: the caller
    /// assembles the list from stored rows, and one malformed row must not be
    /// what makes the frontend refuse to wipe the database.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn skips_ids_the_guard_rejects() {
        let wipe = store::clear_all(&[String::new()]).expect("an invalid id is not a store error");
        assert_eq!((wipe.removed, wipe.failed), (0, 0));
    }
}
