use std::{
    path::{Component, Path as FsPath},
    sync::Arc,
};

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use owui_core::{
    ConfigPatch, ConfigResponse, LoginRequest, LoginResult, ModelToggle, ModelsResponse,
    PricesFile, PricesResponse, StatusSnapshot, SyncRequest, SyncResult, UsageReport,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{chat, config::RowOverrides, state::AppState};

const INTERNAL_HEADER: &str = "x-owui-internal-token";
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

pub fn router(state: Arc<AppState>) -> Router {
    let internal_api = Router::new()
        .route("/status", get(get_status))
        .route("/config", get(get_config).put(put_config))
        .route("/rows", post(post_rows))
        .route("/auth/login", post(post_login))
        .route("/auth/browser-login", post(post_browser_login))
        .route("/auth/logout", post(post_logout))
        .route("/models", get(get_models))
        .route("/models/toggle", post(post_toggle))
        .route("/models/sync", post(post_sync))
        .route("/models/probe", get(get_probe).post(post_probe))
        .route("/usage", get(get_usage))
        .route("/prices", get(get_prices).put(put_prices))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_internal,
        ));

    Router::new()
        .route("/", get(index_info))
        .route("/health", get(health))
        .route("/v1/models", get(public_models))
        .route("/v1/chat/completions", post(chat::chat_completions))
        .route("/v1/messages", post(chat::anthropic_messages))
        .route("/v1/responses", post(chat::responses))
        .nest("/internal/api", internal_api)
        .route("/ui", get(ui_index))
        .route("/ui/", get(ui_index))
        .route("/ui/{*path}", get(ui_file))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

async fn index_info(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "service": "dsh-owui-chat2api",
        "version": state.version,
        "health": "/health",
        "openai": "/v1",
        "anthropic": "/v1/messages",
        "responses": "/v1/responses",
        "control_panel": "/ui/",
    }))
}

async fn health(State(state): State<Arc<AppState>>) -> Json<owui_core::HealthResponse> {
    Json(state.health())
}

async fn public_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(error) = state.public_check("GET", &headers) {
        let kind = match error.status {
            401 => "authentication_error",
            403 => "permission_error",
            _ => "invalid_request_error",
        };
        return chat::openai_error(
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::FORBIDDEN),
            kind,
            &error.message,
        );
    }
    if !state.config.enabled() {
        return chat::openai_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "server_error",
            "The proxy is disabled in the control panel",
        );
    }
    let response = state.models_response(false).await;
    let data: Vec<Value> = response
        .models
        .into_iter()
        .filter(|model| !model.disabled)
        .map(|model| {
            json!({
                "id": model.id,
                "object": "model",
                "created": 0,
                "owned_by": model.owned_by.unwrap_or_else(|| "open-webui".into()),
            })
        })
        .collect();
    Json(json!({ "object": "list", "data": data })).into_response()
}

async fn require_internal(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let provided = request
        .headers()
        .get(INTERNAL_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| bearer_from_headers(request.headers()));
    match provided {
        Some(token) if constant_time_eq(token.as_bytes(), state.internal_token.as_bytes()) => {
            next.run(request).await
        }
        _ => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized internal API request" })),
        )
            .into_response(),
    }
}

async fn get_status(State(state): State<Arc<AppState>>) -> Json<StatusSnapshot> {
    Json(state.status())
}

async fn get_config(State(state): State<Arc<AppState>>) -> Json<ConfigResponse> {
    Json(ConfigResponse {
        config: state.config.view(),
        restart_required: state.config.restart_required(),
    })
}

async fn post_rows(
    State(state): State<Arc<AppState>>,
    Json(rows): Json<RowOverrides>,
) -> Json<ConfigResponse> {
    state.apply_row_overrides(rows);
    Json(ConfigResponse {
        config: state.config.view(),
        restart_required: state.config.restart_required(),
    })
}

async fn put_config(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<ConfigPatch>,
) -> Result<Json<ConfigResponse>, ApiError> {
    state.patch_config(&patch).map(Json).map_err(ApiError::bad_request)
}

async fn post_login(
    State(state): State<Arc<AppState>>,
    Json(request): Json<LoginRequest>,
) -> Json<LoginResult> {
    // `mode: "browser"` starts the local-browser sign-in. It is deliberately
    // also accepted here so a host built before the dedicated route existed
    // can still use it (the panel posts to this long-standing endpoint).
    if request.mode.trim().eq_ignore_ascii_case("browser") {
        return Json(start_browser_login_result(&state));
    }
    Json(state.login(&request).await)
}

fn start_browser_login_result(state: &Arc<AppState>) -> LoginResult {
    let credential_state = state.credentials.state(&state.config.base_url()).0;
    if !crate::config::base_url_configured(&state.config.base_url()) {
        return LoginResult {
            ok: false,
            message: "Set the Open WebUI base URL in the panel before starting browser sign-in"
                .into(),
            credential_state,
        };
    }
    let started = state.start_browser_login("manual");
    let snapshot = state.browser_login_snapshot();
    let running = snapshot.state == "running";
    let message = if started {
        "A browser window is open. Complete the Open WebUI sign-in there."
    } else if running {
        "A browser sign-in window is already open"
    } else {
        "A browser sign-in was completed very recently; try again in a few seconds"
    };
    LoginResult {
        ok: started || running,
        message: message.into(),
        credential_state,
    }
}

async fn post_browser_login(State(state): State<Arc<AppState>>) -> Json<Value> {
    let result = start_browser_login_result(&state);
    Json(json!({ "ok": result.ok, "message": result.message }))
}

async fn post_logout(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    state.credentials.clear().map_err(ApiError::bad_request)?;
    Ok(Json(json!({ "ok": true, "message": "Saved Open WebUI credential removed" })))
}

#[derive(Debug, Deserialize)]
struct ModelsQuery {
    #[serde(default)]
    refresh: String,
}

async fn get_models(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ModelsQuery>,
) -> Json<ModelsResponse> {
    let force = matches!(
        query.refresh.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes"
    );
    Json(state.models_response(force).await)
}

async fn post_toggle(
    State(state): State<Arc<AppState>>,
    Json(toggle): Json<ModelToggle>,
) -> Result<Json<Value>, ApiError> {
    state.toggle_model(&toggle).map_err(ApiError::bad_request)?;
    Ok(Json(json!({ "ok": true })))
}

async fn post_sync(
    State(state): State<Arc<AppState>>,
    Json(request): Json<SyncRequest>,
) -> Json<SyncResult> {
    Json(state.sync_models(&request).await)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeRequest {
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    force: bool,
}

async fn get_probe(State(state): State<Arc<AppState>>) -> Json<owui_core::EffortResponse> {
    Json(state.effort_snapshot())
}

async fn post_probe(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ProbeRequest>,
) -> Json<owui_core::EffortResponse> {
    Json(state.probe_models(request.models, request.force).await)
}

#[derive(Debug, Deserialize)]
struct UsageQuery {
    #[serde(default = "default_usage_range")]
    range: String,
    #[serde(default = "default_usage_limit")]
    limit: i64,
}

fn default_usage_range() -> String {
    "week".into()
}

fn default_usage_limit() -> i64 {
    200
}

async fn get_usage(
    State(state): State<Arc<AppState>>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<UsageReport>, ApiError> {
    state
        .usage_report(query.range.trim(), query.limit)
        .map(Json)
        .map_err(ApiError::bad_request)
}

async fn get_prices(State(state): State<Arc<AppState>>) -> Json<PricesFile> {
    Json(state.usage.load_prices())
}

async fn put_prices(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PricesResponse>,
) -> Result<Json<PricesFile>, ApiError> {
    state.save_prices(&body).map(Json).map_err(ApiError::bad_request)
}

async fn ui_index(State(state): State<Arc<AppState>>) -> Response {
    serve_ui_file(&state.paths.ui_dir, "index.html").await
}

async fn ui_file(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
) -> Response {
    if !safe_relative_path(&path) {
        return not_found();
    }
    let index = path.trim().trim_matches('/').is_empty() || path.ends_with('/');
    let resolved = if index {
        "index.html".to_string()
    } else {
        path.trim_start_matches('/').to_string()
    };
    serve_ui_file(&state.paths.ui_dir, &resolved).await
}

fn safe_relative_path(path: &str) -> bool {
    let mut depth = 0i32;
    for component in FsPath::new(path).components() {
        match component {
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    depth >= 0
}

async fn serve_ui_file(root: &FsPath, relative: &str) -> Response {
    let Ok(root) = tokio::fs::canonicalize(root).await else {
        return not_found();
    };
    let candidate = root.join(relative);
    let Ok(target) = tokio::fs::canonicalize(&candidate).await else {
        return not_found();
    };
    if !target.starts_with(&root) || !target.is_file() {
        return not_found();
    }
    match tokio::fs::read(&target).await {
        Ok(bytes) => {
            let content_type = content_type_for(&target);
            let cache = if relative == "index.html" {
                "no-store"
            } else {
                "no-cache"
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::CACHE_CONTROL, cache)
                .header("x-content-type-options", "nosniff")
                .body(Body::from(bytes))
                .unwrap_or_else(|_| not_found())
        }
        Err(_) => not_found(),
    }
}

fn content_type_for(path: &FsPath) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("json") | Some("map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        "Not found",
    )
        .into_response()
}

fn bearer_from_headers(headers: &HeaderMap) -> Option<&str> {
    let value = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())?;
    let mut parts = value.trim().split_whitespace();
    match (parts.next(), parts.next(), parts.next()) {
        (Some(scheme), Some(token), None) if scheme.eq_ignore_ascii_case("bearer") => {
            Some(token.trim()).filter(|token| !token.is_empty())
        }
        _ => None,
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: message.into(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            [(header::CONTENT_TYPE, "application/json")],
            Json(json!({ "error": self.message })).to_string(),
        )
            .into_response()
    }
}

#[allow(dead_code)]
fn _assert_header_value(_: HeaderValue) {}
