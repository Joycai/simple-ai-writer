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
const STAGED_LIFETIME: Duration = Duration::from_secs(30 * 60);
const REFRESH_MARGIN: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct CredentialFile {
    #[serde(rename = "type")]
    kind: String,
    project_id: String,
    client_email: String,
    private_key: String,
    token_uri: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct Credential {
    email: String,
    // Just the base64 PKCS#8 body, to fit the Windows credential blob.
    key: String,
}

impl CredentialFile {
    fn parse(input: &str) -> Result<(String, Credential), String> {
        let file: Self = serde_json::from_str(input).map_err(|_| INVALID)?;
        if file.kind != "service_account"
            || file.token_uri != TOKEN_URL
            || file.project_id.is_empty()
            || file.client_email.is_empty()
        {
            return Err(INVALID.into());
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
        };
        credential.key_pair()?;
        Ok((file.project_id, credential))
    }
}

impl Credential {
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
    project_id: String,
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
    let (project_id, credential) = blocking(move || {
        let mut input = String::new();
        let file = File::open(path).map_err(|_| INVALID)?;
        let size = file
            .take(16_385)
            .read_to_string(&mut input)
            .map_err(|_| INVALID)?;
        if size > 16_384 {
            return Err(INVALID.into());
        }
        CredentialFile::parse(&input)
    })
    .await?;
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
    Ok(Some(PickedCredential {
        selection_id,
        project_id,
    }))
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
pub(crate) async fn vertex_has_credential(provider_id: String) -> Result<bool, String> {
    Ok(secrets::load(&provider_id)
        .await?
        .is_some_and(|value| value.starts_with(SECRET_PREFIX)))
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
