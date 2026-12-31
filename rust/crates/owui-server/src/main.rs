mod browser_login;
mod chat;
mod config;
mod credentials;
mod guard;
mod ir;
mod profile;
mod routes;
mod state;
mod usage;

use std::{
    fs,
    path::{Path as FsPath, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::Value;
use tokio::net::TcpListener;

use crate::{config::Paths, state::AppState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo<'a> {
    host: &'a str,
    port: u16,
    token: &'a str,
    pid: u32,
    version: &'a str,
    started_at: f64,
    home: String,
}

struct RuntimeFileGuard {
    path: PathBuf,
    pid: u32,
}

impl Drop for RuntimeFileGuard {
    fn drop(&mut self) {
        let Ok(text) = fs::read_to_string(&self.path) else {
            return;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            return;
        };
        if value.get("pid").and_then(Value::as_u64) == Some(self.pid as u64) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("[owui] {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let mut paths = Paths::from_env();
    std::fs::create_dir_all(&paths.home)
        .map_err(|error| format!("cannot create {}: {error}", paths.home.display()))?;

    let internal_token = std::env::var("OWUI_INTERNAL_TOKEN")
        .ok()
        .map(|token| token.trim().to_string())
        .filter(|token| token.len() >= 16)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let state = AppState::new(paths.clone(), internal_token.clone())?;
    paths = state.paths.clone();

    let mut host = state.config.bind_host().trim().to_string();
    if host.eq_ignore_ascii_case("localhost") {
        host = "127.0.0.1".into();
    }
    let port = state.config.bind_port();
    let listener = TcpListener::bind((host.as_str(), port))
        .await
        .map_err(|error| {
            format!(
                "cannot listen on {host}:{port}: {error}. Is another owui-server already using this port?"
            )
        })?;
    let local = listener
        .local_addr()
        .map_err(|error| format!("cannot read the listener address: {error}"))?;
    let bound_port = local.port();
    // The origin gate must compare against the address this process actually
    // bound (port 0 becomes an ephemeral port), not what the config requested.
    state.set_bound_addr(&host, bound_port);

    let runtime_path = std::env::var_os("OWUI_RUNTIME_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| paths.home.join("dsh-owui-chat2api-runtime.json"));
    let started_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0);
    let info = RuntimeInfo {
        host: &host,
        port: bound_port,
        token: &internal_token,
        pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION"),
        started_at,
        home: paths.home.to_string_lossy().into_owned(),
    };
    write_runtime_file(&runtime_path, &info)?;
    let _runtime_guard = RuntimeFileGuard {
        path: runtime_path.clone(),
        pid: std::process::id(),
    };

    let app = routes::router(state.clone());
    println!(
        "[owui] listening on http://{host}:{bound_port} (pid {})",
        std::process::id()
    );
    println!(
        "[owui] UI dir: {}, profile: {}, control: {}",
        paths.ui_dir.display(),
        paths
            .profile_patch
            .as_ref()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "<auto>".into()),
        paths.config.display()
    );

    // Validate the saved upstream credential once after startup; when it is
    // missing or rejected this opens the local-browser sign-in window. It is
    // deliberately a background task so the HTTP listener is available now.
    let startup_state = state.clone();
    tokio::spawn(async move {
        startup_state.startup_credential_check().await;
    });

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|error| format!("server stopped with an error: {error}"))?;
    Ok(())
}

fn write_runtime_file(path: &FsPath, info: &RuntimeInfo<'_>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
    }
    let text = serde_json::to_string_pretty(info).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .map_err(|error| format!("cannot write {}: {error}", path.display()))?;
        file.write_all(text.as_bytes())
            .map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(path, text)
            .map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
