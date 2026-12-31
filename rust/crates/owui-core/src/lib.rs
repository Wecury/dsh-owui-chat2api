//! Shared wire model between the Rust backend and the Rust (WASM) control panel.
//!
//! The types here are deliberately transport-only: no storage, HTTP, or DOM
//! concerns leak into this crate. Every field uses camelCase on the wire because
//! the panel and host bridge talk JSON directly.

use serde::{Deserialize, Serialize};

pub const CONFIG_VERSION: u32 = 2;

fn default_true() -> bool {
    true
}

fn default_retention() -> i64 {
    365
}

fn default_base_url() -> String {
    "https://your-open-webui.example.com".into()
}

/// Persistent settings, stored in `<DSH_HOME>/dsh-owui-chat2api-control.json`.
///
/// The fields match the legacy control file where they overlap (`baseUrl`,
/// `apiKey`, `retentionDays`, `disabledModels`). `enabled` supersedes the old
/// shell-level `autoStart`: the Rust service now always runs while the DSH
/// plugin is mounted, and `enabled` decides whether the public proxy admits
/// work. Reading a legacy `autoStart` is supported.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_true", alias = "autoStart")]
    pub enabled: bool,
    #[serde(default = "default_retention")]
    pub retention_days: i64,
    #[serde(default)]
    pub disabled_models: Vec<String>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            base_url: default_base_url(),
            api_key: String::new(),
            enabled: true,
            retention_days: default_retention(),
            disabled_models: Vec::new(),
        }
    }
}

/// Complete configuration for the control panel. Secrets are never sent back:
/// the panel only learns whether one is present.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigView {
    pub base_url: String,
    pub enabled: bool,
    pub retention_days: i64,
    pub api_key_set: bool,
    pub disabled_models: Vec<String>,
    pub host: String,
    pub port: u16,
    pub data_dir: String,
    /// Fields explicitly set in the DSH plugin settings row. Those win over
    /// the panel-controlled values and are shown as locked in the UI.
    #[serde(default)]
    pub locked_fields: Vec<String>,
}

/// Partial configuration update from the panel. `api_key` is only changed when
/// supplied; `clear_api_key` removes it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigPatch {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub retention_days: Option<i64>,
    #[serde(default)]
    pub disabled_models: Option<Vec<String>>,
}

/// A login or credential update. `mode` keeps the UI explicit:
/// - `apiKey`: paste an Open WebUI API key (preferred, long lived)
/// - `token`: paste an Open WebUI JWT
/// - `password`: exchange email + password for a JWT via `/api/auths/signin`
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub mode: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    pub ok: bool,
    pub message: String,
    #[serde(default)]
    pub credential_state: String,
}

/// State of the local-browser sign-in workflow. `state` is one of
/// `idle`, `running`, `succeeded`, `failed`. The snapshot is in-memory only.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserLoginSnapshot {
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub message: String,
    /// `manual`, `startup` or `credential-rejected`
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

impl Default for BrowserLoginSnapshot {
    fn default() -> Self {
        Self {
            state: "idle".into(),
            message: String::new(),
            reason: String::new(),
            started_at: None,
            finished_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub version: String,
    pub uptime_secs: i64,
    pub service_enabled: bool,
    pub base_url: String,
    pub credential_present: bool,
    pub credential_url: String,
    pub credential_state: String,
    pub credential_checked_at: Option<i64>,
    pub models_cached: usize,
    pub requests: u64,
    pub stream_requests: u64,
    pub errors: u64,
    pub last_model: Option<String>,
    pub last_status: Option<i64>,
    pub last_request_at: Option<String>,
    pub recent_errors: Vec<ErrorNote>,
    pub db_path: String,
    pub settings_path: Option<String>,
    #[serde(default)]
    pub browser_login: BrowserLoginSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorNote {
    pub at: String,
    pub source: String,
    pub status: i64,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRow {
    pub id: String,
    pub name: String,
    pub owned_by: Option<String>,
    pub context_length: Option<i64>,
    /// `None` = not probed yet, `Some([])` = probed and rejected every level.
    pub levels: Option<Vec<String>>,
    pub probed_at: Option<f64>,
    pub declared: bool,
    pub disabled: bool,
    pub calls_today: i64,
    pub in_tokens_today: i64,
    pub out_tokens_today: i64,
    pub cost_today: Option<f64>,
    pub price: Option<PriceEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsResponse {
    pub models: Vec<ModelRow>,
    pub currency: String,
    pub probe_levels: Vec<String>,
    pub settings_path: Option<String>,
    pub upstream_ok: bool,
    pub upstream_error: Option<String>,
    pub stale: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelToggle {
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortProbe {
    pub model: String,
    pub levels: Option<Vec<String>>,
    pub at: Option<f64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortResponse {
    pub probed: Vec<EffortProbe>,
    pub probe_levels: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct PriceEntry {
    pub input: f64,
    pub cached: f64,
    pub output: f64,
}

impl PriceEntry {
    pub fn cost(&self, input: i64, cached: i64, output: i64) -> f64 {
        let million = 1_000_000.0;
        // Cached tokens are a subset of input tokens in the OpenAI usage shape.
        let fresh = (input - cached).max(0) as f64;
        (fresh * self.input + cached as f64 * self.cached + output as f64 * self.output) / million
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PricesFile {
    #[serde(default)]
    pub currency: String,
    #[serde(default)]
    pub prices: std::collections::BTreeMap<String, PriceEntry>,
}

impl Default for PricesFile {
    fn default() -> Self {
        Self {
            currency: String::new(),
            prices: Default::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricesResponse {
    pub currency: String,
    pub prices: std::collections::BTreeMap<String, PriceEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub calls: i64,
    pub in_tokens: i64,
    pub out_tokens: i64,
    pub cached_tokens: i64,
    pub latency_ms: i64,
    pub errors: i64,
    pub estimated_calls: i64,
    pub cache_reported_calls: i64,
    pub ttft_ms: i64,
    pub ttft_calls: i64,
    pub stream_calls: i64,
    pub reasoning_tokens: i64,
    pub reasoning_reported_calls: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub model: String,
    pub summary: UsageSummary,
    #[serde(default)]
    pub cost: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsage {
    pub day: String,
    pub calls: i64,
    pub in_tokens: i64,
    pub out_tokens: i64,
    pub cached_tokens: i64,
    pub ttft_ms: i64,
    pub ttft_calls: i64,
    pub reasoning_tokens: i64,
    pub latency_ms: i64,
    pub errors: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    pub id: i64,
    pub ts: f64,
    pub model: Option<String>,
    pub in_tokens: i64,
    pub out_tokens: i64,
    pub cached_tokens: i64,
    pub latency_ms: i64,
    pub status: i64,
    pub is_stream: bool,
    pub estimated: bool,
    pub error: Option<String>,
    pub cache_reported: bool,
    pub ttft_ms: i64,
    pub reasoning_tokens: i64,
    pub reasoning_reported: bool,
    #[serde(default)]
    pub cost: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub range: String,
    #[serde(default)]
    pub summary: Option<UsageSummary>,
    pub per_model: Vec<ModelUsage>,
    pub daily: Vec<DailyUsage>,
    #[serde(default)]
    pub rows: Option<Vec<UsageRow>>,
    pub currency: String,
    pub generated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub probe: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub ok: bool,
    pub message: String,
    #[serde(default)]
    pub added: Vec<String>,
    #[serde(default)]
    pub removed: Vec<String>,
    #[serde(default)]
    pub updated: Vec<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub settings_path: Option<String>,
}

/// What the backend returns for `/internal/api/config` and friends.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigResponse {
    pub config: ConfigView,
    pub restart_required: bool,
}

/// Public health payload for the host bridge.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub service: String,
    pub version: String,
    pub enabled: bool,
    pub pid: u32,
}

pub const PROBE_LEVELS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];
