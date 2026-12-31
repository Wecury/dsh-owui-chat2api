use std::collections::BTreeSet;

use owui_core::{DailyUsage, ModelRow, PriceEntry, UsageReport};
use wasm_bindgen::JsValue;

use crate::{
    apply_document, capture_drafts, get_root, restore_drafts, with_ui, Lang, NoticeKind, Tab,
    UiState,
};

pub(crate) fn render() {
    capture_drafts();
    let html = with_ui(build);
    if let Some(root) = get_root() {
        root.set_inner_html(&html);
    }
    restore_drafts();
    apply_document();
}

fn build(state: &UiState) -> String {
    let mut out = String::from("<div class=\"shell\">");
    out.push_str(&topbar(state));
    out.push_str(&tabs(state));
    out.push_str(&format!(
        "<div class=\"progress-bar{}\"><span></span></div>",
        if state.busy { " active" } else { "" }
    ));
    if let Some(notice) = &state.notice {
        out.push_str(&notice_html(state, notice));
    }
    out.push_str("<main class=\"main\">");
    if !state.booted {
        out.push_str(&loading(state));
    } else {
        match state.tab {
            Tab::Overview => out.push_str(&overview(state)),
            Tab::Models => out.push_str(&models_page(state)),
            Tab::Usage => out.push_str(&usage_page(state)),
            Tab::Pricing => out.push_str(&pricing_page(state)),
            Tab::Settings => out.push_str(&settings_page(state)),
        }
    }
    out.push_str("</main>");
    out.push_str(&footer(state));
    out.push_str("</div>");
    out
}

fn topbar(state: &UiState) -> String {
    let mut out = String::from(
        "<header class=\"topbar\"><div class=\"brand\"><div class=\"brand-mark\">",
    );
    out.push_str(icon("cable"));
    out.push_str(
        "</div><div><div class=\"brand-title\">OWUI Bridge</div><div class=\"brand-sub\">",
    );
    out.push_str(&esc(state.t("控制面板", "Control Panel")));
    out.push_str("</div></div></div><div class=\"top-actions\">");

    if let Some(enabled) = state.service_enabled() {
        let (class, label) = if enabled {
            ("on", state.t("服务运行中", "Service running"))
        } else {
            ("off", state.t("服务已暂停", "Service paused"))
        };
        out.push_str(&format!(
            "<span class=\"pill {class}\"><span class=\"dot\"></span>{}</span>",
            esc(label)
        ));
    }
    if let Some(status) = &state.status {
        let (label, _) = credential_text(state, &status.credential_state);
        let class = match status.credential_state.as_str() {
            "ok" => "on",
            "stale" => "off",
            _ => "",
        };
        out.push_str(&format!(
            "<span class=\"pill {class}\"><span class=\"dot\"></span>{}</span>",
            esc(&label)
        ));
    }

    let theme_title = if state.light {
        state.t("切换到深色外观", "Switch to dark theme")
    } else {
        state.t("切换到浅色外观", "Switch to light theme")
    };
    let theme_icon = icon(if state.light { "moon" } else { "sun" });
    out.push_str(&format!(
        "<button type=\"button\" class=\"icon-btn\" data-action=\"theme\" title=\"{title}\" aria-label=\"{title}\">{theme_icon}</button>",
        title = esc(theme_title),
    ));

    let (lang_title, lang_label) = if state.lang == Lang::Zh {
        ("Switch to English", "EN")
    } else {
        ("切换到中文", "中文")
    };
    out.push_str(&format!(
        "<button type=\"button\" class=\"icon-btn\" data-action=\"lang\" title=\"{title}\" aria-label=\"{title}\">{}<span>{}</span></button>",
        icon("globe"),
        esc(lang_label),
        title = esc(lang_title),
    ));

    let refresh_title = state.t("刷新全部数据", "Refresh all data");
    let disabled = if state.busy { " disabled" } else { "" };
    out.push_str(&format!(
        "<button type=\"button\" class=\"icon-btn\" data-action=\"refresh\" title=\"{title}\" aria-label=\"{title}\"{disabled}>{}</button>",
        icon("refresh"),
        title = esc(refresh_title),
    ));
    out.push_str("</div></header>");
    out
}

fn tabs(state: &UiState) -> String {
    let mut out = String::from("<nav class=\"tabs\" role=\"tablist\">");
    out.push_str(&tab_button(state, Tab::Overview, "overview", "总览", "Overview", "gauge"));
    out.push_str(&tab_button(state, Tab::Models, "models", "模型", "Models", "box"));
    out.push_str(&tab_button(state, Tab::Usage, "usage", "用量", "Usage", "chart"));
    out.push_str(&tab_button(state, Tab::Pricing, "pricing", "价格", "Pricing", "tag"));
    out.push_str(&tab_button(state, Tab::Settings, "settings", "设置", "Settings", "sliders"));
    out.push_str("</nav>");
    out
}

fn tab_button(
    state: &UiState,
    tab: Tab,
    id: &str,
    zh: &'static str,
    en: &'static str,
    icon_name: &str,
) -> String {
    let active = state.tab == tab;
    format!(
        "<button type=\"button\" class=\"tab{}\" data-action=\"tab\" data-tab=\"{id}\" role=\"tab\" aria-selected=\"{active}\">{}<span>{}</span></button>",
        if active { " active" } else { "" },
        icon(icon_name),
        esc(state.t(zh, en)),
    )
}

fn notice_html(state: &UiState, notice: &crate::Notice) -> String {
    let (class, icon_name) = match notice.kind {
        NoticeKind::Success => ("success", "check-circle"),
        NoticeKind::Error => ("error", "alert-triangle"),
        NoticeKind::Info => ("info", "info"),
    };
    let close = state.t("关闭提示", "Dismiss");
    format!(
        "<div class=\"notice {class}\"><span class=\"notice-icon\">{}</span><div class=\"notice-text\">{}</div><button type=\"button\" class=\"notice-close\" data-action=\"dismiss-notice\" aria-label=\"{}\" title=\"{}\">×</button></div>",
        icon(icon_name),
        esc(&notice.text),
        esc(close),
        esc(close),
    )
}

fn loading(state: &UiState) -> String {
    let mut out = String::from("<div class=\"loading-page\"><div class=\"loading-grid\">");
    for _ in 0..4 {
        out.push_str(
            "<div class=\"loading-card\"><div class=\"skeleton\" style=\"width:42%;height:11px\"></div><div class=\"skeleton\" style=\"width:62%;height:26px;margin-top:12px\"></div><div class=\"skeleton\" style=\"width:80%;height:10px;margin-top:10px\"></div></div>",
        );
    }
    out.push_str(
        "</div><div class=\"loading-card\"><div class=\"skeleton\" style=\"width:24%;height:12px\"></div><div class=\"skeleton\" style=\"width:100%;height:120px;margin-top:12px\"></div></div>",
    );
    out.push_str(&format!(
        "<p class=\"hint\">{}</p></div>",
        esc(state.t("正在读取后端状态…", "Loading backend state…"))
    ));
    out
}

fn footer(state: &UiState) -> String {
    let version = state
        .status
        .as_ref()
        .map(|status| status.version.clone())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let base = state
        .config
        .as_ref()
        .map(|response| response.config.base_url.clone())
        .unwrap_or_default();
    let left = if state.lang == Lang::Zh {
        format!("OWUI Bridge v{version} · Rust 核心 / WASM 控制台")
    } else {
        format!("OWUI Bridge v{version} · Rust core / WASM console")
    };
    format!(
        "<footer class=\"footer\"><span>{}</span><span class=\"wrap\">{}</span></footer>",
        esc(&left),
        esc(&base)
    )
}

fn page_head(title: &str, subtitle: &str, actions: &str) -> String {
    format!(
        "<div class=\"page-head\"><div><h1>{}</h1><p>{}</p></div><div class=\"page-actions\">{}</div></div>",
        esc(title),
        esc(subtitle),
        actions
    )
}

fn action_button(
    state: &UiState,
    action: &str,
    zh: &'static str,
    en: &'static str,
    icon_name: Option<&str>,
    primary: bool,
    extra_disabled: bool,
) -> String {
    let mut out = String::from("<button type=\"button\" class=\"btn");
    if primary {
        out.push_str(" primary");
    }
    out.push_str("\" data-action=\"");
    out.push_str(action);
    out.push('"');
    if state.busy || extra_disabled {
        out.push_str(" disabled");
    }
    out.push('>');
    if let Some(icon_name) = icon_name {
        out.push_str(icon(icon_name));
    }
    out.push_str("<span>");
    out.push_str(&esc(state.t(zh, en)));
    out.push_str("</span></button>");
    out
}

fn copy_code(state: &UiState, value: &str) -> String {
    let label = state.t("复制", "Copy");
    format!(
        "<div class=\"inline-field\"><div class=\"code-block\" style=\"flex:1\">{}</div><button type=\"button\" class=\"btn small icon-only\" data-action=\"copy\" data-copy=\"{}\" title=\"{}\" aria-label=\"{}\">{}</button></div>",
        esc(value),
        esc(value),
        esc(label),
        esc(label),
        icon("copy"),
    )
}

fn stat(label: &str, value: &str, sub: &str) -> String {
    format!(
        "<div class=\"stat\"><div class=\"stat-label\">{}</div><div class=\"stat-value\">{}</div><div class=\"stat-sub\">{}</div></div>",
        esc(label),
        esc(value),
        esc(sub)
    )
}

fn no_data(state: &UiState) -> String {
    format!(
        "<div class=\"empty\"><strong>{}</strong><span>{}</span><div style=\"margin-top:6px\">{}</div></div>",
        esc(state.t("暂无数据", "No data yet")),
        esc(state.t(
            "请刷新，或确认 Rust 后端正在运行。",
            "Refresh, or check that the Rust backend is running."
        )),
        action_button(state, "refresh", "刷新", "Refresh", Some("refresh"), false, false),
    )
}

fn banner(state: &UiState, kind: &str, icon_name: &str, text: &str, settings_action: bool) -> String {
    let action = if settings_action {
        format!(
            "<button type=\"button\" class=\"btn small\" data-action=\"tab\" data-tab=\"settings\"{}>{}</button>",
            if state.busy { " disabled" } else { "" },
            esc(state.t("打开设置", "Open settings")),
        )
    } else {
        String::new()
    };
    format!(
        "<div class=\"banner {kind}\">{}{}<div class=\"wrap\" style=\"flex:1\">{}</div></div>",
        icon(icon_name),
        "",
        esc(text),
    )
    .replacen("</div></div>", &format!("</div>{action}</div>"), 1)
}

fn credential_text(state: &UiState, status: &str) -> (String, &'static str) {
    match status {
        "missing" => (state.t("未配置", "Not configured").to_string(), ""),
        "unknown" => (state.t("待验证", "Unverified").to_string(), "warn"),
        "ok" => (state.t("可用", "OK").to_string(), "ok"),
        "stale" => (state.t("已失效", "Stale").to_string(), "bad"),
        other => (other.to_string(), ""),
    }
}

fn currency(state: &UiState) -> String {
    if let Some(prices) = &state.prices {
        if !prices.currency.trim().is_empty() {
            return prices.currency.trim().to_string();
        }
    }
    if let Some(models) = &state.models {
        if !models.currency.trim().is_empty() {
            return models.currency.trim().to_string();
        }
    }
    "USD".to_string()
}

fn total_cost(report: &UsageReport) -> Option<f64> {
    let mut sum = 0.0;
    let mut any = false;
    for model in &report.per_model {
        if let Some(cost) = model.cost {
            sum += cost;
            any = true;
        }
    }
    if any { Some(sum) } else { None }
}

fn short_day(day: &str) -> &str {
    day.get(5..10).unwrap_or(day)
}

fn daily_chart(state: &UiState, daily: &[DailyUsage]) -> String {
    let mut days: Vec<&DailyUsage> = daily.iter().rev().take(14).collect();
    days.reverse();
    let max_calls = days.iter().map(|day| day.calls).max().unwrap_or(0);
    if max_calls <= 0 {
        return format!(
            "<div class=\"empty\"><strong>{}</strong><span>{}</span></div>",
            esc(state.t("暂无用量", "No usage yet")),
            esc(state.t(
                "发起请求后会在这里显示每日趋势。",
                "Daily trends appear here after requests are made."
            )),
        );
    }
    let mut out = String::from("<div class=\"chart-wrap\">");
    for day in days {
        let percentage = ((day.calls as f64 / max_calls as f64) * 100.0).max(2.0);
        let title = format!(
            "{} · {} {} · {} {}",
            day.day,
            fmt_num(day.calls),
            state.t("次请求", "calls"),
            fmt_num(day.in_tokens + day.out_tokens),
            state.t("Token", "tokens")
        );
        out.push_str(&format!(
            "<div class=\"bar-col\" title=\"{}\"><div class=\"bar-track\"><div class=\"bar-fill\" style=\"height:{percentage:.1}%\"></div></div><div class=\"bar-label\">{}</div></div>",
            esc(&title),
            esc(short_day(&day.day)),
        ));
    }
    out.push_str("</div>");
    out
}

fn overview(state: &UiState) -> String {
    let mut out = page_head(
        state.t("总览", "Overview"),
        state.t(
            "查看服务健康状态、上游凭据与今日流量。",
            "Service health, upstream credential and today's traffic.",
        ),
        &action_button(state, "refresh", "刷新", "Refresh", Some("refresh"), false, false),
    );
    let Some(status) = &state.status else {
        out.push_str(&no_data(state));
        return out;
    };
    let Some(config) = &state.config else {
        out.push_str(&no_data(state));
        return out;
    };
    let cfg = &config.config;

    if !cfg.enabled {
        out.push_str(&banner(
            state,
            "warn",
            "alert-triangle",
            state.t(
                "代理服务当前处于暂停状态，新请求会被拒绝。",
                "The proxy is paused and new requests will be refused.",
            ),
            true,
        ));
    }
    if status.credential_state == "missing" || !status.credential_present {
        out.push_str(&banner(
            state,
            "warn",
            "alert-triangle",
            state.t(
                "尚未配置 Open WebUI 凭据；代理请求会失败。",
                "No Open WebUI credential is configured; proxied requests will fail.",
            ),
            true,
        ));
    } else if status.credential_state == "stale" {
        out.push_str(&banner(
            state,
            "bad",
            "alert-triangle",
            state.t(
                "Open WebUI 凭据已失效，请重新登录或更换 API Key。",
                "The Open WebUI credential is stale; sign in again or replace the API key.",
            ),
            true,
        ));
    }
    if status.browser_login.state == "running" {
        out.push_str(&banner(
            state,
            "info",
            "globe",
            state.t(
                "浏览器登录窗口已打开，请在窗口里完成 Open WebUI 登录。",
                "A browser sign-in window is open. Complete the Open WebUI sign-in there.",
            ),
            true,
        ));
    } else if status.browser_login.state == "failed" && !status.browser_login.message.trim().is_empty() {
        let text = format!(
            "{}: {}",
            state.t("浏览器登录未完成", "Browser sign-in did not finish"),
            status.browser_login.message
        );
        out.push_str(&banner(state, "warn", "alert-triangle", &text, true));
    }
    if let Some(models) = &state.models {
        if !models.upstream_ok {
            let detail = models.upstream_error.clone().unwrap_or_default();
            let text = if detail.is_empty() {
                state.t("无法连接 Open WebUI 上游。", "Open WebUI upstream is unreachable.").to_string()
            } else {
                format!("{}: {detail}", state.t("无法连接 Open WebUI 上游", "Open WebUI upstream is unreachable"))
            };
            out.push_str(&banner(state, "bad", "alert-triangle", &text, true));
        }
    }

    let active_models = state
        .models
        .as_ref()
        .map(|models| models.models.iter().filter(|row| !row.disabled).count())
        .unwrap_or(0);
    let total_models = state
        .models
        .as_ref()
        .map(|models| models.models.len())
        .unwrap_or(0);

    let today_summary = state
        .day_usage
        .as_ref()
        .and_then(|report| report.summary.as_ref());
    let today_cost = state.day_usage.as_ref().and_then(total_cost);
    let cur = currency(state);

    out.push_str("<div class=\"stat-grid\">");
    out.push_str(&stat(
        state.t("服务状态", "Service"),
        if cfg.enabled { state.t("运行中", "Running") } else { state.t("已暂停", "Paused") },
        &format!(
            "v{} · {} {}",
            status.version,
            state.t("已运行", "up"),
            fmt_uptime(status.uptime_secs)
        ),
    ));
    let (cred_label, _) = credential_text(state, &status.credential_state);
    out.push_str(&stat(
        state.t("上游凭据", "Upstream credential"),
        &cred_label,
        if status.credential_url.trim().is_empty() {
            state.t("尚未绑定地址", "No address bound")
        } else {
            &status.credential_url
        },
    ));
    out.push_str(&stat(
        state.t("累计请求", "Requests"),
        &fmt_num(status.requests as i64),
        &format!(
            "{} {} · {} {}",
            state.t("流式", "Streams"),
            fmt_num(status.stream_requests as i64),
            state.t("错误", "Errors"),
            fmt_num(status.errors as i64)
        ),
    ));
    let last_value = status
        .last_status
        .map(|code| code.to_string())
        .unwrap_or_else(|| "—".to_string());
    let last_sub = status
        .last_model
        .clone()
        .or_else(|| status.last_request_at.clone())
        .unwrap_or_else(|| "—".to_string());
    out.push_str(&stat(state.t("最近请求", "Last request"), &last_value, &last_sub));
    out.push_str(&stat(
        state.t("模型", "Models"),
        &format!("{active_models} / {total_models}"),
        &format!(
            "{} {}",
            fmt_num(status.models_cached as i64),
            state.t("个缓存模型", "cached models")
        ),
    ));
    out.push_str(&stat(
        state.t("今日请求", "Calls today"),
        &fmt_num(today_summary.map(|summary| summary.calls).unwrap_or(0)),
        &format!(
            "{} {}",
            state.t("错误", "errors"),
            fmt_num(today_summary.map(|summary| summary.errors).unwrap_or(0))
        ),
    ));
    out.push_str(&stat(
        state.t("今日 Token", "Tokens today"),
        &fmt_compact(today_summary.map(|summary| summary.in_tokens + summary.out_tokens).unwrap_or(0)),
        &format!(
            "{} {} · {} {}",
            state.t("入", "in"),
            fmt_compact(today_summary.map(|summary| summary.in_tokens).unwrap_or(0)),
            state.t("出", "out"),
            fmt_compact(today_summary.map(|summary| summary.out_tokens).unwrap_or(0))
        ),
    ));
    out.push_str(&stat(
        state.t("今日估算", "Est. cost today"),
        &today_cost
            .map(|cost| fmt_money(cost, &cur))
            .unwrap_or_else(|| "—".to_string()),
        if today_cost.is_some() {
            state.t("按价格表估算", "Estimated from prices")
        } else {
            state.t("未配置价格", "No prices configured")
        },
    ));
    out.push_str("</div>");

    let host = if cfg.host.trim().is_empty() {
        "127.0.0.1".to_string()
    } else if matches!(cfg.host.trim(), "0.0.0.0" | "::") {
        "127.0.0.1".to_string()
    } else {
        cfg.host.trim().to_string()
    };
    let endpoint = format!("http://{}:{}/v1", host, cfg.port);
    let cred_class = credential_text(state, &status.credential_state).1;

    let connection = format!(
        "<div class=\"card\"><div class=\"card-head\"><div><h2>{}</h2><p>{}</p></div><span class=\"badge blue\">OpenAI · Anthropic · Responses</span></div>\
         <div class=\"field\"><div class=\"field-label\">{}</div>{}</div>\
         <div class=\"field\" style=\"margin-top:12px\"><div class=\"field-label\">{}</div>{}</div>\
         <dl class=\"kv\" style=\"margin-top:14px\">\
           <dt>{}</dt><dd><span class=\"badge {cred_class}\">{}</span></dd>\
           <dt>{}</dt><dd>{}</dd>\
           <dt>{}</dt><dd>{}</dd>\
         </dl>\
         <p class=\"hint\">{}</p></div>",
        esc(state.t("接入信息", "Endpoints")),
        esc(state.t("OpenAI 兼容端点，同时在 /messages 与 /responses 提供兼容接口。", "OpenAI-compatible endpoint, with /messages and /responses alongside.")),
        esc(state.t("本地代理 Base URL", "Local proxy base URL")),
        copy_code(state, &endpoint),
        esc(state.t("上游 Open WebUI", "Upstream Open WebUI")),
        copy_code(state, &cfg.base_url),
        esc(state.t("上游凭据", "Upstream credential")),
        esc(&cred_label),
        esc(state.t("入站访问密钥", "Inbound access key")),
        if cfg.api_key_set {
            esc(state.t("已启用（客户端需携带密钥）", "Required (clients must send the key)"))
        } else {
            esc(state.t("未设置（无需客户端密钥）", "Not set (no client key required)"))
        },
        esc(state.t("运行地址", "Listening on")),
        format!("{}:{}", esc(&cfg.host), cfg.port),
        esc(state.t(
            "DSH 中的 provider 会使用本地代理端点；修改上游地址后请在设置页保存并重新同步模型。",
            "The DSH provider uses the local proxy endpoint; after changing the upstream URL, save it in Settings and sync models again.",
        )),
    );

    let week_card = weekly_card(state);
    out.push_str(&format!(
        "<div class=\"split-grid\"><div>{connection}</div><div>{week_card}</div></div>"
    ));

    if !status.recent_errors.is_empty() {
        out.push_str("<div class=\"card\"><div class=\"card-head\"><div><h2>");
        out.push_str(&esc(state.t("最近错误", "Recent errors")));
        out.push_str("</h2><p>");
        out.push_str(&esc(state.t("来自代理与上游的最近失败记录。", "Recent failures from the proxy and upstream.")));
        out.push_str("</p></div>");
        out.push_str(&format!(
            "<span class=\"badge bad\">{}</span></div><div class=\"error-list\">",
            fmt_num(status.recent_errors.len() as i64)
        ));
        for note in status.recent_errors.iter().take(6) {
            let class = if note.status >= 400 { "bad" } else { "" };
            let status_text = if note.status == 0 {
                "—".to_string()
            } else {
                note.status.to_string()
            };
            out.push_str(&format!(
                "<div class=\"error-item\"><div class=\"error-top\"><span class=\"badge {class}\">{}</span><span class=\"wrap\">{}</span><span class=\"mono\">{}</span></div><div class=\"error-detail wrap\">{}</div></div>",
                esc(&status_text),
                esc(&note.source),
                esc(&note.at),
                esc(&note.detail),
            ));
        }
        out.push_str("</div></div>");
    }

    out
}

fn weekly_card(state: &UiState) -> String {
    let mut out = String::from("<div class=\"card\"><div class=\"card-head\"><div><h2>");
    out.push_str(&esc(state.t("近 7 天用量", "Last 7 days")));
    out.push_str("</h2><p>");
    out.push_str(&esc(state.t("每日调用次数与 Token 趋势。", "Daily calls and token trend.")));
    out.push_str("</p></div>");
    if let Some(week) = &state.week_usage {
        if let Some(summary) = &week.summary {
            out.push_str(&format!(
                "<span class=\"badge accent\">{} {}</span></div>",
                fmt_num(summary.calls),
                state.t("次请求", "calls"),
            ));
        } else {
            out.push_str("</div>");
        }
        out.push_str(&daily_chart(state, &week.daily));
        if let Some(summary) = &week.summary {
            out.push_str(&format!(
                "<div class=\"model-stats\" style=\"margin-top:10px;justify-content:space-between\"><span>{} {}</span><span>{} {}</span><span>{} {}</span></div>",
                esc(state.t("输入", "In")),
                fmt_compact(summary.in_tokens),
                esc(state.t("输出", "Out")),
                fmt_compact(summary.out_tokens),
                esc(state.t("缓存", "Cached")),
                fmt_compact(summary.cached_tokens),
            ));
        }
    } else {
        out.push_str("</div>");
        out.push_str(&format!(
            "<div class=\"empty\"><strong>{}</strong><span>{}</span></div>",
            esc(state.t("暂无用量", "No usage yet")),
            esc(state.t("刷新后显示每日趋势。", "Refresh to load daily trends."))
        ));
    }
    out.push_str("</div>");
    out
}

fn models_page(state: &UiState) -> String {
    let has_models = state
        .models
        .as_ref()
        .map(|models| !models.models.is_empty())
        .unwrap_or(false);
    let mut actions = action_button(
        state,
        "refresh-models",
        "刷新模型",
        "Refresh models",
        Some("refresh"),
        false,
        false,
    );
    actions.push_str(&action_button(
        state,
        "probe-all",
        "探测全部",
        "Probe all",
        None,
        false,
        !has_models,
    ));
    actions.push_str(&action_button(
        state,
        "sync-models",
        "同步到 DSH",
        "Sync to DSH",
        None,
        true,
        !has_models,
    ));
    let mut out = page_head(
        state.t("模型", "Models"),
        state.t(
            "管理上游模型、思考等级与 DSH 模型列表。",
            "Manage upstream models, effort levels, and the DSH model list.",
        ),
        &actions,
    );
    let Some(models) = &state.models else {
        out.push_str(&no_data(state));
        return out;
    };

    if !models.upstream_ok {
        let detail = models.upstream_error.clone().unwrap_or_default();
        let text = if detail.is_empty() {
            state
                .t("上游暂时不可用，当前显示缓存的模型列表。", "Upstream is unavailable; showing the cached model list.")
                .to_string()
        } else {
            format!(
                "{}: {detail}",
                state.t("上游暂时不可用", "Upstream is unavailable")
            )
        };
        out.push_str(&banner(state, "bad", "alert-triangle", &text, true));
    } else if models.stale {
        out.push_str(&banner(
            state,
            "warn",
            "info",
            state.t(
                "上游暂时不可用，当前显示的是缓存模型列表。",
                "Upstream is temporarily unavailable; this is the cached model list.",
            ),
            false,
        ));
    }

    let filter = match state.model_filter.as_str() {
        "on" => "on",
        "off" => "off",
        _ => "all",
    };
    let enabled_count = models.models.iter().filter(|row| !row.disabled).count();
    let disabled_count = models.models.len() - enabled_count;
    let shown = models
        .models
        .iter()
        .filter(|row| match filter {
            "on" => !row.disabled,
            "off" => row.disabled,
            _ => true,
        })
        .count();

    let seg_button = |value: &str, zh: &'static str, en: &'static str, active: bool| {
        format!(
            "<button type=\"button\" class=\"{}\" data-action=\"model-filter\" data-value=\"{value}\">{}</button>",
            if active { "active" } else { "" },
            esc(state.t(zh, en)),
        )
    };
    out.push_str(&format!(
        "<div class=\"toolbar\"><div class=\"segmented\">{} {} {}</div><span class=\"spacer\"></span><span class=\"count-text\">{}: {} / {}</span></div>",
        seg_button("all", "全部", "All", filter == "all"),
        seg_button("on", "已启用", "Enabled", filter == "on"),
        seg_button("off", "已禁用", "Disabled", filter == "off"),
        esc(state.t("显示", "Showing")),
        shown,
        models.models.len(),
    ));
    let _ = (enabled_count, disabled_count);
    if !models.probe_levels.is_empty() {
        out.push_str(&format!(
            "<p class=\"hint\">{}: {}</p>",
            esc(state.t("可探测的思考等级", "Probe levels")),
            esc(&models.probe_levels.join(" · ")),
        ));
    }

    let rows: Vec<&ModelRow> = models
        .models
        .iter()
        .filter(|row| match filter {
            "on" => !row.disabled,
            "off" => row.disabled,
            _ => true,
        })
        .collect();
    if rows.is_empty() {
        out.push_str(&format!(
            "<div class=\"empty\"><strong>{}</strong><span>{}</span></div>",
            esc(state.t("没有符合条件的模型", "No matching models")),
            esc(state.t(
                "尝试切换筛选条件，或从上游刷新模型列表。",
                "Try another filter, or refresh the model list from upstream."
            )),
        ));
        return out;
    }
    out.push_str("<div class=\"model-list\">");
    for row in rows {
        out.push_str(&model_row(state, row));
    }
    out.push_str("</div>");
    out
}

fn model_row(state: &UiState, row: &ModelRow) -> String {
    let disabled_attr = if state.busy { " disabled" } else { "" };
    let disabled_class = if row.disabled { " is-disabled" } else { "" };
    let checked = if row.disabled { "" } else { " checked" };
    let switch_label = if row.disabled {
        state.t("启用此模型", "Enable this model")
    } else {
        state.t("禁用此模型", "Disable this model")
    };
    let switch = format!(
        "<label class=\"switch\" title=\"{}\"><input type=\"checkbox\"{checked}{disabled_attr} data-change=\"toggle-model\" data-id=\"{}\" aria-label=\"{}\"><span class=\"switch-track\"></span></label>",
        esc(switch_label),
        esc(&row.id),
        esc(switch_label),
    );

    let mut badges = String::new();
    if row.declared {
        badges.push_str(&format!(
            "<span class=\"badge accent\">{}</span>",
            esc(state.t("DSH 已声明", "Declared"))
        ));
    }
    if row.disabled {
        badges.push_str(&format!(
            "<span class=\"badge\">{}</span>",
            esc(state.t("已禁用", "Off"))
        ));
    }
    match &row.levels {
        Some(levels) if !levels.is_empty() => badges.push_str(&format!(
            "<span class=\"badge ok\">{} {}</span>",
            esc(state.t("已探测", "Probed")),
            levels.len()
        )),
        Some(_) => badges.push_str(&format!(
            "<span class=\"badge bad\">{}</span>",
            esc(state.t("无可用等级", "No levels"))
        )),
        None => badges.push_str(&format!(
            "<span class=\"badge warn\">{}</span>",
            esc(state.t("未探测", "Unprobed"))
        )),
    }
    if let Some(context) = row.context_length {
        badges.push_str(&format!(
            "<span class=\"badge\">{}</span>",
            esc(&format!("ctx {}", fmt_num(context)))
        ));
    }

    let levels = match &row.levels {
        Some(values) if !values.is_empty() => format!(
            "<span class=\"levels\">{}</span>",
            values
                .iter()
                .map(|value| format!("<span class=\"level-chip\">{}</span>", esc(value)))
                .collect::<String>()
        ),
        Some(_) => format!(
            "<span class=\"levels\"><span class=\"muted small\">{}</span></span>",
            esc(state.t("上游拒绝了所有等级", "All levels were rejected"))
        ),
        None => format!(
            "<span class=\"levels\"><span class=\"muted small\">{}</span></span>",
            esc(state.t("尚未探测", "Not probed yet"))
        ),
    };

    let cur = currency(state);
    let mut stats: Vec<String> = Vec::new();
    stats.push(format!(
        "{} {} {}",
        state.t("今日", "Today"),
        fmt_num(row.calls_today),
        state.t("次请求", "calls")
    ));
    stats.push(format!(
        "{} {} / {}",
        state.t("Token", "Tokens"),
        fmt_compact(row.in_tokens_today),
        fmt_compact(row.out_tokens_today)
    ));
    if let Some(cost) = row.cost_today {
        stats.push(fmt_money(cost, &cur));
    }
    let stats = stats.join(" · ");
    let probe_btn = format!(
        "<button type=\"button\" class=\"btn small\" data-action=\"probe-one\" data-id=\"{}\"{}>{}</button>",
        esc(&row.id),
        disabled_attr,
        esc(state.t("探测", "Probe")),
    );
    let raw = if row.name != row.id {
        format!("<div class=\"model-raw\">{}</div>", esc(&row.id))
    } else {
        String::new()
    };

    format!(
        "<div class=\"model-row{disabled_class}\"><div class=\"model-top\">{switch}<div class=\"model-id\"><div class=\"model-name\">{}</div>{raw}</div><div class=\"model-badges\">{badges}</div></div><div class=\"model-bottom\"><div class=\"levels\">{levels}</div><div class=\"model-stats\">{stats}</div><div class=\"model-actions\">{probe_btn}</div></div></div>",
        esc(&row.name),
    )
}

fn usage_page(state: &UiState) -> String {
    let mut out = page_head(
        state.t("用量", "Usage"),
        state.t(
            "按时间范围查看调用、Token、缓存命中与估算花费。",
            "Calls, tokens, cache hits and estimated costs by time range.",
        ),
        &action_button(state, "refresh", "刷新", "Refresh", Some("refresh"), false, false),
    );

    let ranges = [
        ("today", "今天", "Today"),
        ("week", "7 天", "7 days"),
        ("month", "本月", "This month"),
        ("all", "累计", "All time"),
        ("recent", "最近请求", "Recent"),
    ];
    out.push_str("<div class=\"toolbar\"><div class=\"segmented\">");
    for (value, zh, en) in ranges {
        let active = state.usage_range == value;
        out.push_str(&format!(
            "<button type=\"button\" class=\"{}\" data-action=\"usage-range\" data-value=\"{value}\"{}{}>{}</button>",
            if active { "active" } else { "" },
            if state.busy { " disabled" } else { "" },
            "",
            esc(state.t(zh, en)),
        ));
    }
    out.push_str("</div></div>");

    let Some(report) = &state.usage else {
        out.push_str(&no_data(state));
        return out;
    };
    let cur = currency(state);

    if report.range == "recent" {
        out.push_str(&format!(
            "<div class=\"card\"><div class=\"card-head\"><div><h2>{}</h2><p>{}</p></div><span class=\"badge\">{}</span></div>{}</div>",
            esc(state.t("最近请求", "Recent requests")),
            esc(state.t("最近完成的代理调用明细。", "The most recent completed proxy calls.")),
            fmt_num(report.rows.as_ref().map(|rows| rows.len() as i64).unwrap_or(0)),
            usage_rows_table(state, report, &cur),
        ));
        return out;
    }

    if let Some(summary) = &report.summary {
        out.push_str("<div class=\"stat-grid\">");
        out.push_str(&stat(
            state.t("请求数", "Calls"),
            &fmt_num(summary.calls),
            &format!(
                "{} {} · {} {}",
                state.t("错误", "errors"),
                fmt_num(summary.errors),
                state.t("估算", "estimated"),
                fmt_num(summary.estimated_calls)
            ),
        ));
        out.push_str(&stat(
            state.t("Token 总量", "Total tokens"),
            &fmt_compact(summary.in_tokens + summary.out_tokens),
            &format!(
                "{} {} · {} {}",
                state.t("入", "in"),
                fmt_compact(summary.in_tokens),
                state.t("出", "out"),
                fmt_compact(summary.out_tokens)
            ),
        ));
        let cache_rate = if summary.in_tokens > 0 {
            format!("{:.1}%", (summary.cached_tokens as f64 / summary.in_tokens as f64) * 100.0)
        } else {
            "—".to_string()
        };
        out.push_str(&stat(
            state.t("缓存命中", "Cache hit"),
            &cache_rate,
            &format!(
                "{} {}",
                state.t("缓存 Token", "cached tokens"),
                fmt_compact(summary.cached_tokens)
            ),
        ));
        out.push_str(&stat(
            state.t("估算花费", "Est. cost"),
            &total_cost(report)
                .map(|cost| fmt_money(cost, &cur))
                .unwrap_or_else(|| "—".to_string()),
            if total_cost(report).is_some() {
                state.t("按价格表估算", "Estimated from prices")
            } else {
                state.t("未配置价格", "No prices configured")
            },
        ));
        let avg_latency = if summary.calls > 0 {
            format!("{:.0} ms", summary.latency_ms as f64 / summary.calls as f64)
        } else {
            "—".to_string()
        };
        let avg_ttft = if summary.ttft_calls > 0 {
            format!("{:.0} ms", summary.ttft_ms as f64 / summary.ttft_calls as f64)
        } else {
            "—".to_string()
        };
        out.push_str(&stat(
            state.t("平均延迟", "Avg latency"),
            &avg_latency,
            &format!("{} {}", state.t("首字", "TTFT"), avg_ttft),
        ));
        out.push_str("</div>");
    }

    out.push_str(&format!(
        "<div class=\"card\"><div class=\"card-head\"><div><h2>{}</h2><p>{}</p></div></div>{}</div>",
        esc(state.t("每日趋势", "Daily trend")),
        esc(state.t("最多显示最近 14 天。", "Showing up to the last 14 days.")),
        daily_chart(state, &report.daily),
    ));

    let per_model = if report.per_model.is_empty() {
        format!(
            "<div class=\"empty\"><strong>{}</strong><span>{}</span></div>",
            esc(state.t("暂无模型用量", "No model usage yet")),
            esc(state.t("发起请求后这里会出现按模型汇总的数据。", "Per-model totals will appear here after requests.")),
        )
    } else {
        let mut table = String::from("<div class=\"table-wrap\"><table class=\"table\"><thead><tr>");
        table.push_str(&format!(
            "<th>{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th></tr></thead><tbody>",
            esc(state.t("模型", "Model")),
            esc(state.t("请求", "Calls")),
            esc(state.t("输入 / 输出", "In / Out")),
            esc(state.t("缓存", "Cached")),
            esc(state.t("费用", "Cost")),
        ));
        for model in &report.per_model {
            table.push_str(&format!(
                "<tr><td class=\"model-cell\">{}</td><td class=\"num\">{}</td><td class=\"num\">{} / {}</td><td class=\"num\">{}</td><td class=\"num\">{}</td></tr>",
                esc(&model.model),
                fmt_num(model.summary.calls),
                fmt_compact(model.summary.in_tokens),
                fmt_compact(model.summary.out_tokens),
                fmt_compact(model.summary.cached_tokens),
                model.cost.map(|cost| fmt_money(cost, &cur)).unwrap_or_else(|| "—".into()),
            ));
        }
        table.push_str("</tbody></table></div>");
        table
    };
    out.push_str(&format!(
        "<div class=\"card\"><div class=\"card-head\"><div><h2>{}</h2><p>{}</p></div></div>{}</div>",
        esc(state.t("按模型汇总", "By model")),
        esc(state.t("费用只统计已配置价格的模型。", "Costs only include models with configured prices.")),
        per_model,
    ));

    if report.rows.is_some() {
        out.push_str(&format!(
            "<div class=\"card\"><div class=\"card-head\"><div><h2>{}</h2><p>{}</p></div></div>{}</div>",
            esc(state.t("最近请求", "Recent requests")),
            esc(state.t("当前范围内的最新调用。", "Latest calls in this range.")),
            usage_rows_table(state, report, &cur),
        ));
    }
    out
}

fn usage_rows_table(state: &UiState, report: &UsageReport, cur: &str) -> String {
    let Some(rows) = &report.rows else {
        return String::new();
    };
    if rows.is_empty() {
        return format!(
            "<div class=\"empty\"><strong>{}</strong><span>{}</span></div>",
            esc(state.t("暂无请求记录", "No requests yet")),
            esc(state.t("发起一次模型调用后，这里会出现明细。", "Make a model call and the details will appear here.")),
        );
    }
    let mut table = String::from("<div class=\"table-wrap\"><table class=\"table wide\"><thead><tr>");
    table.push_str(&format!(
        "<th>{}</th><th>{}</th><th>{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th></tr></thead><tbody>",
        esc(state.t("时间", "Time")),
        esc(state.t("模型", "Model")),
        esc(state.t("状态", "Status")),
        esc(state.t("Token 入 / 出", "Tokens in / out")),
        esc(state.t("延迟", "Latency")),
        esc(state.t("费用", "Cost")),
    ));
    for row in rows {
        let (status_class, status_text) = if row.status == 0 {
            ("bad", "—".to_string())
        } else if row.status >= 400 {
            ("bad", row.status.to_string())
        } else {
            ("ok", row.status.to_string())
        };
        let mut flags = String::new();
        if row.is_stream {
            flags.push_str(&format!(
                " <span class=\"badge blue\">{}</span>",
                esc("stream")
            ));
        }
        if row.estimated {
            flags.push_str(&format!(
                " <span class=\"badge warn\">{}</span>",
                esc(state.t("估算", "est."))
            ));
        }
        let error = row
            .error
            .as_ref()
            .filter(|error| !error.trim().is_empty())
            .map(|error| format!("<div class=\"small bad wrap\">{}</div>", esc(error)))
            .unwrap_or_default();
        let latency = if row.latency_ms > 0 {
            format!("{} ms", fmt_num(row.latency_ms))
        } else {
            "—".to_string()
        };
        let ttft = if row.ttft_ms > 0 {
            format!("<div class=\"small muted\">TTFT {} ms</div>", fmt_num(row.ttft_ms))
        } else {
            String::new()
        };
        table.push_str(&format!(
            "<tr><td class=\"nowrap\">{}</td><td class=\"model-cell\">{}{}</td><td>{}{}</td><td class=\"num\">{} / {}</td><td class=\"num\">{}{}</td><td class=\"num\">{}</td></tr>",
            esc(&fmt_ts(row.ts)),
            esc(row.model.as_deref().unwrap_or("—")),
            error,
            format!("<span class=\"badge {status_class}\">{}</span>", esc(&status_text)),
            flags,
            fmt_compact(row.in_tokens),
            fmt_compact(row.out_tokens),
            latency,
            ttft,
            row.cost.map(|cost| fmt_money(cost, cur)).unwrap_or_else(|| "—".into()),
        ));
    }
    table.push_str("</tbody></table></div>");
    table
}

fn pricing_page(state: &UiState) -> String {
    let actions = format!(
        "{}{}",
        action_button(state, "refresh", "刷新", "Refresh", Some("refresh"), false, false),
        action_button(
            state,
            "save-prices",
            "保存价格",
            "Save prices",
            None,
            true,
            false
        )
    );
    let mut out = page_head(
        state.t("价格表", "Pricing"),
        state.t(
            "为模型设置每百万 Token 的价格，用于估算花费。留空表示不设置。",
            "Set per-million-token prices for cost estimates. Leave a field empty to unset it.",
        ),
        &actions,
    );
    let (Some(models), Some(prices)) = (&state.models, &state.prices) else {
        out.push_str(&no_data(state));
        return out;
    };

    let mut ids: BTreeSet<String> = BTreeSet::new();
    for row in &models.models {
        ids.insert(row.id.clone());
    }
    for id in prices.prices.keys() {
        ids.insert(id.clone());
    }
    if ids.is_empty() {
        out.push_str(&format!(
            "<div class=\"empty\"><strong>{}</strong><span>{}</span></div>",
            esc(state.t("暂无模型价格", "No model prices yet")),
            esc(state.t("先在模型页刷新模型，再回到这里设置价格。", "Refresh models first, then come back to set prices.")),
        ));
        return out;
    }

    let currency_value = prices.currency.trim();
    let currency_hint = if currency_value.is_empty() {
        if models.currency.trim().is_empty() {
            "USD"
        } else {
            models.currency.trim()
        }
    } else {
        currency_value
    };
    let disabled = if state.busy { " disabled" } else { "" };
    let mut card = String::from("<div class=\"card\"><div class=\"card-head\"><div><h2>");
    card.push_str(&esc(state.t("模型单价", "Model prices")));
    card.push_str("</h2><p>");
    card.push_str(&esc(state.t(
        "单位：每 100 万 Token；输入 / 缓存输入 / 输出。",
        "Units: per 1,000,000 tokens; input / cached input / output.",
    )));
    card.push_str("</p></div></div>");
    card.push_str(&format!(
        "<div class=\"form-grid\"><div class=\"field\"><label class=\"field-label\" for=\"f-price-currency\">{}</label><input type=\"text\" id=\"f-price-currency\" value=\"{}\" placeholder=\"{}\" autocomplete=\"off\" spellcheck=\"false\"{disabled}></div></div>",
        esc(state.t("货币单位", "Currency")),
        esc(currency_value),
        esc(currency_hint),
    ));
    card.push_str(&format!(
        "<p class=\"hint\">{}</p>",
        esc(state.t(
            "价格保存后，概览与用量页的费用会按新单价重新计算。",
            "After saving, costs in Overview and Usage are recalculated with the new prices.",
        )),
    ));
    card.push_str("<div class=\"table-wrap\"><table class=\"table\"><thead><tr>");
    card.push_str(&format!(
        "<th>{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th><th class=\"num\">{}</th></tr></thead><tbody>",
        esc(state.t("模型", "Model")),
        esc(state.t("输入", "Input")),
        esc(state.t("缓存输入", "Cached input")),
        esc(state.t("输出", "Output")),
    ));
    for (index, id) in ids.iter().enumerate() {
        let name = models
            .models
            .iter()
            .find(|row| &row.id == id)
            .map(|row| row.name.as_str())
            .unwrap_or(id.as_str());
        let entry: Option<&PriceEntry> = prices.prices.get(id);
        let raw = if name != id {
            format!("<div class=\"model-raw\">{}</div>", esc(id))
        } else {
            String::new()
        };
        card.push_str(&format!(
            "<tr><td><div class=\"model-name\">{}</div>{}</td>",
            esc(name),
            raw,
        ));
        for (kind, value) in [
            ("input", entry.map(|price| price.input)),
            ("cached", entry.map(|price| price.cached)),
            ("output", entry.map(|price| price.output)),
        ] {
            let value = value.map(fmt_price_input).unwrap_or_default();
            card.push_str(&format!(
                "<td class=\"price-cell\"><input type=\"text\" inputmode=\"decimal\" id=\"f-px-{index}-{kind}\" class=\"price-input\" data-model=\"{}\" data-kind=\"{kind}\" value=\"{}\" placeholder=\"0\" autocomplete=\"off\" aria-label=\"{} {}\"{disabled}></td>",
                esc(id),
                esc(&value),
                esc(name),
                esc(kind),
            ));
        }
        card.push_str("</tr>");
    }
    card.push_str("</tbody></table></div></div>");
    out.push_str(&card);
    out
}

fn settings_page(state: &UiState) -> String {
    let mut out = page_head(
        state.t("设置", "Settings"),
        state.t(
            "管理上游连接、凭据与本地服务配置。",
            "Manage the upstream connection, credentials and local service settings.",
        ),
        &action_button(state, "refresh", "刷新", "Refresh", Some("refresh"), false, false),
    );
    let Some(config) = &state.config else {
        out.push_str(&no_data(state));
        return out;
    };
    out.push_str("<div class=\"split-grid\"><div class=\"stack\">");
    out.push_str(&general_card(state, config));
    out.push_str(&inbound_card(state, config));
    out.push_str("</div><div class=\"stack\">");
    out.push_str(&credential_card(state, config));
    out.push_str(&system_card(state, config));
    out.push_str("</div></div>");
    out
}

fn lock_tag(state: &UiState, locked: bool) -> String {
    if locked {
        format!(
            "<span class=\"badge warn\">{}{}</span>",
            icon("lock"),
            esc(state.t("DSH 锁定", "Locked by DSH"))
        )
    } else {
        String::new()
    }
}

fn general_card(state: &UiState, config: &owui_core::ConfigResponse) -> String {
    let cfg = &config.config;
    let locked_base = state.locked("baseUrl");
    let locked_retention = state.locked("retentionDays");
    let locked_enabled = state.locked("enabled");
    let any_locked = locked_base || locked_retention || locked_enabled;
    let disabled = if state.busy { " disabled" } else { "" };
    let base_disabled = if state.busy || locked_base { " disabled" } else { "" };
    let retention_disabled = if state.busy || locked_retention { " disabled" } else { "" };
    let enabled_disabled = if state.busy || locked_enabled { " disabled" } else { "" };
    let checked = if cfg.enabled { " checked" } else { "" };

    let mut out = String::from("<div class=\"card\"><div class=\"card-head\"><div><h2>");
    out.push_str(&esc(state.t("基础设置", "General")));
    out.push_str("</h2><p>");
    out.push_str(&esc(state.t(
        "上游地址、历史保留与服务开关。",
        "Upstream URL, history retention and the service switch.",
    )));
    out.push_str("</p></div>");
    if any_locked {
        out.push_str(&lock_tag(state, true));
    }
    out.push_str("</div><div class=\"form-grid\">");
    out.push_str(&format!(
        "<div class=\"field full\"><label class=\"field-label\" for=\"f-base-url\">{} {}</label><input type=\"url\" id=\"f-base-url\" value=\"{}\" placeholder=\"https://open-webui.example.com\" autocomplete=\"off\" spellcheck=\"false\"{base_disabled}></div>",
        esc(state.t("Open WebUI Base URL", "Open WebUI Base URL")),
        lock_tag(state, locked_base),
        esc(&cfg.base_url),
    ));
    out.push_str(&format!(
        "<div class=\"field\"><label class=\"field-label\" for=\"f-retention\">{} {}</label><input type=\"number\" min=\"1\" id=\"f-retention\" value=\"{}\" autocomplete=\"off\"{retention_disabled}></div>",
        esc(state.t("历史保留天数", "Retention days")),
        lock_tag(state, locked_retention),
        cfg.retention_days,
    ));
    out.push_str(&format!(
        "<div class=\"field\"><div class=\"field-label\">{} {}</div><label class=\"switch\"><input type=\"checkbox\" id=\"service-enabled\"{checked}{enabled_disabled} data-change=\"toggle-service\"><span class=\"switch-track\"></span><span class=\"small\">{}</span></label></div>",
        esc(state.t("接受代理请求", "Accept proxy requests")),
        lock_tag(state, locked_enabled),
        esc(if cfg.enabled {
            state.t("已启用", "Enabled")
        } else {
            state.t("已暂停", "Paused")
        }),
    ));
    out.push_str("</div>");
    out.push_str(&format!(
        "<p class=\"hint\">{}</p>",
        esc(state.t(
            "修改上游地址后，已保存的凭据不会自动迁移；请重新验证或更换凭据。",
            "Changing the upstream URL does not migrate the saved credential; verify or replace it after saving.",
        )),
    ));
    if any_locked {
        out.push_str(&format!(
            "<p class=\"hint\">{}</p>",
            esc(state.t(
                "带锁定标记的字段由 DSH 插件设置行控制，请在 DSH 设置中修改。",
                "Locked fields are controlled by the DSH plugin settings row; change them in DSH settings.",
            )),
        ));
    }
    out.push_str(&format!(
        "<div class=\"form-actions\">{}</div></div>",
        action_button(
            state,
            "save-config",
            "保存设置",
            "Save settings",
            None,
            true,
            locked_base && locked_retention && locked_enabled,
        )
    ));
    let _ = disabled;
    out
}

fn credential_card(state: &UiState, config: &owui_core::ConfigResponse) -> String {
    let cfg = &config.config;
    let status = state.status.as_ref();
    let (cred_state, cred_present, cred_url, checked_at) = match status {
        Some(status) => (
            status.credential_state.as_str(),
            status.credential_present,
            status.credential_url.as_str(),
            status.credential_checked_at,
        ),
        None => ("unknown", false, "", None),
    };
    let (cred_label, cred_class) = credential_text(state, cred_state);
    let disabled = if state.busy { " disabled" } else { "" };

    let mut out = String::from("<div class=\"card\"><div class=\"card-head\"><div><h2>");
    out.push_str(&esc(state.t("上游凭据", "Upstream credential")));
    out.push_str("</h2><p>");
    out.push_str(&esc(state.t(
        "用于访问 Open WebUI 的 API Key、Token 或邮箱登录。",
        "An Open WebUI API key, token, or email sign-in used for upstream calls.",
    )));
    out.push_str("</p></div>");
    out.push_str(&format!(
        "<span class=\"badge {cred_class}\">{}</span></div>",
        esc(&cred_label)
    ));

    if !cred_url.trim().is_empty() && !cfg.base_url.trim().is_empty()
        && cred_url.trim_end_matches('/') != cfg.base_url.trim_end_matches('/')
    {
        out.push_str(&banner(
            state,
            "warn",
            "alert-triangle",
            state.t(
                "已保存的凭据绑定到另一个 Base URL，当前地址需要重新配置凭据。",
                "The saved credential is bound to a different base URL; configure it again for this URL.",
            ),
            false,
        ));
    }
    if cred_state == "missing" {
        out.push_str(&banner(
            state,
            "warn",
            "alert-triangle",
            state.t(
                "尚未保存上游凭据。",
                "No upstream credential is saved yet.",
            ),
            false,
        ));
    } else if cred_state == "stale" {
        out.push_str(&banner(
            state,
            "bad",
            "alert-triangle",
            state.t(
                "凭据已失效，请重新登录或更换凭据。",
                "The credential is stale; sign in again or replace it.",
            ),
            false,
        ));
    }

    out.push_str(&format!(
        "<div class=\"field\"><div class=\"field-label\">{}</div><div class=\"code-block\">{}</div></div>",
        esc(state.t("生效地址", "Bound URL")),
        esc(if cred_url.trim().is_empty() { "—" } else { cred_url }),
    ));
    if let Some(checked) = checked_at {
        out.push_str(&format!(
            "<p class=\"hint\">{} {}</p>",
            esc(state.t("上次检查", "Last checked")),
            esc(&fmt_ts(checked as f64)),
        ));
    }

    let login = status
        .map(|status| status.browser_login.clone())
        .unwrap_or_default();
    let login_running = login.state == "running";
    if login_running {
        out.push_str(&banner(
            state,
            "info",
            "info",
            state.t(
                "已打开本机浏览器窗口，请在该窗口完成 Open WebUI 登录；登录成功后窗口会自动关闭。",
                "A local browser window is open — complete the Open WebUI sign-in there. It closes automatically on success.",
            ),
            false,
        ));
    } else if login.state == "failed" && !login.message.trim().is_empty() {
        let text = format!(
            "{}: {}",
            state.t("浏览器登录未完成", "Browser sign-in did not finish"),
            login.message
        );
        out.push_str(&banner(state, "warn", "alert-triangle", &text, false));
    }
    out.push_str(&format!(
        "<div class=\"form-actions\">{}</div><p class=\"hint\">{}</p>",
        action_button(
            state,
            "browser-login",
            "用浏览器登录",
            "Sign in with browser",
            Some("globe"),
            true,
            login_running,
        ),
        esc(state.t(
            "会打开本机的 Edge / Chrome 等 Chromium 浏览器窗口；在窗口里完成 Open WebUI 登录（支持 SSO）后自动读回并保存凭据，无需手动复制 Token。",
            "Opens your local Chromium-based browser (Edge, Chrome, Brave, ...), waits for the Open WebUI sign-in (SSO works), then reads and saves the credential automatically — no token to copy.",
        )),
    ));

    let mode = match state.login_mode.as_str() {
        "token" => "token",
        "password" => "password",
        _ => "apiKey",
    };
    out.push_str("<div class=\"toolbar\" style=\"margin-top:12px\"><div class=\"segmented\">");
    for (value, zh, en) in [
        ("apiKey", "API Key", "API Key"),
        ("token", "Token", "Token"),
        ("password", "邮箱密码", "Email & password"),
    ] {
        let active = mode == value;
        out.push_str(&format!(
            "<button type=\"button\" class=\"{}\" data-action=\"login-mode\" data-value=\"{value}\">{}</button>",
            if active { "active" } else { "" },
            esc(state.t(zh, en)),
        ));
    }
    out.push_str("</div></div>");

    match mode {
        "apiKey" => {
            out.push_str("<div class=\"form-grid\"><div class=\"field full\">");
            out.push_str(&secret_field(
                state,
                "f-api-key",
                "Open WebUI API Key",
                "Open WebUI API Key",
                "sk-...",
                disabled,
            ));
            out.push_str("</div></div>");
            out.push_str(&format!(
                "<p class=\"hint\">{}</p>",
                esc(state.t(
                    "推荐方案：在 Open WebUI 中生成 API Key，长期有效且不保存密码。",
                    "Recommended: generate an API key in Open WebUI; it is long-lived and no password is stored.",
                )),
            ));
        }
        "token" => {
            out.push_str("<div class=\"form-grid\"><div class=\"field full\">");
            out.push_str(&secret_field(
                state,
                "f-token",
                "访问 Token",
                "Access token",
                "eyJ...",
                disabled,
            ));
            out.push_str("</div></div>");
            out.push_str(&format!(
                "<p class=\"hint\">{}</p>",
                esc(state.t(
                    "粘贴已有的 Open WebUI JWT；Token 过期后会显示为已失效。",
                    "Paste an existing Open WebUI JWT; once expired it is marked stale.",
                )),
            ));
        }
        _ => {
            out.push_str(&format!(
                "<div class=\"form-grid\"><div class=\"field full\"><label class=\"field-label\" for=\"f-email\">{}</label><input type=\"email\" id=\"f-email\" placeholder=\"name@example.com\" autocomplete=\"username\" spellcheck=\"false\"{disabled}></div>",
                esc(state.t("邮箱", "Email")),
            ));
            out.push_str("<div class=\"field full\">");
            out.push_str(&secret_field(
                state,
                "f-password",
                "密码",
                "Password",
                "••••••••",
                disabled,
            ));
            out.push_str("</div></div>");
            out.push_str(&format!(
                "<p class=\"hint\">{}</p>",
                esc(state.t(
                    "通过 /api/auths/signin 换取 JWT；密码不会写入磁盘。",
                    "Exchanges the password for a JWT via /api/auths/signin; the password is never stored.",
                )),
            ));
        }
    }

    out.push_str(&format!(
        "<div class=\"form-actions\">{}{}</div></div>",
        action_button(
            state,
            "save-credential",
            "保存凭据",
            "Save credential",
            None,
            true,
            false
        ),
        if cred_present {
            format!(
                "<button type=\"button\" class=\"btn danger\" data-action=\"clear-credential\"{disabled}>{}</button>",
                esc(state.t("移除凭据", "Remove credential")),
            )
        } else {
            String::new()
        },
    ));
    let _ = status;
    out
}

fn secret_field(
    state: &UiState,
    id: &str,
    zh: &'static str,
    en: &'static str,
    placeholder: &str,
    disabled: &str,
) -> String {
    let show = state.t("显示或隐藏", "Show or hide");
    format!(
        "<label class=\"field-label\" for=\"{id}\">{}</label><div class=\"inline-field\"><input type=\"password\" id=\"{id}\" placeholder=\"{}\" autocomplete=\"off\" spellcheck=\"false\"{disabled}><button type=\"button\" class=\"btn small icon-only\" data-action=\"toggle-secret\" data-target=\"{id}\" title=\"{}\" aria-label=\"{}\"{disabled}>{}</button></div>",
        esc(state.t(zh, en)),
        esc(placeholder),
        esc(show),
        esc(show),
        icon("eye"),
    )
}

fn inbound_card(state: &UiState, config: &owui_core::ConfigResponse) -> String {
    let cfg = &config.config;
    let locked = state.locked("apiKey");
    let disabled = if state.busy { " disabled" } else { "" };
    let input_disabled = if state.busy || locked { " disabled" } else { "" };
    let mut out = String::from("<div class=\"card\"><div class=\"card-head\"><div><h2>");
    out.push_str(&esc(state.t("入站访问密钥", "Inbound access key")));
    out.push_str("</h2><p>");
    out.push_str(&esc(state.t(
        "可选。设置后，访问 /v1 接口的客户端需要携带 Authorization: Bearer <key>。",
        "Optional. When set, clients calling /v1 must send Authorization: Bearer <key>.",
    )));
    out.push_str("</p></div>");
    out.push_str(&format!(
        "<span class=\"badge {}\">{}</span></div>",
        if cfg.api_key_set { "ok" } else { "" },
        esc(if cfg.api_key_set {
            state.t("已设置", "Set")
        } else {
            state.t("未设置", "Not set")
        })
    ));
    out.push_str(&format!(
        "<div class=\"field\"><div class=\"field-label\">{}</div><div class=\"inline-field\"><input type=\"password\" id=\"f-inbound-key\" placeholder=\"{}\" autocomplete=\"off\" spellcheck=\"false\"{input_disabled}><button type=\"button\" class=\"btn small icon-only\" data-action=\"toggle-secret\" data-target=\"f-inbound-key\" title=\"{}\" aria-label=\"{}\"{input_disabled}>{}</button></div></div>",
        esc(state.t("新的访问密钥", "New access key")),
        esc(if cfg.api_key_set {
            state.t("留空表示不修改", "Leave empty to keep the current key")
        } else {
            state.t("输入访问密钥（可选）", "Enter an access key (optional)")
        }),
        esc(state.t("显示或隐藏", "Show or hide")),
        esc(state.t("显示或隐藏", "Show or hide")),
        icon("eye"),
    ));
    out.push_str(&format!(
        "<p class=\"hint\">{}</p>",
        esc(state.t(
            "修改后会同步更新 DSH provider 的 Authorization 请求头；访问密钥不会写入使用记录。",
            "Changes update the Authorization header in the DSH provider; the key is not written to usage history.",
        )),
    ));
    if locked {
        out.push_str(&format!(
            "<p class=\"hint\">{}</p>",
            esc(state.t(
                "该密钥由 DSH 插件设置行管理，当前在控制台中只读。",
                "This key is managed by the DSH plugin settings row and is read-only here.",
            )),
        ));
    }
    let mut actions = String::new();
    actions.push_str(&action_button(
        state,
        "save-inbound-key",
        "保存访问密钥",
        "Save access key",
        None,
        true,
        locked,
    ));
    if cfg.api_key_set && !locked {
        actions.push_str(&format!(
            "<button type=\"button\" class=\"btn danger\" data-action=\"clear-inbound-key\"{disabled}>{}</button>",
            esc(state.t("移除密钥", "Remove key")),
        ));
    }
    out.push_str(&format!(
        "<div class=\"form-actions\">{actions}</div></div>"
    ));
    out
}

fn system_card(state: &UiState, config: &owui_core::ConfigResponse) -> String {
    let cfg = &config.config;
    let status = state.status.as_ref();
    let version = status
        .map(|status| status.version.as_str())
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    let settings_path = status
        .and_then(|status| status.settings_path.clone())
        .or_else(|| {
            state
                .models
                .as_ref()
                .and_then(|models| models.settings_path.clone())
        })
        .unwrap_or_else(|| "—".to_string());
    let db_path = status
        .map(|status| status.db_path.clone())
        .filter(|path| !path.trim().is_empty())
        .unwrap_or_else(|| "—".to_string());
    let mut out = String::from("<div class=\"card\"><div class=\"card-head\"><div><h2>");
    out.push_str(&esc(state.t("运行信息", "Runtime")));
    out.push_str("</h2><p>");
    out.push_str(&esc(state.t(
        "本地服务与持久化文件位置。",
        "Local service and persistence locations.",
    )));
    out.push_str("</p></div></div><dl class=\"kv\">");
    let rows = [
        (state.t("版本", "Version"), version.to_string()),
        (state.t("运行地址", "Listening"), format!("{}:{}", cfg.host, cfg.port)),
        (state.t("数据目录", "Data directory"), cfg.data_dir.clone()),
        (state.t("配置文件", "Settings file"), settings_path),
        (state.t("用量数据库", "Usage database"), db_path),
    ];
    for (label, value) in rows {
        out.push_str(&format!(
            "<dt>{}</dt><dd class=\"wrap mono\">{}</dd>",
            esc(label),
            esc(&value),
        ));
    }
    out.push_str("</dl></div>");
    out
}

fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 8);
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn fmt_num(value: i64) -> String {
    let negative = value < 0;
    let digits = value.unsigned_abs().to_string();
    let mut out = String::new();
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if negative {
        format!("-{out}")
    } else {
        out
    }
}

fn fmt_compact(value: i64) -> String {
    let abs = value.unsigned_abs();
    if abs >= 1_000_000_000 {
        format!("{:.2}B", value as f64 / 1_000_000_000.0)
    } else if abs >= 1_000_000 {
        format!("{:.2}M", value as f64 / 1_000_000.0)
    } else if abs >= 10_000 {
        format!("{:.1}K", value as f64 / 1_000.0)
    } else {
        fmt_num(value)
    }
}

fn fmt_dec(value: f64, precision: usize) -> String {
    if !value.is_finite() {
        return "0".to_string();
    }
    let mut out = format!("{value:.precision$}");
    if out.contains('.') {
        while out.ends_with('0') {
            out.pop();
        }
        if out.ends_with('.') {
            out.pop();
        }
    }
    out
}

fn fmt_price_input(value: f64) -> String {
    fmt_dec(value, 6)
}

fn fmt_money(value: f64, currency: &str) -> String {
    let number = fmt_dec(value, 4);
    if currency.trim().is_empty() {
        number
    } else {
        format!("{number} {}", currency.trim())
    }
}

fn fmt_uptime(seconds: i64) -> String {
    let seconds = seconds.max(0);
    let days = seconds / 86_400;
    let hours = (seconds % 86_400) / 3_600;
    let minutes = (seconds % 3_600) / 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {minutes}m")
    } else if minutes > 0 {
        format!("{minutes}m")
    } else {
        format!("{seconds}s")
    }
}

fn fmt_ts(ts: f64) -> String {
    if !ts.is_finite() || ts <= 0.0 {
        return "—".to_string();
    }
    let date = js_sys::Date::new(&JsValue::from_f64(ts * 1000.0));
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        date.get_full_year(),
        date.get_month() + 1,
        date.get_date(),
        date.get_hours(),
        date.get_minutes()
    )
}

fn icon(name: &str) -> &'static str {
    match name {
        "cable" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 19a1 1 0 0 1-1-1v-2a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2a1 1 0 0 1-1 1z"/><path d="M17 21v-2M19 14V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V10M21 21v-2M3 5V3"/><path d="M4 10a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2a2 2 0 0 1-2 2zM7 5V3"/></svg>"#,
        "gauge" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>"#,
        "box" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8M12 13v8"/></svg>"#,
        "chart" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 16v-4M12 16V8M17 16v-6"/></svg>"#,
        "tag" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.2"/></svg>"#,
        "sliders" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></svg>"#,
        "sun" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>"#,
        "moon" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>"#,
        "globe" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>"#,
        "refresh" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>"#,
        "check-circle" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>"#,
        "alert-triangle" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>"#,
        "info" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>"#,
        "copy" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>"#,
        "eye" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>"#,
        "lock" => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>"#,
        _ => r#"<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/></svg>"#,
    }
}
