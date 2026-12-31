use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Mutex, RwLock},
};

use chrono::Local;
use owui_core::{LoginRequest, LoginResult};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{base_url_configured, normalize_base_url};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenFile {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub saved_at: String,
}

impl Default for TokenFile {
    fn default() -> Self {
        Self {
            url: String::new(),
            token: String::new(),
            api_key: None,
            saved_at: String::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Credential {
    pub value: String,
    pub source: &'static str,
}

#[derive(Debug, Clone, Default)]
struct CredentialState {
    state: String,
    checked_at: Option<i64>,
}

pub struct CredentialStore {
    path: PathBuf,
    file: RwLock<TokenFile>,
    states: Mutex<HashMap<String, CredentialState>>,
}

impl CredentialStore {
    pub fn load(path: PathBuf) -> Self {
        let file = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<TokenFile>(&raw).ok())
            .unwrap_or_default();
        Self {
            path,
            file: RwLock::new(file),
            states: Mutex::new(HashMap::new()),
        }
    }

    pub fn file_url(&self) -> String {
        self.file.read().unwrap().url.clone()
    }

    /// The stored credential only applies to the Open WebUI instance it was
    /// saved for. This mirrors the legacy TokenStore's URL check and prevents
    /// silently sending one server's API key to another host.
    pub fn credential_for(&self, base_url: &str) -> Option<Credential> {
        let want = normalize_base_url(base_url);
        let file = self.file.read().unwrap();
        if file.url.trim().is_empty() || normalize_base_url(&file.url) != want {
            return None;
        }
        if let Some(key) = file.api_key.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Some(Credential {
                value: key.to_string(),
                source: "api_key",
            });
        }
        let token = file.token.trim();
        if !token.is_empty() {
            return Some(Credential {
                value: token.to_string(),
                source: "token",
            });
        }
        None
    }

    pub fn credential_present(&self, base_url: &str) -> bool {
        self.credential_for(base_url).is_some()
    }

    /// runtime state: missing | unknown | ok | stale
    pub fn state(&self, base_url: &str) -> (String, Option<i64>) {
        if self.credential_for(base_url).is_none() {
            return ("missing".into(), None);
        }
        let key = normalize_base_url(base_url);
        if let Some(entry) = self.states.lock().unwrap().get(&key) {
            if !entry.state.is_empty() {
                return (entry.state.clone(), entry.checked_at);
            }
        }
        ("unknown".into(), None)
    }

    pub fn mark_ok(&self, base_url: &str) {
        self.set_state(base_url, "ok");
    }

    pub fn mark_stale(&self, base_url: &str) {
        self.set_state(base_url, "stale");
    }

    pub fn clear(&self) -> Result<(), String> {
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!("cannot remove {}: {error}", self.path.display()));
            }
        }
        *self.file.write().unwrap() = TokenFile::default();
        self.states.lock().unwrap().clear();
        Ok(())
    }

    fn set_state(&self, base_url: &str, state: &str) {
        let key = normalize_base_url(base_url);
        self.states.lock().unwrap().insert(
            key,
            CredentialState {
                state: state.into(),
                checked_at: Some(chrono::Utc::now().timestamp()),
            },
        );
    }

    fn save(&self, base_url: &str, token: String, api_key: Option<String>) -> Result<(), String> {
        let file = TokenFile {
            url: normalize_base_url(base_url),
            token,
            api_key,
            saved_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        };
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let text = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
        fs::write(&self.path, text).map_err(|e| format!("cannot write {}: {e}", self.path.display()))?;
        *self.file.write().unwrap() = file;
        Ok(())
    }

    pub async fn login(
        &self,
        base_url: &str,
        request: &LoginRequest,
        http: &Client,
    ) -> Result<LoginResult, String> {
        if !base_url_configured(base_url) {
            return Err("Set the Open WebUI base URL before signing in".into());
        }
        validate_base_url(base_url)?;
        let mode = request.mode.trim().to_ascii_lowercase();
        match mode.as_str() {
            "apikey" | "api_key" => {
                let key = request.api_key.trim();
                if key.is_empty() {
                    return Err("The API key is empty".into());
                }
                validate_credential(http, base_url, key).await?;
                self.save(base_url, String::new(), Some(key.to_string()))?;
                self.mark_ok(base_url);
                Ok(LoginResult {
                    ok: true,
                    message: "API key verified and saved".into(),
                    credential_state: "ok".into(),
                })
            }
            "token" => {
                let token = request.token.trim();
                if token.is_empty() {
                    return Err("The access token is empty".into());
                }
                validate_credential(http, base_url, token).await?;
                self.save(base_url, token.to_string(), None)?;
                self.mark_ok(base_url);
                Ok(LoginResult {
                    ok: true,
                    message: "Access token verified and saved".into(),
                    credential_state: "ok".into(),
                })
            }
            "password" => {
                let email = request.email.trim();
                let password = &request.password;
                if email.is_empty() || password.is_empty() {
                    return Err("Email and password are both required".into());
                }
                let signin_url = format!("{}/api/auths/signin", normalize_base_url(base_url));
                let response = http
                    .post(&signin_url)
                    .json(&serde_json::json!({ "email": email, "password": password }))
                    .timeout(std::time::Duration::from_secs(20))
                    .send()
                    .await
                    .map_err(|e| format!("Cannot reach the Open WebUI sign-in endpoint: {e}"))?;
                let status = response.status();
                let text = response.text().await.unwrap_or_default();
                if !status.is_success() {
                    return Err(format!(
                        "Sign-in failed (HTTP {}): {}",
                        status.as_u16(),
                        truncate_detail(&text)
                    ));
                }
                let token = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|v| v.get("token").and_then(Value::as_str).map(ToString::to_string))
                    .filter(|t| !t.trim().is_empty())
                    .ok_or_else(|| "Sign-in succeeded but returned no token".to_string())?;
                // Prefer a long-lived Open WebUI API key when the account has
                // one; fall back to the session JWT otherwise.
                let api_key = fetch_account_api_key(http, base_url, &token).await;
                let validation_value = api_key.as_deref().unwrap_or(&token);
                validate_credential(http, base_url, validation_value).await?;
                if api_key.is_some() {
                    self.save(base_url, String::new(), api_key)?;
                } else {
                    self.save(base_url, token, None)?;
                }
                self.mark_ok(base_url);
                Ok(LoginResult {
                    ok: true,
                    message: if self.credential_for(base_url).map(|c| c.source) == Some("api_key") {
                        "Signed in and saved an account API key".into()
                    } else {
                        "Signed in and saved a session token".into()
                    },
                    credential_state: "ok".into(),
                })
            }
            _ => Err(format!(
                "Unsupported sign-in mode '{}'. Use apiKey, token, or password",
                request.mode
            )),
        }
    }

    /// Persist a token that was just obtained and verified through the local
    /// browser sign-in. Prefer the account's long-lived API key when the
    /// instance exposes one; otherwise keep the session JWT.
    pub async fn store_browser_token(
        &self,
        http: &Client,
        base_url: &str,
        token: &str,
    ) -> Result<String, String> {
        let token = token.trim();
        if token.is_empty() {
            return Err("The browser sign-in returned an empty token".into());
        }
        let api_key = fetch_account_api_key(http, base_url, token).await;
        let upgraded = api_key.is_some();
        self.save(base_url, token.to_string(), api_key)?;
        self.mark_ok(base_url);
        Ok(if upgraded {
            "Signed in with the browser and saved the account API key".into()
        } else {
            "Signed in with the browser and saved the session token".into()
        })
    }
}

pub fn validate_base_url(base_url: &str) -> Result<(), String> {
    let trimmed = base_url.trim();
    let url = reqwest::Url::parse(trimmed).map_err(|_| "Base URL is not a valid URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL must start with http:// or https://".into());
    }
    if url.host_str().is_none() {
        return Err("Base URL is missing a host".into());
    }
    Ok(())
}

/// Probe the upstream with one credential. A 401/403 marks the stored
/// credential stale via the caller; this function only reports the error.
pub async fn validate_credential(
    http: &Client,
    base_url: &str,
    value: &str,
) -> Result<(), String> {
    validate_base_url(base_url)?;
    let url = format!("{}/api/models", normalize_base_url(base_url));
    let response = http
        .get(&url)
        .bearer_auth(value)
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Cannot reach {url}: {e}"))?;
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(format!("Credential rejected by Open WebUI (HTTP {})", status.as_u16()));
    }
    let text = response.text().await.unwrap_or_default();
    Err(format!(
        "Open WebUI model endpoint returned HTTP {}: {}",
        status.as_u16(),
        truncate_detail(&text)
    ))
}

async fn fetch_account_api_key(http: &Client, base_url: &str, token: &str) -> Option<String> {
    let url = format!("{}/api/v1/auths/api_key", normalize_base_url(base_url));
    let response = http
        .get(&url)
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let value: Value = response.json().await.ok()?;
    value
        .get("api_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

pub fn truncate_detail(text: &str) -> String {
    let compact: String = text.chars().filter(|c| !c.is_control() || *c == ' ').collect();
    let trimmed = compact.trim();
    if trimmed.chars().count() > 240 {
        format!("{}…", trimmed.chars().take(240).collect::<String>())
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_is_bound_to_its_base_url() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("token.json");
        fs::write(
            &path,
            r#"{"url":"https://chat.example.org/","token":"jwt","api_key":null,"saved_at":"x"}"#,
        )
        .unwrap();
        let store = CredentialStore::load(path);
        assert!(store.credential_for("https://chat.example.org").is_some());
        assert!(store.credential_for("https://other.example.org").is_none());
        assert_eq!(store.state("https://other.example.org").0, "missing");
        assert_eq!(store.state("https://chat.example.org").0, "unknown");
    }

    #[test]
    fn prefers_api_key_over_token() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("token.json");
        fs::write(
            &path,
            r#"{"url":"https://chat.example.org","token":"jwt","api_key":"sk-x"}"#,
        )
        .unwrap();
        let store = CredentialStore::load(path);
        let cred = store.credential_for("https://chat.example.org").unwrap();
        assert_eq!(cred.source, "api_key");
        assert_eq!(cred.value, "sk-x");
    }
}
