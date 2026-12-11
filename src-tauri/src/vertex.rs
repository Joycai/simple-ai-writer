//! Service-account private keys stay native. The Gemini adapter receives only
//! an expiring bearer token, for requests to Google's official Vertex hosts.
use crate::{blocking::blocking, secrets, transfer::pick_open_path};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use ring::{
    digest::{digest, Digest, SHA256},
    rand::{SecureRandom, SystemRandom},
    signature::{RsaKeyPair, RSA_PKCS1_SHA256},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    sync::{Arc, LazyLock, Mutex as SyncMutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{async_runtime::Mutex, AppHandle};
use tauri_plugin_http::reqwest::{redirect::Policy, Client};

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub(crate) const SECRET_PREFIX: &str = "vertex-service-account:";
const INVALID: &str = "VERTEX_INVALID_CREDENTIAL";
const MISSING: &str = "VERTEX_MISSING_CREDENTIAL";
const CREDENTIAL_FIELDS: &str = "VERTEX_CREDENTIAL_FIELDS";
const MAX_JSON_BYTES: usize = 16_384;
const STAGED_LIFETIME: Duration = Duration::from_secs(30 * 60);
const REFRESH_MARGIN: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct CredentialFile {
    project_id: String,
    client_email: String,
    private_key: String,
    private_key_id: Option<String>,
    token_uri: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct Credential {
    email: String,
    // Just the base64 PKCS#8 body, to fit the Windows credential blob.
    key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    masked_key_id: Option<String>,
}

impl CredentialFile {
    fn parse(input: &str) -> Result<Credential, String> {
        let json: serde_json::Value =
            serde_json::from_str(input).map_err(|_| "VERTEX_CREDENTIAL_JSON")?;
        if json.get("type").and_then(|kind| kind.as_str()) != Some("service_account") {
            return Err(if json.get("type").is_some() {
                "VERTEX_CREDENTIAL_TYPE"
            } else {
                CREDENTIAL_FIELDS
            }
            .into());
        }
        let file: Self = serde_json::from_value(json).map_err(|_| CREDENTIAL_FIELDS)?;
        if file.token_uri != TOKEN_URL
            || file.project_id.is_empty()
            || !file
                .project_id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            || !valid_email(&file.client_email)
        {
            return Err(CREDENTIAL_FIELDS.into());
        }
        let pem = file.private_key.trim();
        let key = pem
            .strip_prefix("-----BEGIN PRIVATE KEY-----")
            .and_then(|body| body.strip_suffix("-----END PRIVATE KEY-----"))
            .ok_or(INVALID)?
            .split_whitespace()
            .collect();
        let credential = Credential {
            email: file.client_email,
            key,
            project_id: Some(file.project_id),
            masked_key_id: file.private_key_id.as_deref().and_then(mask_key_id),
        };
        credential.key_pair()?;
        Ok(credential)
    }
}

fn valid_email(email: &str) -> bool {
    email.len() <= 254
        && email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && !domain.is_empty()
                && email
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._+-@".contains(&c))
                && !domain.contains('@')
        })
}

fn mask_key_id(id: &str) -> Option<String> {
    if id.len() >= 12 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Some(format!("{}••••{}", &id[..4], &id[id.len() - 4..]))
    } else {
        None
    }
}

impl Credential {
    fn preview(&self) -> Result<CredentialPreview, String> {
        let private_key_bytes = STANDARD.decode(&self.key).map_err(|_| INVALID)?.len();
        Ok(CredentialPreview {
            project_id: self.project_id.clone(),
            client_email: if valid_email(&self.email) {
                self.email.clone()
            } else {
                String::new()
            },
            masked_key_id: self.masked_key_id.clone(),
            private_key_bytes,
        })
    }

    fn key_pair(&self) -> Result<RsaKeyPair, String> {
        let der = STANDARD.decode(&self.key).map_err(|_| INVALID)?;
        RsaKeyPair::from_pkcs8(&der).map_err(|_| INVALID.into())
    }

    fn assertion(&self, now: u64) -> Result<String, String> {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = serde_json::json!({
            "iss": self.email,
            "scope": "https://www.googleapis.com/auth/cloud-platform",
            "aud": TOKEN_URL,
            "iat": now,
            "exp": now + 3600,
        });
        let payload = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
        let key = self.key_pair()?;
        let mut signature = vec![0; key.public().modulus_len()];
        key.sign(
            &RSA_PKCS1_SHA256,
            &SystemRandom::new(),
            payload.as_bytes(),
            &mut signature,
        )
        .map_err(|_| INVALID)?;
        Ok(format!("{payload}.{}", URL_SAFE_NO_PAD.encode(signature)))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickedCredential {
    selection_id: String,
    preview: CredentialPreview,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CredentialPreview {
    project_id: Option<String>,
    client_email: String,
    masked_key_id: Option<String>,
    private_key_bytes: usize,
}

struct StagedCredential {
    credential: Credential,
    expires: Instant,
}

static STAGED: LazyLock<SyncMutex<HashMap<String, StagedCredential>>> =
    LazyLock::new(Default::default);
type TokenSlot = Arc<Mutex<Option<(Digest, CachedToken)>>>;
static TOKENS: LazyLock<SyncMutex<HashMap<String, TokenSlot>>> = LazyLock::new(Default::default);

pub(crate) fn invalidate(provider_id: &str) {
    TOKENS.lock().unwrap().remove(provider_id);
}

pub(crate) fn clear_tokens() {
    TOKENS.lock().unwrap().clear();
    STAGED.lock().unwrap().clear();
}

fn staged(selection_id: &str) -> Result<Credential, String> {
    let mut selections = STAGED.lock().unwrap();
    selections.retain(|_, item| item.expires > Instant::now());
    selections
        .get(selection_id)
        .map(|selection| selection.credential.clone())
        .ok_or_else(|| MISSING.into())
}

#[tauri::command]
pub(crate) async fn vertex_pick_credential(
    app: AppHandle,
    filter_name: String,
) -> Result<Option<PickedCredential>, String> {
    let Some(path) = pick_open_path(&app, &filter_name, &["json"]).await? else {
        return Ok(None);
    };
    blocking(move || {
        let mut input = String::new();
        let file = File::open(path).map_err(|_| INVALID)?;
        file.take((MAX_JSON_BYTES + 1) as u64)
            .read_to_string(&mut input)
            .map_err(|_| "VERTEX_CREDENTIAL_JSON")?;
        stage_credential(&input).map(Some)
    })
    .await
}

#[tauri::command]
pub(crate) async fn vertex_stage_credential(json: String) -> Result<PickedCredential, String> {
    blocking(move || stage_credential(&json)).await
}

fn stage_credential(input: &str) -> Result<PickedCredential, String> {
    if input.len() > MAX_JSON_BYTES {
        return Err("VERTEX_CREDENTIAL_JSON".into());
    }
    let credential = CredentialFile::parse(input.trim_start_matches('\u{feff}'))?;
    let preview = credential.preview()?;
    let mut nonce = [0; 16];
    SystemRandom::new().fill(&mut nonce).map_err(|_| INVALID)?;
    let selection_id = URL_SAFE_NO_PAD.encode(nonce);
    let mut selections = STAGED.lock().unwrap();
    selections.retain(|_, item| item.expires > Instant::now());
    selections.insert(
        selection_id.clone(),
        StagedCredential {
            credential,
            expires: Instant::now() + STAGED_LIFETIME,
        },
    );
    Ok(PickedCredential {
        selection_id,
        preview,
    })
}

#[tauri::command]
pub(crate) fn vertex_discard_credential(selection_id: String) {
    STAGED.lock().unwrap().remove(&selection_id);
}

#[tauri::command]
pub(crate) async fn vertex_save_credential(
    provider_id: String,
    selection_id: String,
) -> Result<(), String> {
    let credential = staged(&selection_id)?;
    let json = serde_json::to_string(&credential).map_err(|_| INVALID)?;
    secrets::save(&provider_id, &format!("{SECRET_PREFIX}{json}")).await?;
    invalidate(&provider_id);
    vertex_discard_credential(selection_id);
    Ok(())
}

#[tauri::command]
pub(crate) async fn vertex_credential_preview(
    provider_id: String,
) -> Result<Option<CredentialPreview>, String> {
    let stored = secrets::load(&provider_id).await?;
    stored
        .as_deref()
        .and_then(|value| value.strip_prefix(SECRET_PREFIX))
        .map(|json| {
            let credential: Credential = serde_json::from_str(json).map_err(|_| INVALID)?;
            credential.preview()
        })
        .transpose()
}

#[derive(Deserialize)]
struct OAuthReply {
    access_token: String,
    expires_in: u64,
}

struct CachedToken {
    value: String,
    expires: Instant,
}

async fn exchange(credential: Credential) -> Result<CachedToken, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| INVALID)?;
    let assertion = credential.assertion(now.as_secs())?;
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "VERTEX_OAUTH_NETWORK")?;
    let response = client
        .post(TOKEN_URL)
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", &assertion),
        ])
        .send()
        .await
        .map_err(|_| "VERTEX_OAUTH_NETWORK")?;
    if !response.status().is_success() {
        return Err(format!(
            "VERTEX_OAUTH_REFUSED:{}",
            response.status().as_u16()
        ));
    }
    let body = response.bytes().await.map_err(|_| "VERTEX_OAUTH_REPLY")?;
    let reply: OAuthReply = serde_json::from_slice(&body).map_err(|_| "VERTEX_OAUTH_REPLY")?;
    if reply.access_token.is_empty() || reply.expires_in == 0 {
        return Err("VERTEX_OAUTH_REPLY".into());
    }
    Ok(CachedToken {
        value: reply.access_token,
        expires: Instant::now() + Duration::from_secs(reply.expires_in.min(3600)),
    })
}

#[tauri::command]
pub(crate) async fn vertex_access_token(
    provider_id: String,
    selection_id: Option<String>,
) -> Result<String, String> {
    if let Some(id) = selection_id {
        return Ok(exchange(staged(&id)?).await?.value);
    }
    let slot = TOKENS
        .lock()
        .unwrap()
        .entry(provider_id.clone())
        .or_default()
        .clone();
    let mut token = slot.lock().await;
    // App windows may run as separate processes. Check the OS credential even
    // on a cache hit so a replacement or deletion in another window takes effect.
    let stored = secrets::load(&provider_id).await?.ok_or(MISSING)?;
    let json = stored.strip_prefix(SECRET_PREFIX).ok_or(MISSING)?;
    let fingerprint = digest(&SHA256, json.as_bytes());
    if let Some((previous, current)) = token.as_ref() {
        if previous.as_ref() == fingerprint.as_ref()
            && current.expires.saturating_duration_since(Instant::now()) > REFRESH_MARGIN
        {
            return Ok(current.value.clone());
        }
    }
    let credential = serde_json::from_str(json).map_err(|_| INVALID)?;
    let refreshed = exchange(credential).await?;
    let value = refreshed.value.clone();
    *token = Some((fingerprint, refreshed));
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_bad_json_wrong_type_and_missing_fields() {
        for (json, expected) in [
            ("{", "VERTEX_CREDENTIAL_JSON"),
            (r#"{"type":"authorized_user"}"#, "VERTEX_CREDENTIAL_TYPE"),
            (r#"{"type":"service_account"}"#, CREDENTIAL_FIELDS),
        ] {
            assert!(matches!(CredentialFile::parse(json), Err(error) if error == expected));
        }
    }

    #[test]
    fn previews_legacy_credentials_without_serializing_the_key() {
        let key = STANDARD.encode("fixture-bytes");
        let legacy = serde_json::json!({"email": "qa@example.invalid", "key": key});
        let credential: Credential = serde_json::from_value(legacy).unwrap();
        let preview = serde_json::to_value(credential.preview().unwrap()).unwrap();
        assert_eq!(preview["clientEmail"], "qa@example.invalid");
        assert_eq!(preview["privateKeyBytes"], "fixture-bytes".len());
        assert!(preview["projectId"].is_null());
        assert!(!preview.to_string().contains(&key));
        assert_eq!(
            mask_key_id("1234567890abcdef").as_deref(),
            Some("1234••••cdef")
        );
    }
}
