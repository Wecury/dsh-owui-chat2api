//! Local-browser sign-in for Open WebUI.
//!
//! This is the Rust equivalent of the old Python Playwright flow: open the
//! machine's default browser (Edge/Chrome/Brave/...) with a persistent,
//! plugin-owned profile, let the user finish the upstream login (including
//! SSO), then read the Open WebUI token from `localStorage` through the
//! Chromium DevTools Protocol and verify it against `/api/models`.
//!
//! Why not just use the system default browser via `start`/`xdg-open`? A
//! browser opened that way exposes no way to read the page's localStorage.
//! Chromium's `--remote-debugging-port=0` gives us a loopback-only CDP
//! endpoint; the port goes into `<profile>/DevToolsActivePort` so no fixed
//! port is needed. We do NOT pass `--remote-allow-origins=*`: the local
//! WebSocket client sends no Origin header, and not opening CDP to arbitrary
//! web origins is the safer default.
//!
//! A dedicated `--user-data-dir` is essential: it lets the upstream SSO session
//! survive between runs (so a later expiry is often silent) without touching
//! the user's normal browser profile. It lives under DSH_HOME and is never
//! bundled or copied anywhere else.

use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::time::{sleep, timeout, Instant};
use tokio_tungstenite::{connect_async, tungstenite::Message};

const LAUNCH_TIMEOUT: Duration = Duration::from_secs(20);
const CDP_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone)]
pub struct BrowserCandidate {
    pub name: String,
    pub path: PathBuf,
}

fn push_if_file(out: &mut Vec<BrowserCandidate>, name: &str, path: PathBuf) {
    if path.is_file() {
        out.push(BrowserCandidate {
            name: name.to_string(),
            path,
        });
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn windows_default_browser() -> Option<PathBuf> {
    let key = r"HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice";
    let output = Command::new("reg")
        .args(["query", key, "/v", "ProgId"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let prog_id = text
        .lines()
        .find(|line| line.contains("ProgId"))
        .and_then(|line| line.split_whitespace().last())
        .map(str::trim)?;
    let command_key = format!("HKCR\\{prog_id}\\shell\\open\\command");
    let output = Command::new("reg")
        .args(["query", &command_key, "/ve"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let value = text
        .lines()
        .find(|line| line.contains("REG_SZ"))
        .and_then(|line| line.split("REG_SZ").nth(1))
        .map(str::trim)?;
    let path = if let Some(rest) = value.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        value.split_whitespace().next()?
    };
    let path = PathBuf::from(path);
    path.is_file().then_some(path)
}

fn is_chromium_browser(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    ["chrome", "msedge", "brave", "chromium", "vivaldi", "opera"]
        .iter()
        .any(|needle| name.contains(needle))
}

fn browser_candidates() -> Vec<BrowserCandidate> {
    let mut out = Vec::new();

    #[cfg(target_os = "windows")]
    {
        let mut roots: Vec<PathBuf> = Vec::new();
        for key in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
            if let Some(value) = std::env::var_os(key) {
                roots.push(PathBuf::from(value));
            }
        }
        let entries: &[(&str, &str)] = &[
            (
                r"Microsoft\Edge\Application\msedge.exe",
                "Microsoft Edge",
            ),
            (
                r"Google\Chrome\Application\chrome.exe",
                "Google Chrome",
            ),
            (
                r"BraveSoftware\Brave-Browser\Application\brave.exe",
                "Brave",
            ),
            (r"Chromium\Application\chrome.exe", "Chromium"),
            (r"Vivaldi\Application\vivaldi.exe", "Vivaldi"),
            (r"Programs\Opera\opera.exe", "Opera"),
        ];
        for root in &roots {
            for (relative, name) in entries {
                push_if_file(&mut out, name, root.join(relative));
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let entries = [
            (
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                "Google Chrome",
            ),
            (
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "Microsoft Edge",
            ),
            (
                "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
                "Brave",
            ),
            (
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
                "Chromium",
            ),
            (
                "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
                "Vivaldi",
            ),
        ];
        for (path, name) in entries {
            push_if_file(&mut out, name, PathBuf::from(path));
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let names = [
            ("google-chrome-stable", "Google Chrome"),
            ("google-chrome", "Google Chrome"),
            ("chromium", "Chromium"),
            ("chromium-browser", "Chromium"),
            ("microsoft-edge-stable", "Microsoft Edge"),
            ("microsoft-edge", "Microsoft Edge"),
            ("brave-browser", "Brave"),
            ("vivaldi-stable", "Vivaldi"),
        ];
        for (binary, name) in names {
            if let Some(path) = find_on_path(&[binary]) {
                push_if_file(&mut out, name, path);
            }
        }
        for (path, name) in [
            ("/snap/bin/chromium", "Chromium"),
            ("/usr/bin/chromium", "Chromium"),
            ("/usr/bin/google-chrome", "Google Chrome"),
            ("/usr/bin/microsoft-edge", "Microsoft Edge"),
        ] {
            push_if_file(&mut out, name, PathBuf::from(path));
        }
    }

    out
}

/// The default browser is preferred when it is Chromium-based (Edge, Chrome,
/// Brave, Vivaldi, ...). Otherwise fall back to an installed Chromium-family
/// browser, because only those expose the CDP interface this login flow needs.
pub fn find_browser() -> Option<BrowserCandidate> {
    #[cfg(target_os = "windows")]
    {
        if let Some(path) = windows_default_browser() {
            if is_chromium_browser(&path) {
                let name = path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .unwrap_or("Chromium browser")
                    .to_string();
                return Some(BrowserCandidate { name, path });
            }
        }
    }
    browser_candidates().into_iter().next()
}

fn read_devtools_port(path: &Path) -> Option<(u16, String)> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    let port = lines.next()?.trim().parse::<u16>().ok()?;
    let ws_path = lines.next()?.trim().to_string();
    if port == 0 || ws_path.is_empty() {
        return None;
    }
    Some((port, ws_path))
}

async fn cdp_http_alive(http: &reqwest::Client, port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/json/version");
    match http
        .get(url)
        .timeout(Duration::from_secs(1))
        .send()
        .await
    {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

async fn wait_for_devtools(
    http: &reqwest::Client,
    port_file: &Path,
    wait: Duration,
) -> Result<(u16, String), String> {
    let deadline = Instant::now() + wait;
    loop {
        if let Some((port, ws_path)) = read_devtools_port(port_file) {
            if cdp_http_alive(http, port).await {
                return Ok((port, ws_path));
            }
        }
        if Instant::now() >= deadline {
            return Err(
                "the browser did not expose its local debugging endpoint in time".to_string()
            );
        }
        sleep(Duration::from_millis(200)).await;
    }
}

async fn fetch_targets(http: &reqwest::Client, port: u16) -> Option<Value> {
    let url = format!("http://127.0.0.1:{port}/json/list");
    let response = http
        .get(url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<Value>().await.ok()
}

fn choose_page<'a>(targets: &'a Value, base_origin: &str) -> Option<&'a Value> {
    targets.as_array()?.iter().find(|target| {
        if target.get("type").and_then(Value::as_str) != Some("page") {
            return false;
        }
        let Some(url) = target.get("url").and_then(Value::as_str) else {
            return false;
        };
        let Ok(parsed) = reqwest::Url::parse(url) else {
            return false;
        };
        parsed.origin().ascii_serialization() == base_origin
    })
}

/// Send one `Runtime.evaluate` expression over a freshly opened page-target
/// WebSocket and return the JSON value (`returnByValue: true`).
async fn cdp_evaluate(ws_url: &str, expression: &str) -> Result<Value, String> {
    let connected = timeout(CDP_TIMEOUT, connect_async(ws_url))
        .await
        .map_err(|_| "CDP connect timed out".to_string())?
        .map_err(|error| error.to_string())?;
    let (mut socket, _) = connected;
    let request = json!({
        "id": 1,
        "method": "Runtime.evaluate",
        "params": {
            "expression": expression,
            "returnByValue": true,
            "awaitPromise": true,
        },
    });
    socket
        .send(Message::Text(request.to_string().into()))
        .await
        .map_err(|error| error.to_string())?;

    let deadline = Instant::now() + CDP_TIMEOUT;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("CDP evaluate timed out".to_string());
        }
        match timeout(left, socket.next()).await {
            Err(_) => return Err("CDP evaluate timed out".to_string()),
            Ok(None) => return Err("CDP connection closed".to_string()),
            Ok(Some(Err(error))) => return Err(error.to_string()),
            Ok(Some(Ok(Message::Text(text)))) => {
                let Ok(message) = serde_json::from_str::<Value>(&text.to_string()) else {
                    continue;
                };
                if message.get("id").and_then(Value::as_u64) != Some(1) {
                    continue;
                }
                if let Some(error) = message.get("error") {
                    return Err(error.to_string());
                }
                if message.pointer("/result/exceptionDetails").is_some() {
                    return Err("JavaScript evaluation failed".to_string());
                }
                return Ok(message
                    .pointer("/result/result/value")
                    .cloned()
                    .unwrap_or(Value::Null));
            }
            Ok(Some(Ok(Message::Ping(payload)))) => {
                let _ = socket.send(Message::Pong(payload)).await;
            }
            Ok(Some(Ok(Message::Close(_)))) => {
                return Err("CDP connection closed".to_string())
            }
            Ok(Some(Ok(_))) => {}
        }
    }
}

async fn validate_token(http: &reqwest::Client, base_url: &str, token: &str) -> Option<u16> {
    let url = format!("{}/api/models", base_url.trim_end_matches('/'));
    let response = http
        .get(url)
        .bearer_auth(token)
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .ok()?;
    Some(response.status().as_u16())
}

/// Ask a Chromium browser to close all its windows using the browser-level
/// CDP WebSocket path written in DevToolsActivePort.
async fn close_browser(port: u16, browser_ws_path: &str) {
    let url = format!("ws://127.0.0.1:{port}{browser_ws_path}");
    let Ok(Ok((mut socket, _))) = timeout(CDP_TIMEOUT, connect_async(url)).await else {
        return;
    };
    let request = json!({"id": 1, "method": "Browser.close"});
    if socket
        .send(Message::Text(request.to_string().into()))
        .await
        .is_ok()
    {
        let _ = timeout(Duration::from_secs(1), socket.next()).await;
    }
    let _ = socket.close(None).await;
}

async fn finish_process(mut child: Child, port: u16, browser_ws_path: &str) {
    close_browser(port, browser_ws_path).await;
    // Browser.close is best effort (a browser that already exited, a reused
    // existing instance, ...). Never leave our own child behind.
    let _ = child.try_wait();
    let _ = child.kill();
}

/// Open a visible browser window at `base_url`, wait up to `timeout_secs` for
/// an Open WebUI session token to appear in `localStorage`, verify the token
/// against `/api/models`, and close the window. Returns the verified token.
pub async fn run_browser_login(
    http: &reqwest::Client,
    base_url: &str,
    profile_dir: &Path,
    timeout_secs: u64,
) -> Result<String, String> {
    let parsed = reqwest::Url::parse(base_url)
        .map_err(|error| format!("invalid Open WebUI base URL: {error}"))?;
    let base_origin = parsed.origin().ascii_serialization();
    let browser = find_browser().ok_or_else(|| {
        "no Chromium-based browser found (Edge, Chrome, Brave, Chromium or Vivaldi is required for browser sign-in)".to_string()
    })?;
    std::fs::create_dir_all(profile_dir)
        .map_err(|error| format!("cannot create browser profile {}: {error}", profile_dir.display()))?;
    let port_file = profile_dir.join("DevToolsActivePort");

    // If a previous login window is still alive, this launch hands the URL to
    // it (Chromium's single-instance forwarding) and may exit immediately; the
    // existing DevTools port file is still the endpoint we use below.
    let mut command = Command::new(&browser.path);
    command
        .arg("--remote-debugging-port=0")
        .arg("--remote-debugging-address=127.0.0.1")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg(base_url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = command
        .spawn()
        .map_err(|error| format!("cannot start {}: {error}", browser.name))?;

    let (port, browser_ws_path) = match wait_for_devtools(http, &port_file, LAUNCH_TIMEOUT).await {
        Ok(found) => found,
        Err(error) => {
            // The process may have exited by itself, but make sure a failed
            // launch does not leave a hidden browser around.
            let mut child = child;
            let _ = child.try_wait();
            let _ = child.kill();
            return Err(format!("browser sign-in could not start: {error}"));
        }
    };

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        if Instant::now() >= deadline {
            finish_process(child, port, &browser_ws_path).await;
            return Err(format!(
                "timed out after {timeout_secs}s waiting for the Open WebUI sign-in in the browser window"
            ));
        }

        if let Some(targets) = fetch_targets(http, port).await {
            if let Some(page) = choose_page(&targets, &base_origin) {
                if let Some(ws_url) = page.get("webSocketDebuggerUrl").and_then(Value::as_str) {
                    match cdp_evaluate(ws_url, "localStorage.getItem('token')").await {
                        Ok(value) => {
                            if let Some(token) = value
                                .as_str()
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                            {
                                match validate_token(http, base_url, token).await {
                                    Some(200) => {
                                        finish_process(child, port, &browser_ws_path).await;
                                        return Ok(token.to_string());
                                    }
                                    Some(401) | Some(403) => {
                                        // The frontend may still hold a token the
                                        // backend has already invalidated. Clear
                                        // it so the real login page can proceed.
                                        let _ = cdp_evaluate(
                                            ws_url,
                                            "localStorage.removeItem('token'); true",
                                        )
                                        .await;
                                    }
                                    _ => {}
                                }
                            }
                        }
                        Err(_) => {
                            // Navigation can destroy the evaluation context;
                            // this is expected while the user signs in.
                        }
                    }
                }
            }
        }
        sleep(POLL_INTERVAL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooses_a_page_target_on_our_origin_only() {
        let targets = json!([
            {"type": "page", "url": "chrome://newtab/", "webSocketDebuggerUrl": "ws://bad"},
            {
                "type": "page",
                "url": "https://sso.example.edu/login",
                "webSocketDebuggerUrl": "ws://sso"
            },
            {
                "type": "page",
                "url": "https://chat.example.org/c/1",
                "webSocketDebuggerUrl": "ws://good"
            }
        ]);
        let origin = reqwest::Url::parse("https://chat.example.org/")
            .unwrap()
            .origin()
            .ascii_serialization();
        let page = choose_page(&targets, &origin).unwrap();
        assert_eq!(page["webSocketDebuggerUrl"], "ws://good");
    }

    #[test]
    fn reads_the_devtools_port_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("DevToolsActivePort");
        std::fs::write(&path, "51234\n/devtools/browser/abc\n").unwrap();
        assert_eq!(
            read_devtools_port(&path),
            Some((51234, "/devtools/browser/abc".to_string()))
        );
        std::fs::write(&path, "0\n").unwrap();
        assert_eq!(read_devtools_port(&path), None);
    }

    #[test]
    fn chromium_names_are_recognised() {
        assert!(is_chromium_browser(Path::new("msedge.exe")));
        assert!(is_chromium_browser(Path::new("chrome.exe")));
        assert!(is_chromium_browser(Path::new("brave")));
        assert!(!is_chromium_browser(Path::new("firefox.exe")));
    }
}
