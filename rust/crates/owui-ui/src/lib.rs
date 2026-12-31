mod render;

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};

use owui_core::{
    ConfigPatch, ConfigResponse, EffortResponse, LoginRequest, LoginResult, ModelsResponse,
    PriceEntry, PricesFile, PricesResponse, StatusSnapshot, SyncResult, UsageReport,
};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::{spawn_local, JsFuture};
use web_sys::{
    Element, Headers, HtmlInputElement, HtmlSelectElement, Request, RequestInit, RequestMode,
    Response,
};

pub(crate) const API_BASE: &str = "/dsh-owui-chat2api/api";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Tab {
    Overview,
    Models,
    Usage,
    Pricing,
    Settings,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lang {
    Zh,
    En,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoticeKind {
    Info,
    Success,
    Error,
}

pub(crate) struct Notice {
    pub(crate) kind: NoticeKind,
    pub(crate) text: String,
}

pub(crate) struct UiState {
    pub(crate) tab: Tab,
    pub(crate) lang: Lang,
    pub(crate) light: bool,
    pub(crate) busy: bool,
    pub(crate) booted: bool,
    pub(crate) notice: Option<Notice>,
    pub(crate) status: Option<StatusSnapshot>,
    pub(crate) config: Option<ConfigResponse>,
    pub(crate) models: Option<ModelsResponse>,
    pub(crate) day_usage: Option<UsageReport>,
    pub(crate) week_usage: Option<UsageReport>,
    pub(crate) usage: Option<UsageReport>,
    pub(crate) usage_range: String,
    pub(crate) prices: Option<PricesFile>,
    pub(crate) login_mode: String,
    pub(crate) model_filter: String,
    pub(crate) drafts: HashMap<String, String>,
    pub(crate) usage_seq: u64,
    /// A background poll already watches a running browser sign-in.
    pub(crate) watching_login: bool,
}

impl UiState {
    fn new() -> Self {
        Self {
            tab: Tab::Overview,
            lang: Lang::Zh,
            light: false,
            busy: false,
            booted: false,
            notice: None,
            status: None,
            config: None,
            models: None,
            day_usage: None,
            week_usage: None,
            usage: None,
            usage_range: "week".into(),
            prices: None,
            login_mode: "apiKey".into(),
            model_filter: "all".into(),
            drafts: HashMap::new(),
            usage_seq: 0,
            watching_login: false,
        }
    }

    pub(crate) fn t(&self, zh: &'static str, en: &'static str) -> &'static str {
        if self.lang == Lang::Zh {
            zh
        } else {
            en
        }
    }

    pub(crate) fn locked(&self, field: &str) -> bool {
        self.config
            .as_ref()
            .map(|response| response.config.locked_fields.iter().any(|item| item == field))
            .unwrap_or(false)
    }

    pub(crate) fn service_enabled(&self) -> Option<bool> {
        self.config
            .as_ref()
            .map(|response| response.config.enabled)
            .or_else(|| self.status.as_ref().map(|status| status.service_enabled))
    }
}

thread_local! {
    static UI: RefCell<UiState> = RefCell::new(UiState::new());
}

pub(crate) fn with_ui<R>(f: impl FnOnce(&UiState) -> R) -> R {
    UI.with(|cell| f(&cell.borrow()))
}

pub(crate) fn update_ui<R>(f: impl FnOnce(&mut UiState) -> R) -> R {
    UI.with(|cell| f(&mut cell.borrow_mut()))
}

pub(crate) fn get_root() -> Option<Element> {
    web_sys::window()?.document()?.get_element_by_id("app")
}

fn dom_input(id: &str) -> String {
    let Some(document) = web_sys::window().and_then(|window| window.document()) else {
        return String::new();
    };
    let Some(element) = document.get_element_by_id(id) else {
        return String::new();
    };
    if let Some(input) = element.dyn_ref::<HtmlInputElement>() {
        return input.value();
    }
    if let Some(select) = element.dyn_ref::<HtmlSelectElement>() {
        return select.value();
    }
    String::new()
}

fn element_attr(element: &Element, name: &str) -> String {
    element.get_attribute(name).unwrap_or_default()
}

pub(crate) fn capture_drafts() {
    let Some(root) = get_root() else {
        return;
    };
    let Ok(nodes) = root.query_selector_all(
        "input[id^='f-'], select[id^='f-'], textarea[id^='f-']",
    ) else {
        return;
    };
    let mut entries: Vec<(String, String)> = Vec::new();
    for index in 0..nodes.length() {
        let Some(node) = nodes.item(index) else {
            continue;
        };
        let Ok(element) = node.dyn_into::<Element>() else {
            continue;
        };
        let Some(id) = element.get_attribute("id") else {
            continue;
        };
        if let Some(input) = element.dyn_ref::<HtmlInputElement>() {
            let kind = input.type_();
            let value = if kind == "checkbox" || kind == "radio" {
                if input.checked() { "1" } else { "0" }.to_string()
            } else {
                input.value()
            };
            entries.push((id, value));
        } else if let Some(select) = element.dyn_ref::<HtmlSelectElement>() {
            entries.push((id, select.value()));
        }
    }
    update_ui(|state| {
        for (id, value) in entries {
            state.drafts.insert(id, value);
        }
    });
}

pub(crate) fn restore_drafts() {
    let drafts = with_ui(|state| state.drafts.clone());
    if drafts.is_empty() {
        return;
    }
    let Some(root) = get_root() else {
        return;
    };
    let Ok(nodes) = root.query_selector_all(
        "input[id^='f-'], select[id^='f-'], textarea[id^='f-']",
    ) else {
        return;
    };
    for index in 0..nodes.length() {
        let Some(node) = nodes.item(index) else {
            continue;
        };
        let Ok(element) = node.dyn_into::<Element>() else {
            continue;
        };
        let Some(id) = element.get_attribute("id") else {
            continue;
        };
        let Some(value) = drafts.get(&id) else {
            continue;
        };
        if let Some(input) = element.dyn_ref::<HtmlInputElement>() {
            let kind = input.type_();
            if kind == "checkbox" || kind == "radio" {
                input.set_checked(value == "1");
            } else {
                input.set_value(value);
            }
        } else if let Some(select) = element.dyn_ref::<HtmlSelectElement>() {
            select.set_value(value);
        }
    }
}

pub(crate) fn apply_document() {
    let Some(document) = web_sys::window().and_then(|window| window.document()) else {
        return;
    };
    let (light, lang) = with_ui(|state| (state.light, state.lang));
    if let Some(html) = document.document_element() {
        let _ = html.set_attribute("data-theme", if light { "light" } else { "dark" });
        let _ = html.set_attribute("lang", if lang == Lang::Zh { "zh-CN" } else { "en" });
    }
}

fn save_pref(key: &str, value: &str) {
    if let Some(window) = web_sys::window() {
        if let Ok(Some(storage)) = window.local_storage() {
            let _ = storage.set_item(key, value);
        }
    }
}

fn load_preferences(state: &mut UiState) {
    if let Some(window) = web_sys::window() {
        if let Ok(Some(storage)) = window.local_storage() {
            if let Ok(Some(theme)) = storage.get_item("owui.theme") {
                state.light = theme == "light";
            }
            if let Ok(Some(lang)) = storage.get_item("owui.lang") {
                state.lang = if lang == "en" { Lang::En } else { Lang::Zh };
            }
        }
    }
}

fn confirm(message: &str) -> bool {
    web_sys::window()
        .and_then(|window| window.confirm_with_message(message).ok())
        .unwrap_or(false)
}

fn tr(zh: &'static str, en: &'static str) -> String {
    with_ui(|state| state.t(zh, en).to_string())
}

fn fail_text(zh: &'static str, en: &'static str, detail: &str) -> String {
    format!("{}: {detail}", tr(zh, en))
}

fn set_notice(kind: NoticeKind, text: String) {
    update_ui(|state| {
        state.notice = Some(Notice { kind, text });
    });
}

fn flash_error(text: String) {
    set_notice(NoticeKind::Error, text);
    render::render();
}

fn flash_info(text: String) {
    set_notice(NoticeKind::Info, text);
    render::render();
}

fn begin_action() -> bool {
    if with_ui(|state| state.busy) {
        return false;
    }
    update_ui(|state| state.busy = true);
    render::render();
    true
}

fn end_action() {
    update_ui(|state| state.busy = false);
    render::render();
}

fn closest_action(event: &web_sys::Event, attribute: &str) -> Option<Element> {
    let target = event.target()?.dyn_into::<Element>().ok()?;
    target.closest(&format!("[{attribute}]")).ok().flatten()
}

fn attach_listeners() {
    let Some(root) = get_root() else {
        return;
    };
    let click = Closure::<dyn FnMut(web_sys::Event)>::new(move |event: web_sys::Event| {
        if let Some(element) = closest_action(&event, "data-action") {
            on_click(element);
        }
    });
    let _ = root.add_event_listener_with_callback("click", click.as_ref().unchecked_ref());
    click.forget();

    let change = Closure::<dyn FnMut(web_sys::Event)>::new(move |event: web_sys::Event| {
        if let Some(element) = closest_action(&event, "data-change") {
            on_change(element);
        }
    });
    let _ = root.add_event_listener_with_callback("change", change.as_ref().unchecked_ref());
    change.forget();
}

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen]
pub fn boot() {
    if get_root().is_none() {
        return;
    }
    update_ui(load_preferences);
    attach_listeners();
    render::render();

    spawn_local(async {
        if !begin_action() {
            return;
        }
        let errors = load_dashboard(false).await;
        update_ui(|state| state.booted = true);
        if errors.is_empty() {
            update_ui(|state| state.notice = None);
        } else {
            let text = format!("{}:\n{}", tr("部分数据加载失败", "Some data failed to load"), errors.join("\n"));
            set_notice(NoticeKind::Error, text);
        }
        end_action();
    });
}

fn js_error(value: JsValue) -> String {
    if let Some(text) = value.as_string() {
        return text;
    }
    if let Ok(message) = js_sys::Reflect::get(&value, &JsValue::from_str("message")) {
        if let Some(text) = message.as_string() {
            return text;
        }
    }
    "network request failed".to_string()
}

fn parse_error(text: &str) -> Option<String> {
    let value: Value = serde_json::from_str(text).ok()?;
    if let Some(error) = value.get("error") {
        if let Some(message) = error.as_str() {
            return Some(message.to_string());
        }
        if let Some(message) = error.get("message").and_then(Value::as_str) {
            return Some(message.to_string());
        }
    }
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        return Some(message.to_string());
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(300).collect())
    }
}

async fn fetch_json(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let window = web_sys::window().ok_or_else(|| "no window".to_string())?;
    let url = format!("{API_BASE}{path}");
    let init = RequestInit::new();
    init.set_method(method);
    init.set_mode(RequestMode::SameOrigin);

    let headers = Headers::new().map_err(js_error)?;
    let _ = headers.set("Accept", "application/json");
    let _ = headers.set("X-Requested-With", "dsh-owui");
    if body.is_some() {
        let _ = headers.set("Content-Type", "application/json");
    }
    init.set_headers(&headers);
    if let Some(body) = body {
        init.set_body(&JsValue::from_str(&body.to_string()));
    }

    let request = Request::new_with_str_and_init(&url, &init).map_err(js_error)?;
    let response_value = JsFuture::from(window.fetch_with_request(&request))
        .await
        .map_err(js_error)?;
    let response: Response = response_value
        .dyn_into()
        .map_err(|_| "invalid fetch response".to_string())?;
    let status = response.status();
    let text_value = JsFuture::from(response.text().map_err(js_error)?)
        .await
        .map_err(js_error)?;
    let text = text_value.as_string().unwrap_or_default();

    if status >= 400 {
        let message = parse_error(&text).unwrap_or_else(|| format!("HTTP {status}"));
        return Err(message);
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|error| format!("invalid JSON response: {error}"))
}

async fn api_status() -> Result<StatusSnapshot, String> {
    let value = fetch_json("GET", "/status", None).await?;
    serde_json::from_value(value).map_err(|error| format!("status response: {error}"))
}

async fn api_config() -> Result<ConfigResponse, String> {
    let value = fetch_json("GET", "/config", None).await?;
    serde_json::from_value(value).map_err(|error| format!("config response: {error}"))
}

async fn api_models(force: bool) -> Result<ModelsResponse, String> {
    let path = if force { "/models?refresh=1" } else { "/models" };
    let value = fetch_json("GET", path, None).await?;
    serde_json::from_value(value).map_err(|error| format!("models response: {error}"))
}

async fn api_usage(range: &str, limit: i64) -> Result<UsageReport, String> {
    let path = format!("/usage?range={range}&limit={limit}");
    let value = fetch_json("GET", &path, None).await?;
    serde_json::from_value(value).map_err(|error| format!("usage response: {error}"))
}

async fn api_prices() -> Result<PricesFile, String> {
    let value = fetch_json("GET", "/prices", None).await?;
    serde_json::from_value(value).map_err(|error| format!("prices response: {error}"))
}

async fn load_dashboard(force_models: bool) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();

    match api_status().await {
        Ok(status) => update_ui(|state| state.status = Some(status)),
        Err(error) => errors.push(error),
    }
    match api_config().await {
        Ok(config) => update_ui(|state| state.config = Some(config)),
        Err(error) => errors.push(error),
    }
    match api_models(force_models).await {
        Ok(models) => update_ui(|state| state.models = Some(models)),
        Err(error) => errors.push(error),
    }
    match api_prices().await {
        Ok(prices) => update_ui(|state| state.prices = Some(prices)),
        Err(error) => errors.push(error),
    }
    match api_usage("today", 1).await {
        Ok(report) => update_ui(|state| state.day_usage = Some(report)),
        Err(error) => errors.push(error),
    }
    match api_usage("week", 1).await {
        Ok(report) => update_ui(|state| state.week_usage = Some(report)),
        Err(error) => errors.push(error),
    }

    let (range, seq) = update_ui(|state| {
        state.usage_seq += 1;
        (state.usage_range.clone(), state.usage_seq)
    });
    match api_usage(&range, 200).await {
        Ok(report) => update_ui(|state| {
            if state.usage_seq == seq {
                state.usage = Some(report);
            }
        }),
        Err(error) => errors.push(error),
    }
    // A `/models` refusal triggers the backend's automatic browser sign-in.
    // Refresh the snapshot after the other requests and start watching when it
    // is running, otherwise the first status fetch could predate the login.
    if let Ok(status) = api_status().await {
        update_ui(|state| state.status = Some(status));
    }
    maybe_watch_browser_login();
    errors
}

async fn sleep_ms(ms: i32) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let promise = js_sys::Promise::new(&mut |resolve, _| {
        let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(&resolve, ms);
    });
    let _ = JsFuture::from(promise).await;
}

fn maybe_watch_browser_login() {
    let should_spawn = update_ui(|state| {
        let running = state
            .status
            .as_ref()
            .map(|status| status.browser_login.state == "running")
            .unwrap_or(false);
        if running && !state.watching_login {
            state.watching_login = true;
            true
        } else {
            false
        }
    });
    if should_spawn {
        spawn_local(follow_browser_login());
    }
}

/// Poll `/status` while a browser window is waiting for the user. When the
/// backend reports success or failure, reload the whole dashboard (credential
/// state, models, config) and surface the result through the normal notice.
async fn follow_browser_login() {
    let (final_state, final_message) = loop {
        sleep_ms(800).await;
        match api_status().await {
            Ok(status) => {
                let state_name = status.browser_login.state.clone();
                let message = status.browser_login.message.clone();
                let done = state_name != "running";
                update_ui(|state| state.status = Some(status));
                render::render();
                if done {
                    break (state_name, message);
                }
            }
            Err(error) => break (String::from("failed"), format!("status poll failed: {error}")),
        }
    };
    load_dashboard(false).await;
    update_ui(|state| state.watching_login = false);
    let text = if final_state == "succeeded" {
        if final_message.trim().is_empty() {
            with_ui(|state| state.t("浏览器登录成功", "Browser sign-in succeeded").to_string())
        } else {
            final_message
        }
    } else {
        with_ui(|state| {
            format!(
                "{}: {}",
                state.t("浏览器登录失败", "Browser sign-in failed"),
                final_message
            )
        })
    };
    set_notice(
        if final_state == "succeeded" {
            NoticeKind::Success
        } else {
            NoticeKind::Error
        },
        text,
    );
    render::render();
}

fn on_click(element: Element) {
    let action = element_attr(&element, "data-action");
    match action.as_str() {
        "tab" => {
            let tab = match element_attr(&element, "data-tab").as_str() {
                "models" => Tab::Models,
                "usage" => Tab::Usage,
                "pricing" => Tab::Pricing,
                "settings" => Tab::Settings,
                _ => Tab::Overview,
            };
            update_ui(|state| state.tab = tab);
            render::render();
        }
        "theme" => {
            update_ui(|state| {
                state.light = !state.light;
                save_pref("owui.theme", if state.light { "light" } else { "dark" });
            });
            render::render();
        }
        "lang" => {
            update_ui(|state| {
                state.lang = if state.lang == Lang::Zh { Lang::En } else { Lang::Zh };
                save_pref("owui.lang", if state.lang == Lang::En { "en" } else { "zh" });
            });
            render::render();
        }
        "dismiss-notice" => {
            update_ui(|state| state.notice = None);
            render::render();
        }
        "refresh" => {
            spawn_local(async {
                if !begin_action() {
                    return;
                }
                let errors = load_dashboard(false).await;
                if errors.is_empty() {
                    set_notice(NoticeKind::Success, tr("已刷新", "Refreshed"));
                } else {
                    set_notice(
                        NoticeKind::Error,
                        fail_text("刷新失败", "Refresh failed", &errors.join("; ")),
                    );
                }
                end_action();
            });
        }
        "refresh-models" => {
            spawn_local(async {
                if !begin_action() {
                    return;
                }
                match api_models(true).await {
                    Ok(models) => {
                        update_ui(|state| state.models = Some(models));
                        set_notice(NoticeKind::Success, tr("模型列表已刷新", "Models refreshed"));
                    }
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("刷新模型失败", "Failed to refresh models", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "model-filter" => {
            update_ui(|state| state.model_filter = element_attr(&element, "data-value"));
            render::render();
        }
        "probe-one" => {
            let id = element_attr(&element, "data-id");
            if !id.is_empty() {
                probe_models(vec![id]);
            }
        }
        "probe-all" => {
            let ids = with_ui(|state| {
                state
                    .models
                    .as_ref()
                    .map(|models| {
                        models
                            .models
                            .iter()
                            .filter(|row| !row.disabled)
                            .map(|row| row.id.clone())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            if ids.is_empty() {
                flash_info(tr("没有可探测的模型", "No models to probe"));
            } else {
                probe_models(ids);
            }
        }
        "sync-models" => {
            let ids = with_ui(|state| {
                state
                    .models
                    .as_ref()
                    .map(|models| {
                        models
                            .models
                            .iter()
                            .filter(|row| !row.disabled)
                            .map(|row| row.id.clone())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            sync_models(ids);
        }
        "usage-range" => {
            let range = element_attr(&element, "data-value");
            if !matches!(range.as_str(), "today" | "week" | "month" | "all" | "recent") {
                return;
            }
            spawn_local(async move {
                if !begin_action() {
                    return;
                }
                let seq = update_ui(|state| {
                    if state.usage_range != range {
                        state.usage_range = range.clone();
                        state.usage = None;
                    }
                    state.usage_seq += 1;
                    state.usage_seq
                });
                match api_usage(&range, 200).await {
                    Ok(report) => update_ui(|state| {
                        if state.usage_seq == seq {
                            state.usage = Some(report);
                        }
                    }),
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("加载用量失败", "Failed to load usage", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "login-mode" => {
            update_ui(|state| state.login_mode = element_attr(&element, "data-value"));
            render::render();
        }
        "browser-login" => {
            spawn_local(async {
                if !begin_action() {
                    return;
                }
                // Go through the long-standing /auth/login route: some
                // already-loaded DSH hosts predate a dedicated browser-login
                // path. `mode: browser` is handled by the Rust backend.
                match fetch_json("POST", "/auth/login", Some(json!({ "mode": "browser" }))).await {
                    Ok(value) => {
                        let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
                        let message = value
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if ok {
                            set_notice(
                                NoticeKind::Info,
                                with_ui(|state| {
                                    state
                                        .t(
                                            "已打开浏览器窗口，请完成 Open WebUI 登录",
                                            "Browser window opened. Complete the Open WebUI sign-in there.",
                                        )
                                        .to_string()
                                }),
                            );
                            if let Ok(status) = api_status().await {
                                update_ui(|state| state.status = Some(status));
                            }
                            maybe_watch_browser_login();
                        } else {
                            set_notice(
                                NoticeKind::Error,
                                if message.is_empty() {
                                    with_ui(|state| {
                                        state
                                            .t(
                                                "无法打开浏览器登录窗口",
                                                "Could not open the browser sign-in window",
                                            )
                                            .to_string()
                                    })
                                } else {
                                    message
                                },
                            );
                        }
                    }
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("浏览器登录失败", "Browser sign-in failed", &error),
                    ),
                }
                end_action();
            });
        }
        "toggle-secret" => {
            let target = element_attr(&element, "data-target");
            if let Some(document) = web_sys::window().and_then(|window| window.document()) {
                if let Some(input) = document
                    .get_element_by_id(&target)
                    .and_then(|element| element.dyn_into::<HtmlInputElement>().ok())
                {
                    let next = if input.type_() == "password" { "text" } else { "password" };
                    input.set_type(next);
                }
            }
        }
        "save-config" => {
            let base_url = dom_input("f-base-url").trim().to_string();
            let retention_raw = dom_input("f-retention").trim().to_string();
            let (locked_base, locked_retention) =
                with_ui(|state| (state.locked("baseUrl"), state.locked("retentionDays")));
            let mut patch = ConfigPatch::default();
            if !locked_base {
                if base_url.is_empty() {
                    flash_error(tr("Base URL 不能为空", "Base URL cannot be empty"));
                    return;
                }
                patch.base_url = Some(base_url);
            }
            if !locked_retention {
                match retention_raw.parse::<i64>() {
                    Ok(days) if days >= 1 => patch.retention_days = Some(days),
                    _ => {
                        flash_error(tr(
                            "保留天数必须是正整数",
                            "Retention days must be a positive integer",
                        ));
                        return;
                    }
                }
            }
            if patch.base_url.is_none() && patch.retention_days.is_none() {
                flash_info(tr("基础设置已由 DSH 锁定", "Basic settings are locked by DSH"));
                return;
            }
            spawn_local(async move {
                if !begin_action() {
                    return;
                }
                let body = serde_json::to_value(&patch).unwrap_or(Value::Null);
                match fetch_json("PUT", "/config", Some(body)).await {
                    Ok(value) => match serde_json::from_value::<ConfigResponse>(value) {
                        Ok(response) => {
                            update_ui(|state| {
                                state.config = Some(response);
                                state.drafts.remove("f-base-url");
                                state.drafts.remove("f-retention");
                            });
                            if let Ok(status) = api_status().await {
                                update_ui(|state| state.status = Some(status));
                            }
                            if let Ok(models) = api_models(false).await {
                                update_ui(|state| state.models = Some(models));
                            }
                            set_notice(NoticeKind::Success, tr("设置已保存", "Settings saved"));
                        }
                        Err(error) => set_notice(
                            NoticeKind::Error,
                            fail_text("保存设置失败", "Failed to save settings", &error.to_string()),
                        ),
                    },
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("保存设置失败", "Failed to save settings", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "save-inbound-key" => {
            if with_ui(|state| state.locked("apiKey")) {
                flash_error(tr(
                    "访问密钥已由 DSH 锁定",
                    "The inbound access key is locked by DSH",
                ));
                return;
            }
            let key = dom_input("f-inbound-key").trim().to_string();
            if key.is_empty() {
                flash_error(tr("请输入新的访问密钥", "Enter a new access key"));
                return;
            }
            spawn_local(async move {
                if !begin_action() {
                    return;
                }
                match fetch_json("PUT", "/config", Some(json!({ "apiKey": key }))).await {
                    Ok(value) => match serde_json::from_value::<ConfigResponse>(value) {
                        Ok(response) => {
                            update_ui(|state| {
                                state.config = Some(response);
                                state.drafts.remove("f-inbound-key");
                            });
                            set_notice(
                                NoticeKind::Success,
                                tr("访问密钥已更新", "Access key updated"),
                            );
                        }
                        Err(error) => set_notice(
                            NoticeKind::Error,
                            fail_text("保存访问密钥失败", "Failed to save access key", &error.to_string()),
                        ),
                    },
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("保存访问密钥失败", "Failed to save access key", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "clear-inbound-key" => {
            if with_ui(|state| state.locked("apiKey")) {
                flash_error(tr(
                    "访问密钥已由 DSH 锁定",
                    "The inbound access key is locked by DSH",
                ));
                return;
            }
            if !confirm(&tr(
                "确定要移除访问密钥吗？移除后，客户端将无需密钥即可访问代理端点。",
                "Remove the inbound access key? Clients will be able to call the proxy without a key.",
            )) {
                return;
            }
            spawn_local(async {
                if !begin_action() {
                    return;
                }
                match fetch_json("PUT", "/config", Some(json!({ "clearApiKey": true }))).await {
                    Ok(value) => match serde_json::from_value::<ConfigResponse>(value) {
                        Ok(response) => {
                            update_ui(|state| state.config = Some(response));
                            set_notice(
                                NoticeKind::Success,
                                tr("访问密钥已移除", "Access key removed"),
                            );
                        }
                        Err(error) => set_notice(
                            NoticeKind::Error,
                            fail_text("移除访问密钥失败", "Failed to remove access key", &error.to_string()),
                        ),
                    },
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("移除访问密钥失败", "Failed to remove access key", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "save-credential" => {
            let mode = with_ui(|state| state.login_mode.clone());
            let request = match mode.as_str() {
                "apiKey" => {
                    let api_key = dom_input("f-api-key").trim().to_string();
                    if api_key.is_empty() {
                        flash_error(tr("请输入 Open WebUI API Key", "Enter an Open WebUI API key"));
                        return;
                    }
                    LoginRequest {
                        mode: "apiKey".into(),
                        api_key,
                        token: String::new(),
                        email: String::new(),
                        password: String::new(),
                    }
                }
                "token" => {
                    let token = dom_input("f-token").trim().to_string();
                    if token.is_empty() {
                        flash_error(tr("请输入访问 Token", "Enter an access token"));
                        return;
                    }
                    LoginRequest {
                        mode: "token".into(),
                        api_key: String::new(),
                        token,
                        email: String::new(),
                        password: String::new(),
                    }
                }
                _ => {
                    let email = dom_input("f-email").trim().to_string();
                    let password = dom_input("f-password");
                    if email.is_empty() || password.is_empty() {
                        flash_error(tr(
                            "请输入邮箱和密码",
                            "Enter both email and password",
                        ));
                        return;
                    }
                    LoginRequest {
                        mode: "password".into(),
                        api_key: String::new(),
                        token: String::new(),
                        email,
                        password,
                    }
                }
            };
            spawn_local(async move {
                if !begin_action() {
                    return;
                }
                let body = serde_json::to_value(&request).unwrap_or(Value::Null);
                match fetch_json("POST", "/auth/login", Some(body)).await {
                    Ok(value) => match serde_json::from_value::<LoginResult>(value) {
                        Ok(result) => {
                            let ok = result.ok;
                            set_notice(
                                if ok { NoticeKind::Success } else { NoticeKind::Error },
                                result.message,
                            );
                            if ok {
                                update_ui(|state| {
                                    for key in ["f-api-key", "f-token", "f-email", "f-password"] {
                                        state.drafts.remove(key);
                                    }
                                });
                                if let Ok(status) = api_status().await {
                                    update_ui(|state| state.status = Some(status));
                                }
                                if let Ok(models) = api_models(false).await {
                                    update_ui(|state| state.models = Some(models));
                                }
                            }
                        }
                        Err(error) => set_notice(
                            NoticeKind::Error,
                            fail_text("登录失败", "Sign-in failed", &error.to_string()),
                        ),
                    },
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("登录失败", "Sign-in failed", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "clear-credential" => {
            if !confirm(&tr(
                "确定要移除已保存的 Open WebUI 凭据吗？",
                "Remove the saved Open WebUI credential?",
            )) {
                return;
            }
            spawn_local(async {
                if !begin_action() {
                    return;
                }
                match fetch_json("POST", "/auth/logout", None).await {
                    Ok(value) => {
                        let message = value
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| tr("已移除凭据", "Credential removed"));
                        set_notice(NoticeKind::Success, message);
                        if let Ok(status) = api_status().await {
                            update_ui(|state| state.status = Some(status));
                        }
                    }
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("移除凭据失败", "Failed to remove credential", &error.to_string()),
                    ),
                }
                end_action();
            });
        }
        "save-prices" => match collect_prices() {
            Ok((currency, prices)) => {
                let body = PricesResponse { currency, prices };
                spawn_local(async move {
                    if !begin_action() {
                        return;
                    }
                    let json_body = serde_json::to_value(&body).unwrap_or(Value::Null);
                    match fetch_json("PUT", "/prices", Some(json_body)).await {
                        Ok(value) => match serde_json::from_value::<PricesFile>(value) {
                            Ok(saved) => {
                                update_ui(|state| {
                                    state.prices = Some(saved);
                                    state
                                        .drafts
                                        .retain(|key, _| !key.starts_with("f-px-") && key != "f-price-currency");
                                });
                                if let Ok(models) = api_models(false).await {
                                    update_ui(|state| state.models = Some(models));
                                }
                                set_notice(NoticeKind::Success, tr("价格表已保存", "Prices saved"));
                            }
                            Err(error) => set_notice(
                                NoticeKind::Error,
                                fail_text("保存价格失败", "Failed to save prices", &error.to_string()),
                            ),
                        },
                        Err(error) => set_notice(
                            NoticeKind::Error,
                            fail_text("保存价格失败", "Failed to save prices", &error.to_string()),
                        ),
                    }
                    end_action();
                });
            }
            Err(error) => flash_error(fail_text("保存价格失败", "Failed to save prices", &error)),
        },
        "copy" => {
            let text = element_attr(&element, "data-copy");
            copy_text(text);
        }
        _ => {}
    }
}

fn on_change(element: Element) {
    let change = element_attr(&element, "data-change");
    match change.as_str() {
        "toggle-model" => {
            let Some(input) = element.dyn_ref::<HtmlInputElement>() else {
                return;
            };
            let enabled = input.checked();
            let id = element_attr(&element, "data-id");
            spawn_local(async move {
                if !begin_action() {
                    return;
                }
                let body = json!({ "id": id, "enabled": enabled });
                match fetch_json("POST", "/models/toggle", Some(body)).await {
                    Ok(_) => {
                        update_ui(|state| {
                            if let Some(models) = &mut state.models {
                                if let Some(row) = models.models.iter_mut().find(|row| row.id == id) {
                                    row.disabled = !enabled;
                                }
                            }
                        });
                        set_notice(NoticeKind::Success, tr("模型状态已更新", "Model updated"));
                    }
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("更新模型失败", "Failed to update model", &error),
                    ),
                }
                end_action();
            });
        }
        "toggle-service" => {
            let Some(input) = element.dyn_ref::<HtmlInputElement>() else {
                return;
            };
            let enabled = input.checked();
            if with_ui(|state| state.locked("enabled")) {
                render::render();
                return;
            }
            spawn_local(async move {
                if !begin_action() {
                    return;
                }
                match fetch_json("PUT", "/config", Some(json!({ "enabled": enabled }))).await {
                    Ok(value) => match serde_json::from_value::<ConfigResponse>(value) {
                        Ok(response) => {
                            update_ui(|state| state.config = Some(response));
                            set_notice(
                                NoticeKind::Success,
                                tr("服务状态已更新", "Service state updated"),
                            );
                        }
                        Err(error) => set_notice(
                            NoticeKind::Error,
                            fail_text(
                                "更新服务状态失败",
                                "Failed to update service state",
                                &error.to_string(),
                            ),
                        ),
                    },
                    Err(error) => set_notice(
                        NoticeKind::Error,
                        fail_text("更新服务状态失败", "Failed to update service state", &error),
                    ),
                }
                end_action();
            });
        }
        _ => {}
    }
}

fn probe_models(ids: Vec<String>) {
    spawn_local(async move {
        if !begin_action() {
            return;
        }
        let body = json!({ "models": ids, "force": false });
        match fetch_json("POST", "/models/probe", Some(body)).await {
            Ok(value) => match serde_json::from_value::<EffortResponse>(value) {
                Ok(response) => {
                    let failed = response.probed.iter().filter(|probe| probe.error.is_some()).count();
                    let first_error = response
                        .probed
                        .iter()
                        .find_map(|probe| probe.error.as_ref().map(|error| format!("{}: {error}", probe.model)));
                    let count = response.probed.len();
                    update_ui(|state| {
                        if let Some(models) = &mut state.models {
                            for probe in &response.probed {
                                if let Some(row) = models.models.iter_mut().find(|row| row.id == probe.model) {
                                    row.levels = probe.levels.clone();
                                    row.probed_at = probe.at;
                                }
                            }
                        }
                    });
                    if failed == 0 {
                        let text = with_ui(|state| {
                            format!("{} {} {}", state.t("已探测", "Probed"), count, state.t("个模型", "model(s)"))
                        });
                        set_notice(NoticeKind::Success, text);
                    } else {
                        let text = format!(
                            "{} ({failed}): {}",
                            tr("部分模型探测失败", "Some models failed"),
                            first_error.unwrap_or_default()
                        );
                        set_notice(NoticeKind::Error, text);
                    }
                }
                Err(error) => set_notice(
                    NoticeKind::Error,
                    fail_text("探测失败", "Probe failed", &error.to_string()),
                ),
            },
            Err(error) => set_notice(NoticeKind::Error, fail_text("探测失败", "Probe failed", &error.to_string())),
        }
        end_action();
    });
}

fn sync_models(ids: Vec<String>) {
    if ids.is_empty() {
        flash_info(tr("没有可同步的模型", "No models to sync"));
        return;
    }
    spawn_local(async move {
        if !begin_action() {
            return;
        }
        let body = json!({ "models": ids, "probe": false });
        match fetch_json("POST", "/models/sync", Some(body)).await {
            Ok(value) => match serde_json::from_value::<SyncResult>(value) {
                Ok(result) => {
                    let ok = result.ok;
                    let text = format!(
                        "{}: {}",
                        tr(
                            if ok { "同步完成" } else { "同步失败" },
                            if ok { "Sync complete" } else { "Sync failed" },
                        ),
                        result.message
                    );
                    set_notice(if ok { NoticeKind::Success } else { NoticeKind::Error }, text);
                    if let Ok(status) = api_status().await {
                        update_ui(|state| state.status = Some(status));
                    }
                    if let Ok(config) = api_config().await {
                        update_ui(|state| state.config = Some(config));
                    }
                    if let Ok(models) = api_models(false).await {
                        update_ui(|state| state.models = Some(models));
                    }
                }
                Err(error) => set_notice(
                    NoticeKind::Error,
                    fail_text("同步失败", "Sync failed", &error.to_string()),
                ),
            },
            Err(error) => set_notice(
                NoticeKind::Error,
                fail_text("同步失败", "Sync failed", &error.to_string()),
            ),
        }
        end_action();
    });
}

fn copy_text(text: String) {
    spawn_local(async move {
        let result = match web_sys::window() {
            Some(window) => {
                let promise = window.navigator().clipboard().write_text(&text);
                JsFuture::from(promise).await.map(|_| ()).map_err(js_error)
            }
            None => Err("no window".to_string()),
        };
        match result {
            Ok(()) => {
                set_notice(NoticeKind::Success, tr("已复制", "Copied"));
                render::render();
            }
            Err(error) => {
                set_notice(
                    NoticeKind::Error,
                    fail_text("复制失败", "Copy failed", &error.to_string()),
                );
                render::render();
            }
        }
    });
}

fn collect_prices() -> Result<(String, BTreeMap<String, PriceEntry>), String> {
    let currency = dom_input("f-price-currency").trim().to_string();
    let Some(window) = web_sys::window() else {
        return Err("no window".to_string());
    };
    let Some(document) = window.document() else {
        return Err("no document".to_string());
    };
    let Some(root) = document.get_element_by_id("app") else {
        return Err("no app root".to_string());
    };
    let nodes = root
        .query_selector_all(".price-input")
        .map_err(|_| "cannot read price inputs".to_string())?;
    let mut raw: BTreeMap<String, (f64, f64, f64)> = BTreeMap::new();
    for index in 0..nodes.length() {
        let Some(node) = nodes.item(index) else {
            continue;
        };
        let Ok(element) = node.dyn_into::<Element>() else {
            continue;
        };
        let Some(input) = element.dyn_ref::<HtmlInputElement>() else {
            continue;
        };
        let value = input.value();
        let text = value.trim();
        if text.is_empty() {
            continue;
        }
        let parsed: f64 = text
            .parse()
            .map_err(|_| format!("invalid number \"{text}\""))?;
        if !parsed.is_finite() || parsed < 0.0 {
            return Err(format!("invalid price \"{text}\""));
        }
        let model = element_attr(&element, "data-model");
        let kind = element_attr(&element, "data-kind");
        if model.is_empty() {
            continue;
        }
        let entry = raw.entry(model).or_insert((0.0, 0.0, 0.0));
        match kind.as_str() {
            "input" => entry.0 = parsed,
            "cached" => entry.1 = parsed,
            "output" => entry.2 = parsed,
            _ => {}
        }
    }
    let mut prices = BTreeMap::new();
    for (model, (input, cached, output)) in raw {
        prices.insert(model, PriceEntry { input, cached, output });
    }
    Ok((currency, prices))
}
