use std::{
    collections::{BTreeMap, BTreeSet, HashSet, VecDeque},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};

use chrono::Local;
use futures_util::stream::{self, StreamExt};
use axum::http::HeaderMap;
use owui_core::{
    BrowserLoginSnapshot, ConfigPatch, ConfigResponse, EffortResponse, ErrorNote,
    HealthResponse, LoginRequest, LoginResult, ModelRow, ModelToggle, ModelsResponse,
    PricesFile, PricesResponse, StatusSnapshot, SyncRequest, SyncResult, UsageReport,
    PROBE_LEVELS,
};
use reqwest::Client;
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    config::{
        base_url_configured, discover_profile_patch, ConfigStore, Paths,
    },
    credentials::{truncate_detail, validate_base_url, CredentialStore},
    profile,
    usage::{NewUsage, UsageStore},
};

pub const SERVICE_NAME: &str = "dsh-owui-chat2api";
const CACHE_TTL: Duration = Duration::from_secs(60);
const ERROR_RING: usize = 20;
const PROBE_CONCURRENCY: usize = 4;

#[derive(Debug, Clone)]
pub struct UpstreamModel {
    pub id: String,
    pub name: String,
    pub owned_by: Option<String>,
    pub context_length: Option<i64>,
}

#[derive(Debug, Clone, Default)]
struct UpstreamCache {
    at: Option<Instant>,
    models: Vec<UpstreamModel>,
    ok: bool,
    error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UpstreamList {
    pub models: Vec<UpstreamModel>,
    pub ok: bool,
    pub error: Option<String>,
    pub stale: bool,
}

#[derive(Debug, Clone, Default)]
struct RuntimeStats {
    requests: u64,
    stream_requests: u64,
    errors: u64,
    last_model: Option<String>,
    last_status: Option<i64>,
    last_request_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AuthError {
    pub status: u16,
    pub message: String,
}

impl AuthError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

pub struct AppState {
    pub paths: Paths,
    pub config: ConfigStore,
    pub credentials: CredentialStore,
    pub usage: UsageStore,
    pub http: Client,
    pub internal_token: String,
    pub version: String,
    started: Instant,
    bound: RwLock<(String, u16)>,
    models: RwLock<UpstreamCache>,
    stats: Mutex<RuntimeStats>,
    recent_errors: Mutex<VecDeque<ErrorNote>>,
    browser_login: Mutex<BrowserLoginSnapshot>,
    fetch_lock: AsyncMutex<()>,
    pub sync_lock: AsyncMutex<()>,
    probe_lock: AsyncMutex<()>,
}

impl AppState {
    pub fn new(mut paths: Paths, internal_token: String) -> Result<Arc<Self>, String> {
        if paths.profile_patch.is_none() {
            paths.profile_patch = discover_profile_patch(&paths.home);
        }
        paths.profile_patch = paths.profile_patch.filter(|p| p.is_file());
        let row_json = std::env::var("OWUI_ROW_JSON").unwrap_or_default();
        let config = ConfigStore::load(&paths, &row_json);
        if let Err(err) = profile::sync_profile_auth(
            paths.profile_patch.as_deref(),
            &config.inbound_api_key(),
        ) {
            eprintln!("[owui] could not update DSH provider Authorization: {err}");
        }
        let credentials = CredentialStore::load(paths.token.clone());
        let usage = UsageStore::open(&paths.usage_db, &paths.prices)?;
        let http = Client::builder()
            .user_agent(format!("{SERVICE_NAME}/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("cannot initialize HTTP client: {e}"))?;
        let bound = (config.bind_host().to_string(), config.bind_port());
        Ok(Arc::new(Self {
            paths,
            config,
            credentials,
            usage,
            http,
            internal_token,
            version: env!("CARGO_PKG_VERSION").to_string(),
            started: Instant::now(),
            bound: RwLock::new(bound),
            models: RwLock::new(UpstreamCache::default()),
            stats: Mutex::new(RuntimeStats::default()),
            recent_errors: Mutex::new(VecDeque::new()),
            browser_login: Mutex::new(BrowserLoginSnapshot::default()),
            fetch_lock: AsyncMutex::new(()),
            sync_lock: AsyncMutex::new(()),
            probe_lock: AsyncMutex::new(()),
        }))
    }

    pub fn health(&self) -> HealthResponse {
        HealthResponse {
            ok: true,
            service: SERVICE_NAME.into(),
            version: self.version.clone(),
            enabled: self.config.enabled(),
            pid: std::process::id(),
        }
    }

    pub fn status(&self) -> StatusSnapshot {
        let base_url = self.config.base_url();
        let (credential_state, credential_checked_at) = self.credentials.state(&base_url);
        let stats = self.stats.lock().unwrap().clone();
        let cache = self.models.read().unwrap();
        StatusSnapshot {
            version: self.version.clone(),
            uptime_secs: self.started.elapsed().as_secs() as i64,
            service_enabled: self.config.enabled(),
            base_url,
            credential_present: self.credentials.credential_present(&self.config.base_url()),
            credential_url: self.credentials.file_url(),
            credential_state,
            credential_checked_at,
            models_cached: cache.models.len(),
            requests: stats.requests,
            stream_requests: stats.stream_requests,
            errors: stats.errors,
            last_model: stats.last_model,
            last_status: stats.last_status,
            last_request_at: stats.last_request_at,
            recent_errors: self.recent_errors.lock().unwrap().iter().cloned().collect(),
            db_path: self.paths.usage_db.to_string_lossy().into_owned(),
            settings_path: self.settings_path(),
            browser_login: self.browser_login.lock().unwrap().clone(),
        }
    }

    pub fn settings_path(&self) -> Option<String> {
        self.paths
            .profile_patch
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
    }

    pub fn browser_login_snapshot(&self) -> BrowserLoginSnapshot {
        self.browser_login.lock().unwrap().clone()
    }

    /// Start the local-browser sign-in workflow in the background. At most one
    /// window is open at a time; the status is exposed through `/status` so the
    /// panel can watch it without holding a long HTTP request open.
    pub fn start_browser_login(self: &Arc<Self>, reason: &str) -> bool {
        let base = self.config.base_url();
        if !base_url_configured(&base) {
            return false;
        }
        let now = chrono::Utc::now().timestamp();
        {
            let mut snapshot = self.browser_login.lock().unwrap();
            if snapshot.state == "running" {
                return false;
            }
            if let Some(finished_at) = snapshot.finished_at {
                if now.saturating_sub(finished_at) < 20 {
                    return false;
                }
            }
            *snapshot = BrowserLoginSnapshot {
                state: "running".into(),
                message: "A browser window is open. Complete the Open WebUI sign-in there.".into(),
                reason: reason.into(),
                started_at: Some(now),
                finished_at: None,
            };
        }
        let state = Arc::clone(self);
        tokio::spawn(async move {
            let profile_dir = state
                .paths
                .home
                .join("dsh-owui-chat2api-browser-profile");
            let result = crate::browser_login::run_browser_login(
                &state.http,
                &base,
                &profile_dir,
                300,
            )
            .await;
            let now = chrono::Utc::now().timestamp();
            match result {
                Ok(token) => {
                    match state
                        .credentials
                        .store_browser_token(&state.http, &base, &token)
                        .await
                    {
                        Ok(message) => {
                            state.invalidate_models(true);
                            let _ = state.refresh_upstream(true).await;
                            let mut snapshot = state.browser_login.lock().unwrap();
                            snapshot.state = "succeeded".into();
                            snapshot.message = message;
                            snapshot.finished_at = Some(now);
                            eprintln!("[owui] browser sign-in succeeded");
                        }
                        Err(error) => {
                            let mut snapshot = state.browser_login.lock().unwrap();
                            snapshot.state = "failed".into();
                            snapshot.message = error.clone();
                            snapshot.finished_at = Some(now);
                            eprintln!("[owui] browser sign-in could not save the credential: {error}");
                        }
                    }
                }
                Err(error) => {
                    let mut snapshot = state.browser_login.lock().unwrap();
                    snapshot.state = "failed".into();
                    snapshot.message = error.clone();
                    snapshot.finished_at = Some(now);
                    eprintln!("[owui] browser sign-in failed: {error}");
                }
            }
        });
        true
    }

    /// A credential was rejected. Open the sign-in window unless one is
    /// already running or we just tried (prevents a 401 -> login loop while
    /// the login page is itself answering 401).
    pub fn maybe_auto_browser_login(self: &Arc<Self>, reason: &str) {
        let base = self.config.base_url();
        if !base_url_configured(&base) {
            return;
        }
        let snapshot = self.browser_login.lock().unwrap().clone();
        if snapshot.state == "running" {
            return;
        }
        let now = chrono::Utc::now().timestamp();
        if snapshot
            .finished_at
            .map(|at| now.saturating_sub(at) < 20)
            .unwrap_or(false)
        {
            return;
        }
        self.start_browser_login(reason);
    }

    /// Called once after the listener is up. Validates a saved credential via
    /// `/api/models` and, if it is missing or rejected, opens the login window.
    /// A network error is NOT treated as rejection: a temporarily unreachable
    /// upstream must not cause a browser window on every start.
    pub async fn startup_credential_check(self: &Arc<Self>) {
        let base = self.config.base_url();
        if !base_url_configured(&base) {
            return;
        }
        let Some(credential) = self.credentials.credential_for(&base) else {
            self.start_browser_login("startup");
            return;
        };
        let url = format!("{base}/api/models");
        let response = self
            .http
            .get(&url)
            .bearer_auth(&credential.value)
            .timeout(Duration::from_secs(15))
            .send()
            .await;
        match response {
            Ok(response) if response.status().is_success() => {
                self.credentials.mark_ok(&base);
            }
            Ok(response) if matches!(response.status().as_u16(), 401 | 403) => {
                self.credentials.mark_stale(&base);
                self.start_browser_login("startup");
            }
            _ => {}
        }
    }

    fn invalidate_models(&self, clear: bool) {
        let mut cache = self.models.write().unwrap();
        cache.at = None;
        cache.ok = false;
        cache.error = None;
        if clear {
            cache.models.clear();
        }
    }

    fn cache_failure(&self, message: String) {
        let mut cache = self.models.write().unwrap();
        cache.ok = false;
        cache.error = Some(message);
        cache.at = Some(Instant::now());
    }

    fn upstream_snapshot(&self) -> UpstreamList {
        let cache = self.models.read().unwrap();
        UpstreamList {
            models: cache.models.clone(),
            ok: cache.ok,
            error: cache.error.clone(),
            stale: cache.error.is_some() && !cache.models.is_empty(),
        }
    }

    /// Fetch `/api/models` from Open WebUI, reusing a 60 second cache unless
    /// `force` is set. Failures keep the previously cached list so the UI can
    /// still show and sync known models.
    pub async fn refresh_upstream(self: &Arc<Self>, force: bool) -> UpstreamList {
        if !force && self.cache_is_fresh() {
            return self.upstream_snapshot();
        }
        let _guard = self.fetch_lock.lock().await;
        if !force && self.cache_is_fresh() {
            return self.upstream_snapshot();
        }

        let base = self.config.base_url();
        if !base_url_configured(&base) {
            self.cache_failure(
                "Set the Open WebUI base URL before loading models.".into(),
            );
            return self.upstream_snapshot();
        }
        let Some(credential) = self.credentials.credential_for(&base) else {
            self.cache_failure(format!(
                "Not signed in to {base}. Add an Open WebUI API key, access token, or password sign-in."
            ));
            return self.upstream_snapshot();
        };
        let url = format!("{base}/api/models");
        let response = self
            .http
            .get(&url)
            .bearer_auth(&credential.value)
            .timeout(Duration::from_secs(25))
            .send()
            .await;
        match response {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    let text = response.text().await.unwrap_or_default();
                    match serde_json::from_str::<Value>(&text) {
                        Ok(value) => {
                            let models = parse_upstream_models(&value);
                            let mut cache = self.models.write().unwrap();
                            cache.models = models;
                            cache.ok = true;
                            cache.error = None;
                            cache.at = Some(Instant::now());
                            drop(cache);
                            self.credentials.mark_ok(&base);
                        }
                        Err(error) => self.cache_failure(format!(
                            "Open WebUI returned an invalid model list: {error}"
                        )),
                    }
                } else {
                    let text = response.text().await.unwrap_or_default();
                    if status.as_u16() == 401 || status.as_u16() == 403 {
                        self.credentials.mark_stale(&base);
                        self.maybe_auto_browser_login("credential-rejected");
                    }
                    self.cache_failure(format!(
                        "Open WebUI model list returned HTTP {}: {}",
                        status.as_u16(),
                        truncate_detail(&text)
                    ));
                }
            }
            Err(error) => self.cache_failure(format!(
                "Cannot reach Open WebUI at {base}: {error}"
            )),
        }
        self.upstream_snapshot()
    }

    fn cache_is_fresh(&self) -> bool {
        self.models
            .read()
            .unwrap()
            .at
            .map(|at| at.elapsed() < CACHE_TTL)
            .unwrap_or(false)
    }

    fn declared_models(&self) -> Vec<String> {
        let Some(path) = &self.paths.profile_patch else {
            return Vec::new();
        };
        std::fs::read_to_string(path)
            .map(|text| profile::declared_models(&text))
            .unwrap_or_default()
    }

    pub fn known_ids(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        {
            let cache = self.models.read().unwrap();
            for model in &cache.models {
                if seen.insert(model.id.clone()) {
                    out.push(model.id.clone());
                }
            }
        }
        for id in self
            .declared_models()
            .into_iter()
            .chain(self.config.disabled_models())
        {
            if !id.trim().is_empty() && seen.insert(id.clone()) {
                out.push(id);
            }
        }
        out
    }

    fn available_ids(&self) -> Vec<String> {
        let disabled: HashSet<String> = self.config.disabled_models().into_iter().collect();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        {
            let cache = self.models.read().unwrap();
            for model in &cache.models {
                if !disabled.contains(&model.id) && seen.insert(model.id.clone()) {
                    out.push(model.id.clone());
                }
            }
        }
        for id in self.declared_models() {
            if !disabled.contains(&id) && seen.insert(id.clone()) {
                out.push(id);
            }
        }
        out
    }

    pub async fn models_response(self: &Arc<Self>, force: bool) -> ModelsResponse {
        let upstream = self.refresh_upstream(force).await;
        let declared = self.declared_models();
        let declared_set: HashSet<String> = declared.iter().cloned().collect();
        let disabled: HashSet<String> = self.config.disabled_models().into_iter().collect();
        let prices = self.usage.load_prices();
        let mut seen = HashSet::new();
        let mut rows = Vec::new();

        for model in &upstream.models {
            if seen.insert(model.id.clone()) {
                rows.push(self.model_row(
                    &model.id,
                    &model.name,
                    model.owned_by.clone(),
                    model.context_length,
                    &declared_set,
                    &disabled,
                    &prices,
                ));
            }
        }
        for id in &declared {
            if seen.insert(id.clone()) {
                rows.push(self.model_row(
                    id,
                    id,
                    None,
                    None,
                    &declared_set,
                    &disabled,
                    &prices,
                ));
            }
        }
        for id in &disabled {
            if seen.insert(id.clone()) {
                rows.push(self.model_row(
                    id,
                    id,
                    None,
                    None,
                    &declared_set,
                    &disabled,
                    &prices,
                ));
            }
        }

        ModelsResponse {
            models: rows,
            currency: prices.currency,
            probe_levels: PROBE_LEVELS.iter().map(|s| s.to_string()).collect(),
            settings_path: self.settings_path(),
            upstream_ok: upstream.ok,
            upstream_error: upstream.error,
            stale: upstream.stale,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn model_row(
        &self,
        id: &str,
        name: &str,
        owned_by: Option<String>,
        context_length: Option<i64>,
        declared: &HashSet<String>,
        disabled: &HashSet<String>,
        prices: &PricesFile,
    ) -> ModelRow {
        let probe = self.usage.probe(id).ok().flatten();
        let levels = probe.as_ref().and_then(|p| p.levels.clone());
        let probed_at = probe.and_then(|p| p.at);
        let summary = self.usage.today_for_model(id);
        let price = prices.prices.get(id).copied();
        let cost_today = price.map(|p| {
            p.cost(
                summary.in_tokens,
                summary.cached_tokens,
                summary.out_tokens,
            )
        });
        ModelRow {
            id: id.to_string(),
            name: if name.trim().is_empty() {
                id.to_string()
            } else {
                name.to_string()
            },
            owned_by,
            context_length,
            levels,
            probed_at,
            declared: declared.contains(id),
            disabled: disabled.contains(id),
            calls_today: summary.calls,
            in_tokens_today: summary.in_tokens,
            out_tokens_today: summary.out_tokens,
            cost_today,
            price,
        }
    }

    pub fn toggle_model(&self, toggle: &ModelToggle) -> Result<(), String> {
        let id = toggle.id.trim();
        if id.is_empty() {
            return Err("The model id is empty".into());
        }
        let mut disabled: BTreeSet<String> = self.config.disabled_models().into_iter().collect();
        if toggle.enabled {
            disabled.remove(id);
        } else {
            disabled.insert(id.to_string());
        }
        self.config.set_disabled_models(disabled.into_iter().collect())
    }

    pub async fn sync_models(self: &Arc<Self>, request: &SyncRequest) -> SyncResult {
        let _sync_guard = self.sync_lock.lock().await;
        let upstream = self.refresh_upstream(false).await;
        let disabled: HashSet<String> = self.config.disabled_models().into_iter().collect();
        let known: HashSet<String> = self
            .known_ids()
            .into_iter()
            .chain(upstream.models.iter().map(|m| m.id.clone()))
            .collect();

        if request.models.is_empty() && !upstream.ok {
            let reason = upstream
                .error
                .unwrap_or_else(|| "Open WebUI model source is unavailable".into());
            return sync_failed(self.settings_path(), format!("Cannot sync models: {reason}"));
        }
        if request.models.is_empty() && upstream.models.is_empty() {
            return sync_failed(
                self.settings_path(),
                "Open WebUI returned no models; refusing to clear the DSH provider".into(),
            );
        }

        let requested: Vec<String> = if request.models.is_empty() {
            upstream.models.iter().map(|m| m.id.clone()).collect()
        } else {
            dedupe(request.models.clone())
        };
        for id in &requested {
            if !known.contains(id) {
                return sync_failed(
                    self.settings_path(),
                    format!("Unknown model '{id}'; refresh the model list first"),
                );
            }
        }
        let targets: Vec<String> = requested
            .into_iter()
            .filter(|id| !disabled.contains(id))
            .collect();

        if request.probe && !targets.is_empty() {
            self.run_probe_locked(&targets, true).await;
        }

        let mut levels: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for id in &targets {
            if let Ok(Some(probe)) = self.usage.probe(id) {
                levels.insert(id.clone(), probe.levels.unwrap_or_default());
            }
        }
        match profile::sync_profile_models(
            self.paths.profile_patch.as_deref(),
            &targets,
            &levels,
        ) {
            Ok(outcome) => {
                if let Err(error) = profile::sync_profile_auth(
                    self.paths.profile_patch.as_deref(),
                    &self.config.inbound_api_key(),
                ) {
                    return sync_failed(self.settings_path(), error);
                }
                let message = if outcome.changed {
                    format!(
                        "Synced {} model(s) to the DSH profile (+{} added, {} updated, -{} removed)",
                        targets.len(),
                        outcome.added.len(),
                        outcome.updated.len(),
                        outcome.removed.len()
                    )
                } else {
                    format!("DSH profile already matches the {} selected model(s)", targets.len())
                };
                SyncResult {
                    ok: true,
                    message,
                    added: outcome.added,
                    removed: outcome.removed,
                    updated: outcome.updated,
                    provider: Some("chat2api".into()),
                    settings_path: self.settings_path(),
                }
            }
            Err(error) => sync_failed(self.settings_path(), error),
        }
    }

    pub fn patch_config(&self, patch: &ConfigPatch) -> Result<ConfigResponse, String> {
        let locked = self.config.view().locked_fields;
        let mut clean = patch.clone();
        let is_locked = |name: &str| locked.iter().any(|field| field == name);
        if is_locked("baseUrl") {
            clean.base_url = None;
        }
        if is_locked("enabled") {
            clean.enabled = None;
        }
        if is_locked("retentionDays") {
            clean.retention_days = None;
        }
        if is_locked("apiKey") {
            clean.api_key = None;
            clean.clear_api_key = None;
        }
        if let Some(url) = &clean.base_url {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                validate_base_url(trimmed)?;
            }
        }
        let old_base = self.config.base_url();
        let old_key = self.config.inbound_api_key();
        self.config.patch(&clean)?;
        let new_base = self.config.base_url();
        if old_key != self.config.inbound_api_key() {
            profile::sync_profile_auth(
                self.paths.profile_patch.as_deref(),
                &self.config.inbound_api_key(),
            )?;
        }
        if old_base != new_base {
            self.invalidate_models(true);
        }
        Ok(ConfigResponse {
            config: self.config.view(),
            restart_required: self.config.restart_required(),
        })
    }

    pub async fn login(&self, request: &LoginRequest) -> LoginResult {
        let base = self.config.base_url();
        let result = match self.credentials.login(&base, request, &self.http).await {
            Ok(result) => result,
            Err(message) => LoginResult {
                ok: false,
                message,
                credential_state: self.credentials.state(&base).0,
            },
        };
        if result.ok {
            // Re-fetch models with the freshly saved credential on the next page.
            self.invalidate_models(false);
        }
        result
    }

    /// Apply the DSH Settings > Plugins row. Base URL, enablement, retention and
    /// inbound key take effect immediately; host/port are fixed for this process.
    pub fn apply_row_overrides(&self, rows: crate::config::RowOverrides) {
        let old_base = self.config.base_url();
        let old_key = self.config.inbound_api_key();
        self.config.set_row_overrides(rows);
        let new_base = self.config.base_url();
        if old_base != new_base {
            self.invalidate_models(true);
        }
        if old_key != self.config.inbound_api_key() {
            if let Err(err) = profile::sync_profile_auth(
                self.paths.profile_patch.as_deref(),
                &self.config.inbound_api_key(),
            ) {
                eprintln!("[owui] could not update DSH provider Authorization: {err}");
            }
        }
    }

    pub fn effort_snapshot(&self) -> EffortResponse {
        EffortResponse {
            probed: self.usage.probes().unwrap_or_default(),
            probe_levels: PROBE_LEVELS.iter().map(|s| s.to_string()).collect(),
        }
    }

    pub async fn probe_models(self: &Arc<Self>, requested: Vec<String>, force: bool) -> EffortResponse {
        let mut models = dedupe(requested);
        if models.is_empty() {
            models = self.available_ids();
            if models.is_empty() {
                let _ = self.refresh_upstream(false).await;
                models = self.available_ids();
            }
        }
        self.run_probe_locked(&models, force).await
    }

    async fn run_probe_locked(self: &Arc<Self>, models: &[String], force: bool) -> EffortResponse {
        let _probe_guard = self.probe_lock.lock().await;
        let todo: Vec<String> = models
            .iter()
            .filter(|id| {
                force
                    || self
                        .usage
                        .probe(id)
                        .ok()
                        .flatten()
                        .and_then(|probe| probe.levels)
                        .is_none()
            })
            .cloned()
            .collect();
        self.probe_targets(&todo).await;
        self.effort_snapshot()
    }

    async fn probe_targets(self: &Arc<Self>, targets: &[String]) {
        if targets.is_empty() {
            return;
        }
        stream::iter(targets.iter().cloned())
            .for_each_concurrent(PROBE_CONCURRENCY, |model| async move {
                let (levels, error) = self.probe_one(&model).await;
                if let Err(error) = self
                    .usage
                    .save_probe(&model, &levels, error.as_deref())
                {
                    eprintln!("[owui] cannot save effort probe for {model}: {error}");
                }
            })
            .await;
    }

    async fn probe_one(self: &Arc<Self>, model: &str) -> (Vec<String>, Option<String>) {
        let base = self.config.base_url();
        if !base_url_configured(&base) {
            return (
                Vec::new(),
                Some("Set the Open WebUI base URL before probing reasoning levels".into()),
            );
        }
        let Some(credential) = self.credentials.credential_for(&base) else {
            return (
                Vec::new(),
                Some(format!("Not signed in to {base}; add a credential first")),
            );
        };
        let url = format!("{base}/api/chat/completions");
        let mut levels = Vec::new();
        for level in PROBE_LEVELS {
            let body = json!({
                "model": model,
                "messages": [{ "role": "user", "content": "ping" }],
                "max_tokens": 1,
                "stream": false,
                "reasoning_effort": level,
            });
            let response = self
                .http
                .post(&url)
                .bearer_auth(&credential.value)
                .timeout(Duration::from_secs(45))
                .json(&body)
                .send()
                .await;
            match response {
                Ok(response) => {
                    let status = response.status();
                    if status.is_success() {
                        levels.push((*level).to_string());
                        self.credentials.mark_ok(&base);
                    } else if status.as_u16() == 400 || status.as_u16() == 422 {
                        // This level is not supported by the model.
                    } else {
                        let code = status.as_u16();
                        if code == 401 || code == 403 {
                            self.credentials.mark_stale(&base);
                            self.maybe_auto_browser_login("credential-rejected");
                        }
                        let text = response.text().await.unwrap_or_default();
                        return (
                            levels,
                            Some(format!(
                                "Probe failed for {level} (HTTP {code}): {}",
                                truncate_detail(&text)
                            )),
                        );
                    }
                }
                Err(error) => {
                    return (
                        levels,
                        Some(format!("Probe request for {level} failed: {error}")),
                    );
                }
            }
        }
        (levels, None)
    }

    /// Record one completed (or failed) chat request in the usage database and
    /// the in-memory status counters.
    pub fn finish_request(&self, mut item: NewUsage) {
        if item.ts == 0.0 {
            item.ts = chrono::Utc::now().timestamp() as f64;
        }
        if item.model.trim().is_empty() {
            item.model = "unknown".into();
        }
        if let Err(error) = self.usage.record(&item, self.config.retention_days()) {
            eprintln!("[owui] cannot record usage: {error}");
        }
        let at = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        let failed = !(200..300).contains(&item.status);
        {
            let mut stats = self.stats.lock().unwrap();
            stats.requests += 1;
            if item.is_stream {
                stats.stream_requests += 1;
            }
            if failed {
                stats.errors += 1;
            }
            stats.last_model = Some(item.model.clone());
            stats.last_status = Some(item.status);
            stats.last_request_at = Some(at.clone());
        }
        if failed {
            let detail = item
                .error
                .clone()
                .unwrap_or_else(|| format!("Request failed with status {}", item.status));
            self.push_error(ErrorNote {
                at,
                source: "chat".into(),
                status: item.status,
                detail: truncate_detail(&detail),
            });
        }
    }

    pub fn push_error(&self, note: ErrorNote) {
        let mut ring = self.recent_errors.lock().unwrap();
        ring.push_front(note);
        while ring.len() > ERROR_RING {
            ring.pop_back();
        }
    }

    pub fn usage_report(&self, range: &str, limit: i64) -> Result<UsageReport, String> {
        self.usage.report(range, limit)
    }

    pub fn save_prices(&self, body: &PricesResponse) -> Result<PricesFile, String> {
        self.usage.save_prices(body)
    }

    /// Called after the listener is bound. `port` is the real, bound port (an
    /// ephemeral one when the config asked for 0), which is what browsers put
    /// in Origin.
    pub fn set_bound_addr(&self, host: &str, port: u16) {
        *self.bound.write().unwrap() = (host.to_string(), port);
    }

    /// The complete inbound gate. See `guard.rs` for the rules; keeping them in
    /// a pure module makes them testable without a socket.
    pub fn public_check(&self, method: &str, headers: &HeaderMap) -> Result<(), AuthError> {
        let own = {
            let bound = self.bound.read().unwrap();
            crate::guard::own_origins(&bound.0, bound.1)
        };
        crate::guard::check_request(method, headers, &own, &self.config.inbound_api_key())
            .map_err(|refusal| AuthError::new(refusal.status, refusal.reason))
    }
}

fn sync_failed(settings_path: Option<String>, message: String) -> SyncResult {
    SyncResult {
        ok: false,
        message,
        added: Vec::new(),
        removed: Vec::new(),
        updated: Vec::new(),
        provider: Some("chat2api".into()),
        settings_path,
    }
}

fn dedupe(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && seen.insert(value.clone()))
        .collect()
}

fn parse_upstream_models(value: &Value) -> Vec<UpstreamModel> {
    let items = value
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let Some(id) = item
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| item.get("model").and_then(Value::as_str))
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(id)
            .to_string();
        let owned_by = item
            .get("owned_by")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);
        let context_length = ["context_length", "contextLength", "max_context_length"]
            .iter()
            .find_map(|key| item.get(key))
            .and_then(|value| {
                value
                    .as_i64()
                    .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
            });
        out.push(UpstreamModel {
            id: id.to_string(),
            name,
            owned_by,
            context_length,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn models_parser_reads_standard_open_webui_shape() {
        let parsed = parse_upstream_models(&json!({
            "data": [
                {"id": "alpha", "name": "Alpha", "owned_by": "local", "context_length": 32768},
                {"id": "alpha", "name": "duplicate"},
                {"id": "", "name": "missing id"},
                {"model": "beta"}
            ]
        }));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "alpha");
        assert_eq!(parsed[0].context_length, Some(32768));
        assert_eq!(parsed[1].id, "beta");
    }
}
