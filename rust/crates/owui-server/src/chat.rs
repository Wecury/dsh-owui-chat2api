use std::{
    io,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    body::{Body, Bytes},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{Stream, StreamExt};
use serde_json::{json, Value};
use tokio::{
    sync::mpsc,
    time::{sleep, timeout},
};
use tokio_stream::wrappers::ReceiverStream;

use crate::{
    config::base_url_configured,
    credentials::truncate_detail,
    ir::{self, openai_chunk_to_events, parse_usage, Event, ParsedUsage, Renderer},
    state::AppState,
    usage::NewUsage,
};

const STREAM_RESPONSE_HEADER_TIMEOUT: Duration = Duration::from_secs(120);
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const NON_STREAM_TIMEOUT: Duration = Duration::from_secs(600);
const RETRIES: usize = 3;
const RETRY_DELAY: Duration = Duration::from_millis(300);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dialect {
    OpenAi,
    Anthropic,
    Responses,
}

impl Dialect {
    fn renderer_kind(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::Responses => "responses",
            Self::OpenAi => "",
        }
    }
}

pub fn openai_error(status: StatusCode, kind: &str, message: &str) -> Response {
    dialect_error(Dialect::OpenAi, status, kind, message)
}

pub async fn chat_completions(
    state: axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    chat(state.0, headers, body, Dialect::OpenAi).await
}

pub async fn anthropic_messages(
    state: axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    chat(state.0, headers, body, Dialect::Anthropic).await
}

pub async fn responses(
    state: axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    chat(state.0, headers, body, Dialect::Responses).await
}

async fn chat(state: Arc<AppState>, headers: HeaderMap, body: Bytes, dialect: Dialect) -> Response {
    if let Err(error) = state.public_check("POST", &headers) {
        let kind = match error.status {
            401 => "authentication_error",
            403 => "permission_error",
            _ => "invalid_request_error",
        };
        return dialect_error(
            dialect,
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::FORBIDDEN),
            kind,
            &error.message,
        );
    }
    if !state.config.enabled() {
        return dialect_error(
            dialect,
            StatusCode::SERVICE_UNAVAILABLE,
            "server_error",
            "The proxy is disabled in the control panel",
        );
    }

    let body: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return dialect_error(
                dialect,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &format!("Request body is not valid JSON: {error}"),
            )
        }
    };
    if !body.is_object() {
        return dialect_error(
            dialect,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "Request body must be a JSON object",
        );
    }
    let Some(model) = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(ToString::to_string)
    else {
        return dialect_error(
            dialect,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "Request body is missing the model field",
        );
    };
    if dialect == Dialect::OpenAi
        && body
            .get("messages")
            .and_then(Value::as_array)
            .map(|messages| messages.is_empty())
            .unwrap_or(true)
    {
        return dialect_error(
            dialect,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "Request body is missing the messages field",
        );
    }
    if state
        .config
        .disabled_models()
        .iter()
        .any(|disabled| disabled == &model)
    {
        return dialect_error(
            dialect,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            &format!("Model '{model}' is disabled in the control panel"),
        );
    }

    let stream = body
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut upstream = match dialect {
        Dialect::OpenAi => body.clone(),
        Dialect::Anthropic => match ir::messages_request_to_openai(&body) {
            Ok(value) => value,
            Err(error) => {
                return dialect_error(
                    dialect,
                    StatusCode::from_u16(error.code).unwrap_or(StatusCode::BAD_REQUEST),
                    "invalid_request_error",
                    &error.message,
                )
            }
        },
        Dialect::Responses => match ir::responses_request_to_openai(&body) {
            Ok(value) => value,
            Err(error) => {
                return dialect_error(
                    dialect,
                    StatusCode::from_u16(error.code).unwrap_or(StatusCode::BAD_REQUEST),
                    "invalid_request_error",
                    &error.message,
                )
            }
        },
    };
    let Some(upstream_object) = upstream.as_object_mut() else {
        return dialect_error(
            dialect,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "Request body must be a JSON object",
        );
    };
    upstream_object.insert("model".into(), json!(model));
    upstream_object.insert("stream".into(), json!(stream));
    if stream {
        let options = upstream_object
            .entry("stream_options")
            .or_insert_with(|| json!({}));
        if let Some(options) = options.as_object_mut() {
            options.insert("include_usage".into(), json!(true));
        } else {
            *options = json!({"include_usage": true});
        }
    } else {
        upstream_object.remove("stream_options");
    }
    if dialect == Dialect::Responses {
        if let Some(effort) = body
            .pointer("/reasoning/effort")
            .and_then(Value::as_str)
            .filter(|effort| !effort.is_empty())
        {
            upstream_object.insert("reasoning_effort".into(), json!(effort));
        }
    }
    if dialect == Dialect::Anthropic {
        if let Some(effort) = body
            .pointer("/output_config/effort")
            .and_then(Value::as_str)
            .filter(|effort| !effort.is_empty())
        {
            upstream_object.insert("reasoning_effort".into(), json!(effort));
        }
    }
    let base = state.config.base_url();
    if !base_url_configured(&base) {
        return dialect_error(
            dialect,
            StatusCode::SERVICE_UNAVAILABLE,
            "server_error",
            "Open WebUI base URL is not configured. Set it in the control panel first.",
        );
    }
    let Some(credential) = state.credentials.credential_for(&base) else {
        return dialect_error(
            dialect,
            StatusCode::SERVICE_UNAVAILABLE,
            "server_error",
            &format!(
                "Not signed in to {base}. Add an Open WebUI API key, access token, or password sign-in in the control panel."
            ),
        );
    };

    let estimate_in = estimate_input_tokens(&upstream);
    let started = Instant::now();
    let response = match send_upstream(&state, &base, &credential.value, &upstream, stream).await {
        Ok(response) => response,
        Err(error) => {
            let message = format!("Upstream request failed: {error}");
            state.finish_request(NewUsage {
                ts: now_secs(),
                model: model.clone(),
                is_stream: stream,
                status: 0,
                latency_ms: elapsed_ms(started),
                error: Some(message.clone()),
                ..Default::default()
            });
            return dialect_error(
                dialect,
                StatusCode::BAD_GATEWAY,
                "upstream_error",
                &message,
            );
        }
    };

    let upstream_status = response.status();
    if !upstream_status.is_success() {
        let code = upstream_status.as_u16();
        let text = timeout(Duration::from_secs(30), response.text())
            .await
            .ok()
            .and_then(|text| text.ok())
            .unwrap_or_default();
        if code == 401 || code == 403 {
            state.credentials.mark_stale(&base);
            state.maybe_auto_browser_login("credential-rejected");
        }
        let detail = upstream_error_detail(&text);
        let message = format!("Open WebUI returned HTTP {code}: {detail}");
        state.finish_request(NewUsage {
            ts: now_secs(),
            model: model.clone(),
            is_stream: stream,
            status: code as i64,
            latency_ms: elapsed_ms(started),
            error: Some(message.clone()),
            ..Default::default()
        });
        return dialect_error(
            dialect,
            StatusCode::BAD_GATEWAY,
            "upstream_error",
            &message,
        );
    }
    state.credentials.mark_ok(&base);

    if stream {
        // Wait for the first real bytes before committing to an SSE response.
        // If the upstream accepts the request and then dies/returns nothing,
        // the client still gets a normal 502 JSON error (the same reason any
        // non-chunk failure has); after 200 + SSE there is no way to say that
        // except inside the protocol. This mirrors the legacy Python proxy's
        // "no headers until the first line" rule.
        let mut chunks = Box::pin(response.bytes_stream());
        let deadline = Instant::now() + STREAM_IDLE_TIMEOUT;
        let mut prefix: Vec<u8> = Vec::new();
        let mut first_failure: Option<String> = None;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                first_failure = Some("timed out waiting for the first chunk".into());
                break;
            }
            match timeout(left, chunks.next()).await {
                Err(_) => {
                    first_failure = Some("timed out waiting for the first chunk".into());
                    break;
                }
                Ok(None) => {
                    first_failure = Some("upstream closed the stream before the first chunk".into());
                    break;
                }
                Ok(Some(Err(error))) => {
                    first_failure = Some(format!("upstream stream failed: {error}"));
                    break;
                }
                Ok(Some(Ok(bytes))) => {
                    prefix.extend_from_slice(&bytes);
                    if prefix.iter().any(|byte| !byte.is_ascii_whitespace()) {
                        break;
                    }
                }
            }
        }
        if let Some(detail) = first_failure {
            let message = format!("Upstream stream failed before the first chunk: {detail}");
            state.finish_request(NewUsage {
                ts: now_secs(),
                model: model.clone(),
                in_tokens: estimate_in,
                is_stream: true,
                status: 0,
                latency_ms: elapsed_ms(started),
                error: Some(message.clone()),
                ..Default::default()
            });
            return dialect_error(
                dialect,
                StatusCode::BAD_GATEWAY,
                "upstream_error",
                &message,
            );
        }
        let prefix_stream =
            futures_util::stream::once(async move { Ok::<_, reqwest::Error>(Bytes::from(prefix)) });
        let upstream = prefix_stream.chain(chunks);
        let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(32);
        let renderer = Renderer::new(dialect.renderer_kind(), &model);
        let pending = NewUsage {
            ts: now_secs(),
            model: model.clone(),
            in_tokens: estimate_in,
            out_tokens: 0,
            is_stream: true,
            estimated: true,
            ..Default::default()
        };
        let pump = StreamPump {
            settlement: Settlement::new(state.clone(), started, pending),
            dialect,
            started,
            upstream: Box::pin(upstream),
            tx,
            renderer,
            buffer: Vec::new(),
            usage: ParsedUsage::default(),
            output_chars: 0,
            finish_reason_seen: false,
            saw_done: false,
            stream_error: None,
            forwarded_error: false,
            first_data_at: None,
            client_gone: false,
        };
        tokio::spawn(async move {
            pump.run().await;
        });
        let stream = ReceiverStream::new(rx);
        let body = Body::from_stream(stream);
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache, no-transform")
            .header("x-accel-buffering", "no")
            .body(body)
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    } else {
        let text = match timeout(NON_STREAM_TIMEOUT, response.text()).await {
            Ok(Ok(text)) => text,
            Ok(Err(error)) => {
                let message = format!("Failed to read the upstream response: {error}");
                state.finish_request(NewUsage {
                    ts: now_secs(),
                    model: model.clone(),
                    in_tokens: estimate_in,
                    is_stream: false,
                    status: 0,
                    latency_ms: elapsed_ms(started),
                    estimated: true,
                    error: Some(message.clone()),
                    ..Default::default()
                });
                return dialect_error(
                    dialect,
                    StatusCode::BAD_GATEWAY,
                    "upstream_error",
                    &message,
                );
            }
            Err(_) => {
                let message = "Timed out reading the upstream response".to_string();
                state.finish_request(NewUsage {
                    ts: now_secs(),
                    model: model.clone(),
                    in_tokens: estimate_in,
                    is_stream: false,
                    status: 0,
                    latency_ms: elapsed_ms(started),
                    estimated: true,
                    error: Some(message.clone()),
                    ..Default::default()
                });
                return dialect_error(
                    dialect,
                    StatusCode::BAD_GATEWAY,
                    "upstream_error",
                    &message,
                );
            }
        };
        let payload: Value = match serde_json::from_str(&text) {
            Ok(payload) => payload,
            Err(error) => {
                let message = format!("Open WebUI returned invalid JSON: {error}");
                state.finish_request(NewUsage {
                    ts: now_secs(),
                    model: model.clone(),
                    in_tokens: estimate_in,
                    is_stream: false,
                    status: 0,
                    latency_ms: elapsed_ms(started),
                    estimated: true,
                    error: Some(message.clone()),
                    ..Default::default()
                });
                return dialect_error(
                    dialect,
                    StatusCode::BAD_GATEWAY,
                    "upstream_error",
                    &message,
                );
            }
        };
        let parsed_usage = payload
            .get("usage")
            .filter(|usage| usage.is_object())
            .map(parse_usage)
            .unwrap_or_default();
        let output_chars = message_output_chars(&payload);
        let output_estimate = estimate_tokens(output_chars);
        let (in_tokens, out_tokens) = if parsed_usage.present {
            (parsed_usage.prompt_tokens, parsed_usage.completion_tokens)
        } else {
            (estimate_in, output_estimate)
        };
        let note = if parsed_usage.present {
            None
        } else {
            Some("Upstream response omitted usage; token counts are estimates".to_string())
        };
        state.finish_request(NewUsage {
            ts: now_secs(),
            model: model.clone(),
            in_tokens,
            out_tokens,
            cached_tokens: if parsed_usage.present {
                parsed_usage.cached_tokens
            } else {
                0
            },
            latency_ms: elapsed_ms(started),
            status: 200,
            is_stream: false,
            estimated: !parsed_usage.present,
            error: note,
            cache_reported: parsed_usage.cache_reported,
            ttft_ms: 0,
            reasoning_tokens: if parsed_usage.present {
                parsed_usage.reasoning_tokens
            } else {
                0
            },
            reasoning_reported: parsed_usage.reasoning_reported,
        });
        let response_body = match dialect {
            Dialect::OpenAi => payload,
            Dialect::Anthropic => ir::openai_to_anthropic_message(&payload, &model),
            Dialect::Responses => ir::openai_to_responses_object(&payload, &model),
        };
        json_response(StatusCode::OK, &response_body)
    }
}

async fn send_upstream(
    state: &AppState,
    base: &str,
    credential: &str,
    body: &Value,
    stream: bool,
) -> Result<reqwest::Response, String> {
    let url = format!("{base}/api/chat/completions");
    let mut last_error = String::new();
    for attempt in 0..RETRIES {
        let mut request = state
            .http
            .post(&url)
            .bearer_auth(credential)
            .json(body);
        if !stream {
            request = request.timeout(NON_STREAM_TIMEOUT);
        }
        let result = if stream {
            match timeout(STREAM_RESPONSE_HEADER_TIMEOUT, request.send()).await {
                Ok(Ok(response)) => Ok(response),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err("timed out waiting for the upstream response headers".to_string()),
            }
        } else {
            request.send().await.map_err(|error| error.to_string())
        };
        match result {
            Ok(response) => return Ok(response),
            Err(error) => {
                last_error = error;
                if attempt + 1 < RETRIES {
                    sleep(RETRY_DELAY).await;
                }
            }
        }
    }
    Err(last_error)
}

fn now_secs() -> f64 {
    chrono::Utc::now().timestamp() as f64
}

fn elapsed_ms(started: Instant) -> i64 {
    started.elapsed().as_millis() as i64
}

fn estimate_input_tokens(body: &Value) -> i64 {
    let bytes = serde_json::to_string(body).map(|text| text.len()).unwrap_or(0);
    ((bytes / 4) as i64).max(1)
}

fn estimate_tokens(chars: usize) -> i64 {
    if chars == 0 {
        0
    } else {
        ((chars / 4) as i64).max(1)
    }
}

fn message_output_chars(payload: &Value) -> usize {
    let message = payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"));
    let Some(message) = message else {
        return 0;
    };
    let mut chars = 0;
    if let Some(content) = message.get("content").and_then(Value::as_str) {
        chars += content.chars().count();
    }
    if let Some(refusal) = message.get("refusal").and_then(Value::as_str) {
        chars += refusal.chars().count();
    }
    if let Some(reasoning) = message
        .get("reasoning_content")
        .and_then(Value::as_str)
        .or_else(|| message.get("reasoning").and_then(Value::as_str))
    {
        chars += reasoning.chars().count();
    }
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            if let Some(arguments) = call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
            {
                chars += arguments.chars().count();
            }
        }
    }
    chars
}

fn stream_delta_chars(chunk: &Value) -> usize {
    let mut chars = 0;
    let Some(choices) = chunk.get("choices").and_then(Value::as_array) else {
        return 0;
    };
    for choice in choices {
        let Some(delta) = choice.get("delta") else {
            continue;
        };
        if let Some(content) = delta.get("content").and_then(Value::as_str) {
            chars += content.chars().count();
        }
        if let Some(reasoning) = delta
            .get("reasoning_content")
            .and_then(Value::as_str)
            .or_else(|| delta.get("reasoning").and_then(Value::as_str))
        {
            chars += reasoning.chars().count();
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                if let Some(arguments) = call
                    .pointer("/function/arguments")
                    .and_then(Value::as_str)
                {
                    chars += arguments.chars().count();
                }
            }
        }
    }
    chars
}

fn chunk_finish_reason(chunk: &Value) -> Option<String> {
    chunk
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| {
            choices.iter().find_map(|choice| {
                choice
                    .get("finish_reason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty())
                    .map(ToString::to_string)
            })
        })
}

fn chunk_error_detail(chunk: &Value) -> String {
    let Some(error) = chunk.get("error").filter(|error| !error.is_null()) else {
        return "Upstream reported an error".into();
    };
    if let Some(text) = error.as_str() {
        return text.trim().to_string();
    }
    if let Some(text) = error.get("message").and_then(Value::as_str) {
        return text.trim().to_string();
    }
    error.to_string()
}

fn upstream_error_detail(text: &str) -> String {
    let parsed = serde_json::from_str::<Value>(text).ok();
    let detail = parsed
        .as_ref()
        .and_then(|value| {
            value
                .get("detail")
                .and_then(Value::as_str)
                .or_else(|| value.get("message").and_then(Value::as_str))
                .or_else(|| {
                    value
                        .get("error")
                        .and_then(|error| error.get("message").and_then(Value::as_str))
                })
                .map(ToString::to_string)
                .or_else(|| {
                    value
                        .get("detail")
                        .filter(|detail| !detail.is_null())
                        .map(Value::to_string)
                })
        })
        .unwrap_or_else(|| text.to_string());
    let detail = truncate_detail(&detail);
    if detail.is_empty() {
        "no error detail was returned".into()
    } else {
        detail
    }
}

fn dialect_error(
    dialect: Dialect,
    status: StatusCode,
    kind: &str,
    message: &str,
) -> Response {
    let body = match dialect {
        Dialect::OpenAi | Dialect::Responses => json!({
            "error": {
                "message": message,
                "type": kind,
                "code": kind,
            }
        }),
        Dialect::Anthropic => {
            let error_type = match kind {
                "invalid_request_error" => "invalid_request_error",
                "authentication_error" => "authentication_error",
                "permission_error" => "permission_error",
                "rate_limit_error" => "rate_limit_error",
                "overloaded_error" => "overloaded_error",
                _ => "api_error",
            };
            json!({
                "type": "error",
                "error": {
                    "type": error_type,
                    "message": message,
                }
            })
        }
    };
    json_response(status, &body)
}

fn json_response(status: StatusCode, body: &Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

fn openai_interruption_frame(detail: &str, finish_reason_seen: bool) -> String {
    let payload = json!({
        "error": {
            "message": "Upstream stream was interrupted before it finished",
            "type": "upstream_stream_interrupted",
            "detail": truncate_detail(detail),
            "partial": true,
            "finish_reason_seen": finish_reason_seen,
        }
    });
    format!("data: {}\n\n", payload)
}

struct Settlement {
    state: Arc<AppState>,
    pending: Option<NewUsage>,
    started: Instant,
}

impl Settlement {
    fn new(state: Arc<AppState>, started: Instant, pending: NewUsage) -> Self {
        Self {
            state,
            pending: Some(pending),
            started,
        }
    }

    fn apply_usage(&mut self, parsed: &ParsedUsage) {
        if let Some(row) = self.pending.as_mut() {
            row.in_tokens = parsed.prompt_tokens;
            row.out_tokens = parsed.completion_tokens;
            row.cached_tokens = parsed.cached_tokens;
            row.cache_reported = parsed.cache_reported;
            row.reasoning_tokens = parsed.reasoning_tokens;
            row.reasoning_reported = parsed.reasoning_reported;
            row.estimated = false;
        }
    }

    fn estimate_output(&mut self, tokens: i64, usage_present: bool) {
        if let Some(row) = self.pending.as_mut() {
            if !usage_present {
                row.out_tokens = tokens;
                row.estimated = true;
            }
        }
    }

    fn set_ttft(&mut self, ms: i64) {
        if let Some(row) = self.pending.as_mut() {
            if row.ttft_ms == 0 {
                row.ttft_ms = ms;
            }
        }
    }

    fn settle(
        &mut self,
        status: i64,
        error: Option<String>,
        usage: &ParsedUsage,
        output_estimate: i64,
        ttft_ms: i64,
    ) {
        let Some(mut row) = self.pending.take() else {
            return;
        };
        if usage.present {
            row.in_tokens = usage.prompt_tokens;
            row.out_tokens = usage.completion_tokens;
            row.cached_tokens = usage.cached_tokens;
            row.cache_reported = usage.cache_reported;
            row.reasoning_tokens = usage.reasoning_tokens;
            row.reasoning_reported = usage.reasoning_reported;
            row.estimated = false;
        } else {
            row.out_tokens = output_estimate;
            row.estimated = true;
        }
        row.status = status;
        row.error = error;
        row.latency_ms = elapsed_ms(self.started);
        row.ttft_ms = ttft_ms;
        self.state.finish_request(row);
    }
}

impl Drop for Settlement {
    fn drop(&mut self) {
        if let Some(mut row) = self.pending.take() {
            row.status = 0;
            row.latency_ms = elapsed_ms(self.started);
            row.error = Some("Client disconnected before the stream finished".into());
            self.state.finish_request(row);
        }
    }
}

struct StreamPump {
    settlement: Settlement,
    dialect: Dialect,
    started: Instant,
    upstream: Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>,
    tx: mpsc::Sender<Result<Bytes, io::Error>>,
    renderer: Option<Renderer>,
    buffer: Vec<u8>,
    usage: ParsedUsage,
    output_chars: usize,
    finish_reason_seen: bool,
    saw_done: bool,
    stream_error: Option<String>,
    forwarded_error: bool,
    first_data_at: Option<Instant>,
    client_gone: bool,
}

impl StreamPump {
    async fn send_frames(
        tx: &mpsc::Sender<Result<Bytes, io::Error>>,
        frames: &[String],
    ) -> bool {
        for frame in frames {
            if tx.send(Ok(Bytes::from(frame.clone()))).await.is_err() {
                return false;
            }
        }
        true
    }

    async fn handle_line(&mut self, line: &str) -> bool {
        let Some(data) = line.strip_prefix("data:") else {
            return false;
        };
        let (frames, stop) = self.process_data_line(data.trim_start());
        if !frames.is_empty() && !Self::send_frames(&self.tx, &frames).await {
            self.client_gone = true;
            return true;
        }
        stop
    }

    fn mark_first_data(&mut self) {
        if self.first_data_at.is_none() {
            self.first_data_at = Some(Instant::now());
            let ttft = self.started.elapsed().as_millis() as i64;
            self.settlement.set_ttft(ttft);
        }
    }

    fn process_data_line(&mut self, data: &str) -> (Vec<String>, bool) {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return (Vec::new(), false);
        }
        if trimmed == "[DONE]" {
            self.saw_done = true;
            return (Vec::new(), true);
        }
        self.mark_first_data();
        let Ok(chunk) = serde_json::from_str::<Value>(trimmed) else {
            return (Vec::new(), false);
        };
        if let Some(usage) = chunk.get("usage").filter(|usage| usage.is_object()) {
            let parsed = parse_usage(usage);
            self.usage = parsed.clone();
            self.settlement.apply_usage(&parsed);
        }
        if chunk.get("error").map(|value| !value.is_null()).unwrap_or(false) {
            self.stream_error = Some(chunk_error_detail(&chunk));
            match self.dialect {
                Dialect::OpenAi => {
                    self.forwarded_error = true;
                    return (
                        vec![format!(
                            "data: {}\n\n",
                            serde_json::to_string(&chunk).unwrap_or_else(|_| "{}".into())
                        )],
                        true,
                    );
                }
                Dialect::Anthropic | Dialect::Responses => return (Vec::new(), true),
            }
        }

        match self.dialect {
            Dialect::OpenAi => {
                if chunk_finish_reason(&chunk).is_some() {
                    self.finish_reason_seen = true;
                }
                self.output_chars += stream_delta_chars(&chunk);
                self.settlement
                    .estimate_output(estimate_tokens(self.output_chars), self.usage.present);
                (
                    vec![format!("data: {}\n\n", trimmed)],
                    false,
                )
            }
            Dialect::Anthropic | Dialect::Responses => {
                let events = openai_chunk_to_events(&chunk);
                let mut frames = Vec::new();
                for event in events {
                    match &event {
                        Event::Finish(reason) => {
                            if !reason.is_empty() {
                                self.finish_reason_seen = true;
                            }
                        }
                        Event::Text(text) | Event::Thinking(text) => {
                            self.output_chars += text.chars().count();
                        }
                        Event::Tool { args, .. } => {
                            self.output_chars += args.chars().count();
                        }
                        Event::Usage(_) => {}
                    }
                    if let Some(renderer) = self.renderer.as_mut() {
                        frames.extend(renderer.feed(&event));
                    }
                }
                self.settlement
                    .estimate_output(estimate_tokens(self.output_chars), self.usage.present);
                (frames, false)
            }
        }
    }

    async fn run(mut self) {
        if let Some(renderer) = self.renderer.as_ref() {
            let frames = renderer.start();
            if !Self::send_frames(&self.tx, &frames).await {
                self.client_gone = true;
                return;
            }
        }

        'read: loop {
            let next = {
                let tx = &self.tx;
                let upstream = &mut self.upstream;
                tokio::select! {
                    _ = tx.closed() => {
                        self.client_gone = true;
                        break 'read;
                    }
                    timed = timeout(STREAM_IDLE_TIMEOUT, upstream.next()) => timed,
                }
            };
            match next {
                Err(_) => {
                    self.stream_error = Some("Upstream stream stalled before the next chunk".into());
                    break 'read;
                }
                Ok(None) => {
                    if !self.buffer.is_empty() {
                        let mut tail = std::mem::take(&mut self.buffer);
                        if tail.last() != Some(&b'\n') {
                            tail.push(b'\n');
                        }
                        self.buffer = tail;
                    }
                    while let Some(line) = take_line(&mut self.buffer) {
                        if self.handle_line(&line).await {
                            break 'read;
                        }
                        if self.client_gone {
                            break 'read;
                        }
                    }
                    break 'read;
                }
                Ok(Some(Err(error))) => {
                    self.stream_error = Some(format!("Upstream stream failed: {error}"));
                    break 'read;
                }
                Ok(Some(Ok(bytes))) => {
                    self.buffer.extend_from_slice(&bytes);
                    while let Some(line) = take_line(&mut self.buffer) {
                        if self.handle_line(&line).await {
                            break 'read;
                        }
                        if self.client_gone {
                            break 'read;
                        }
                    }
                }
            }
        }

        if self.client_gone {
            // `Settlement::drop` records the partial request as a client
            // disconnect; the client is no longer reading this response.
            return;
        }

        let complete = self.stream_error.is_none() && (self.saw_done || self.finish_reason_seen);
        let ttft = self
            .first_data_at
            .map(|at| at.duration_since(self.started).as_millis() as i64)
            .unwrap_or(0);
        let output_estimate = estimate_tokens(self.output_chars);
        let (frames, status, note) = if complete {
            let note = if self.usage.present {
                None
            } else {
                Some("Upstream stream omitted usage; token counts are estimates".to_string())
            };
            let frames = match self.dialect {
                Dialect::OpenAi => vec!["data: [DONE]\n\n".to_string()],
                Dialect::Anthropic | Dialect::Responses => self
                    .renderer
                    .as_mut()
                    .map(|renderer| renderer.finish(true, ""))
                    .unwrap_or_default(),
            };
            (frames, 200, note)
        } else {
            let detail = self.stream_error.clone().unwrap_or_else(|| {
                "Upstream stream ended before finish_reason or [DONE]".to_string()
            });
            let frames = match self.dialect {
                Dialect::OpenAi => {
                    let mut frames = Vec::new();
                    if !self.forwarded_error {
                        frames.push(openai_interruption_frame(&detail, self.finish_reason_seen));
                    }
                    frames.push("data: [DONE]\n\n".to_string());
                    frames
                }
                Dialect::Anthropic | Dialect::Responses => self
                    .renderer
                    .as_mut()
                    .map(|renderer| renderer.finish(false, &detail))
                    .unwrap_or_default(),
            };
            (
                frames,
                0,
                Some(format!("Upstream stream interrupted: {detail}")),
            )
        };
        let _ = Self::send_frames(&self.tx, &frames).await;
        self.settlement
            .settle(status, note, &self.usage, output_estimate, ttft);
    }
}

fn take_line(buffer: &mut Vec<u8>) -> Option<String> {
    let position = buffer.iter().position(|byte| *byte == b'\n')?;
    let mut line: Vec<u8> = buffer.drain(..=position).collect();
    line.pop();
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Some(String::from_utf8_lossy(&line).to_string())
}
