use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, RwLock},
};

use owui_core::{AppConfig, ConfigPatch, ConfigView};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_BASE_URL: &str = "https://your-open-webui.example.com";
pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT: u16 = 8000;

#[derive(Debug, Clone)]
pub struct Paths {
    pub home: PathBuf,
    pub config: PathBuf,
    pub token: PathBuf,
    pub usage_db: PathBuf,
    pub prices: PathBuf,
    pub ui_dir: PathBuf,
    pub profile_patch: Option<PathBuf>,
}

impl Paths {
    pub fn from_env() -> Self {
        let home = std::env::var_os("DSH_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .or_else(|| std::env::var_os("HOME"))
                    .map(|h| PathBuf::from(h).join(".dsh"))
            })
            .unwrap_or_else(|| PathBuf::from(".dsh"));
        let profile_patch = std::env::var_os("OWUI_DSH_PROFILE_PATCH").map(PathBuf::from);
        Self {
            config: home.join("dsh-owui-chat2api-control.json"),
            token: home.join("dsh-owui-chat2api-token.json"),
            usage_db: std::env::var_os("DSH_OWUI_USAGE_DB")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("dsh-owui-chat2api-usage.db")),
            prices: home.join("dsh-owui-chat2api-prices.json"),
            ui_dir: std::env::var_os("OWUI_UI_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("dist/ui")),
            profile_patch,
            home,
        }
    }
}

/// Values explicitly set in the DSH Settings > Plugins row. A field that stays
/// at the row's declared default is not sent by the host, so the control file
/// (or the panel) decides.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowOverrides {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub retention_days: Option<i64>,
    #[serde(default)]
    pub api_key: Option<String>,
}

impl RowOverrides {
    pub fn from_json(raw: &str) -> Self {
        if raw.trim().is_empty() {
            return Self::default();
        }
        match serde_json::from_str::<Self>(raw) {
            Ok(v) => v,
            Err(err) => {
                eprintln!("[owui] ignoring invalid OWUI_ROW_JSON: {err}");
                Self::default()
            }
        }
    }

    fn locked_fields(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.base_url.is_some() {
            out.push("baseUrl".into());
        }
        if self.host.is_some() {
            out.push("host".into());
        }
        if self.port.is_some() {
            out.push("port".into());
        }
        if self.enabled.is_some() {
            out.push("enabled".into());
        }
        if self.retention_days.is_some() {
            out.push("retentionDays".into());
        }
        if self.api_key.is_some() {
            out.push("apiKey".into());
        }
        out
    }
}

pub struct ConfigStore {
    path: PathBuf,
    file: Mutex<AppConfig>,
    rows: RwLock<RowOverrides>,
    bind_host: String,
    bind_port: u16,
    data_dir: String,
}

impl ConfigStore {
    pub fn load(paths: &Paths, row_json: &str) -> Self {
        let file = load_control(&paths.config);
        let rows = RowOverrides::from_json(row_json);
        let bind_host = std::env::var("OWUI_BIND_HOST")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                rows.host
                    .clone()
                    .unwrap_or_else(|| raw_host(&paths.config).unwrap_or_else(|| DEFAULT_HOST.into()))
            });
        let bind_port = std::env::var("OWUI_BIND_PORT")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| {
                rows.port
                    .unwrap_or_else(|| raw_port(&paths.config).unwrap_or(DEFAULT_PORT))
            });
        Self {
            path: paths.config.clone(),
            file: Mutex::new(file),
            rows: RwLock::new(rows),
            bind_host,
            bind_port,
            data_dir: paths.home.to_string_lossy().into_owned(),
        }
    }

    pub fn base_url(&self) -> String {
        let rows = self.rows.read().unwrap();
        if let Some(v) = &rows.base_url {
            return normalize_base_url(v);
        }
        normalize_base_url(&self.file.lock().unwrap().base_url)
    }

    pub fn enabled(&self) -> bool {
        if let Some(v) = self.rows.read().unwrap().enabled {
            return v;
        }
        self.file.lock().unwrap().enabled
    }

    pub fn retention_days(&self) -> i64 {
        if let Some(v) = self.rows.read().unwrap().retention_days {
            return v.max(0);
        }
        self.file.lock().unwrap().retention_days.max(0)
    }

    pub fn inbound_api_key(&self) -> String {
        if let Some(v) = self.rows.read().unwrap().api_key.clone() {
            return v.trim().to_string();
        }
        self.file.lock().unwrap().api_key.trim().to_string()
    }

    pub fn disabled_models(&self) -> Vec<String> {
        self.file.lock().unwrap().disabled_models.clone()
    }

    pub fn bind_host(&self) -> &str {
        &self.bind_host
    }

    pub fn bind_port(&self) -> u16 {
        self.bind_port
    }

    pub fn view(&self) -> ConfigView {
        let locked_fields = self.rows.read().unwrap().locked_fields();
        ConfigView {
            base_url: self.base_url(),
            enabled: self.enabled(),
            retention_days: self.retention_days(),
            api_key_set: !self.inbound_api_key().is_empty(),
            disabled_models: self.disabled_models(),
            host: self.bind_host.clone(),
            port: self.bind_port,
            data_dir: self.data_dir.clone(),
            locked_fields,
        }
    }

    /// Update persistent control-file settings. Row-owned fields still win when
    /// read back through the effective getters above.
    pub fn patch(&self, patch: &ConfigPatch) -> Result<(), String> {
        let mut cfg = self.file.lock().unwrap();
        if let Some(v) = &patch.base_url {
            cfg.base_url = normalize_base_url(v);
        }
        if let Some(v) = &patch.api_key {
            cfg.api_key = v.trim().to_string();
        }
        if patch.clear_api_key == Some(true) {
            cfg.api_key.clear();
        }
        if let Some(v) = patch.enabled {
            cfg.enabled = v;
        }
        if let Some(v) = patch.retention_days {
            cfg.retention_days = v.clamp(0, 36500);
        }
        if let Some(v) = &patch.disabled_models {
            let mut cleaned: Vec<String> = v
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            cleaned.sort();
            cleaned.dedup();
            cfg.disabled_models = cleaned;
        }
        save_control(&self.path, &cfg)
    }

    pub fn set_disabled_models(&self, disabled: Vec<String>) -> Result<(), String> {
        let mut cfg = self.file.lock().unwrap();
        cfg.disabled_models = disabled;
        save_control(&self.path, &cfg)
    }

    pub fn set_row_overrides(&self, row: RowOverrides) {
        *self.rows.write().unwrap() = row;
    }

    pub fn restart_required(&self) -> bool {
        let rows = self.rows.read().unwrap();
        if let Some(h) = &rows.host {
            if h != &self.bind_host {
                return true;
            }
        }
        if let Some(p) = rows.port {
            if p != self.bind_port {
                return true;
            }
        }
        false
    }
}

fn load_control(path: &Path) -> AppConfig {
    let mut cfg = AppConfig::default();
    let raw = match fs::read_to_string(path) {
        Ok(v) => v,
        Err(_) => return cfg,
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(err) => {
            eprintln!("[owui] cannot parse {}: {err}", path.display());
            return cfg;
        }
    };
    if let Some(v) = value.get("baseUrl").and_then(Value::as_str) {
        cfg.base_url = v.to_string();
    }
    if let Some(v) = value.get("apiKey") {
        cfg.api_key = v.as_str().unwrap_or("").to_string();
    }
    if let Some(v) = value.get("enabled").and_then(Value::as_bool) {
        cfg.enabled = v;
    } else if let Some(v) = value.get("autoStart").and_then(Value::as_bool) {
        cfg.enabled = v;
    }
    if let Some(v) = value.get("retentionDays").and_then(Value::as_i64) {
        cfg.retention_days = v.max(0);
    }
    if let Some(v) = value.get("disabledModels").and_then(Value::as_array) {
        cfg.disabled_models = v
            .iter()
            .filter_map(Value::as_str)
            .map(ToString::to_string)
            .collect();
    }
    cfg
}

fn raw_host(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value
        .get("host")
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

fn raw_port(path: &Path) -> Option<u16> {
    let raw = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
}

fn save_control(path: &Path, cfg: &AppConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    // The 0.11 control file also holds `host`, `port` and other keys this
    // struct does not model (the listener still reads host/port at startup).
    // Preserve keys we do not own instead of silently dropping user settings
    // on the first panel save.
    let mut value = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    value.insert("enabled".into(), serde_json::json!(cfg.enabled));
    value.insert("baseUrl".into(), serde_json::json!(cfg.base_url));
    value.insert("apiKey".into(), serde_json::json!(cfg.api_key));
    value.insert("retentionDays".into(), serde_json::json!(cfg.retention_days));
    value.insert("disabledModels".into(), serde_json::json!(cfg.disabled_models));
    // `enabled` supersedes the legacy autoStart; keeping both would leave two
    // fields that disagree on the next write.
    value.remove("autoStart");
    let text = serde_json::to_string_pretty(&Value::Object(value)).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

pub fn normalize_base_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

pub fn base_url_configured(url: &str) -> bool {
    let s = url.trim().to_lowercase();
    !s.is_empty()
        && s != DEFAULT_BASE_URL
        && !s.starts_with("your-")
        && !s.starts_with("example.")
        && !s.starts_with('<')
}

/// Find the DSH profile patch that contains our plugin row. The host passes this
/// explicitly when it can; the scan is a convenience for standalone runs.
pub fn discover_profile_patch(home: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("OWUI_DSH_PROFILE_PATCH").map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
    let profiles = home.join("profiles");
    let Ok(entries) = fs::read_dir(&profiles) else {
        return None;
    };
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path().join("cordis.patch.yml"))
        // The profile patch itself does not name the plugin (the bundle's own
        // cordis.patch.yml inserts the row), but it does hold the provider
        // block declaring the local chat2api base URL.
        .filter(|p| {
            p.is_file()
                && fs::read_to_string(p)
                    .map(|s| s.contains("chat2api"))
                    .unwrap_or(false)
        })
        .collect();
    found.sort();
    found.pop()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_base_url() {
        assert_eq!(normalize_base_url(" https://x.test/ "), "https://x.test");
        assert!(!base_url_configured(DEFAULT_BASE_URL));
        assert!(base_url_configured("https://chat.example.org"));
    }

    #[test]
    fn saving_control_keeps_listener_fields_and_drops_auto_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("control.json");
        fs::write(
            &path,
            r#"{"host":"0.0.0.0","port":9123,"autoStart":true,"baseUrl":"https://a.example","other":"keep"}"#,
        )
        .unwrap();
        let mut cfg = AppConfig::default();
        cfg.base_url = "https://b.example".into();
        cfg.enabled = false;
        save_control(&path, &cfg).unwrap();
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["host"], "0.0.0.0");
        assert_eq!(saved["port"], 9123);
        assert_eq!(saved["other"], "keep");
        assert_eq!(saved["enabled"], false);
        assert_eq!(saved["baseUrl"], "https://b.example");
        assert!(saved.get("autoStart").is_none());
    }
}
