//! Inbound gate for the public `/v1` API.
//!
//! The proxy binds to loopback by default, but that does not stop a random web
//! page from issuing a request to it. The gate therefore has three independent
//! parts, and the order matters:
//!
//! 1. Origin. A request carrying browser provenance must come from an origin
//!    this process itself answers on. The origin set is derived from the bind
//!    address only (never from the request's Host header, which a DNS-rebinding
//!    page controls). A request with no browser headers is a CLI/API client and
//!    is allowed through:
//!    - `Sec-Fetch-Site: cross-site` is refused outright.
//!    - `Origin: null` is refused, not treated as absent: sandboxed iframes and
//!      `file://` pages send it and it names no host that could be trusted.
//!    - otherwise an `Origin`, else a `Referer`, must match one of our origins.
//! 2. API key, when one is configured (empty = local convenience default).
//!    Origin is checked first: answering "wrong key" to a request that should
//!    never have arrived would tell a hostile page that a key exists.
//! 3. Write marker. A write that carries Origin or Referer (provenance a
//!    browser adds on its own) must also present `X-Requested-With: chat2api`,
//!    a header a cross-origin page cannot add without a preflight that this
//!    server never grants. `Sec-Fetch-*` alone is deliberately NOT provenance:
//!    embedded browser engines (the DSH host) send it without being a page.
//!
//! These functions are pure (headers + own origins + key) so the rules can be
//! tested without a socket; the router calls them before any upstream work.

use std::collections::BTreeSet;

use axum::http::HeaderMap;

pub const REQUESTED_WITH: &str = "chat2api";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub reason: String,
}

fn refuse(status: u16, reason: impl Into<String>) -> Refusal {
    Refusal {
        status,
        reason: reason.into(),
    }
}

fn header_text(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// scheme://host[:port], lower-cased, or "" when the value is not a usable
/// origin (including the literal `null` a sandboxed page sends).
pub fn origin_of(value: &str) -> String {
    let text = value.trim();
    if text.is_empty() || text.eq_ignore_ascii_case("null") {
        return String::new();
    }
    let Ok(url) = reqwest::Url::parse(text) else {
        return String::new();
    };
    if url.scheme().is_empty() || url.host().is_none() {
        return String::new();
    }
    url.origin().ascii_serialization().to_ascii_lowercase()
}

pub fn is_loopback(host: &str) -> bool {
    let mut text = host.trim().to_ascii_lowercase();
    if text.starts_with('[') && text.ends_with(']') {
        text = text[1..text.len() - 1].to_string();
    }
    if matches!(text.as_str(), "localhost" | "::1" | "0:0:0:0:0:0:0:1") {
        return true;
    }
    if text.starts_with("127.") {
        let parts: Vec<&str> = text.split('.').collect();
        return parts.len() == 4
            && parts
                .iter()
                .all(|part| !part.is_empty() && part.parse::<u16>().map(|n| n <= 255).unwrap_or(false));
    }
    false
}

/// The origins this process may legitimately be called from, derived from the
/// address it actually bound to. A wildcard bind is compared against the
/// loopback names a browser would really type (nobody types 0.0.0.0).
pub fn own_origins(bind_host: &str, bind_port: u16) -> BTreeSet<String> {
    let text = bind_host.trim().to_ascii_lowercase();
    let text = text.trim_start_matches('[').trim_end_matches(']');
    let names: Vec<&str> = if text.is_empty() || text == "0.0.0.0" || text == "::" {
        vec!["127.0.0.1", "localhost", "::1"]
    } else if is_loopback(text) {
        vec![text, "localhost", "127.0.0.1", "::1"]
    } else {
        vec![text]
    };
    let mut out = BTreeSet::new();
    for name in names {
        let host_part = if name.contains(':') {
            format!("[{name}]")
        } else {
            name.to_string()
        };
        for scheme in ["http", "https"] {
            if bind_port == 80 || bind_port == 443 {
                out.insert(format!("{scheme}://{host_part}"));
            } else {
                out.insert(format!("{scheme}://{host_part}:{bind_port}"));
            }
        }
    }
    out
}

fn check_origin(headers: &HeaderMap, own_hosts: &BTreeSet<String>) -> Result<(), Refusal> {
    let site = header_text(headers, "sec-fetch-site").to_ascii_lowercase();
    if site == "cross-site" {
        return Err(refuse(403, "cross-site request (Sec-Fetch-Site)"));
    }

    let raw_origin = header_text(headers, "origin");
    let origin = origin_of(&raw_origin);
    if !raw_origin.is_empty() && origin.is_empty() {
        let preview: String = raw_origin.chars().take(40).collect();
        return Err(refuse(403, format!("unusable Origin: {preview}")));
    }
    if !origin.is_empty() {
        if own_hosts.contains(&origin) {
            return Ok(());
        }
        return Err(refuse(403, format!("cross-origin request from {origin}")));
    }

    let referer = origin_of(&header_text(headers, "referer"));
    if !referer.is_empty() {
        if own_hosts.contains(&referer) {
            return Ok(());
        }
        return Err(refuse(403, format!("cross-origin request referred by {referer}")));
    }
    Ok(())
}

fn check_auth(headers: &HeaderMap, api_key: &str) -> Result<(), Refusal> {
    let want = api_key.trim();
    if want.is_empty() {
        return Ok(());
    }
    let raw = header_text(headers, "authorization");
    let mut presented = raw.as_str();
    if presented.len() >= 7 && presented[..7].eq_ignore_ascii_case("bearer ") {
        presented = presented[7..].trim();
    }
    let api_key_header = if presented.is_empty() {
        header_text(headers, "x-api-key")
    } else {
        String::new()
    };
    let presented = if presented.is_empty() {
        api_key_header.as_str()
    } else {
        presented
    };
    if presented.is_empty() {
        return Err(refuse(401, "missing Authorization header"));
    }
    if !constant_time_eq(presented.as_bytes(), want.as_bytes()) {
        return Err(refuse(401, "wrong API key"));
    }
    Ok(())
}

fn from_a_browser(headers: &HeaderMap) -> bool {
    !header_text(headers, "origin").is_empty() || !header_text(headers, "referer").is_empty()
}

fn is_safe_method(method: &str) -> bool {
    matches!(method.to_ascii_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS")
}

pub fn check_request(
    method: &str,
    headers: &HeaderMap,
    own_hosts: &BTreeSet<String>,
    api_key: &str,
) -> Result<(), Refusal> {
    check_origin(headers, own_hosts)?;
    check_auth(headers, api_key)?;
    if !is_safe_method(method) && from_a_browser(headers) && header_text(headers, "x-requested-with") != REQUESTED_WITH {
        return Err(refuse(
            403,
            format!("writes require X-Requested-With: {REQUESTED_WITH}"),
        ));
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut out = HeaderMap::new();
        for (name, value) in pairs {
            out.insert(
                HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        out
    }

    fn own() -> BTreeSet<String> {
        own_origins("127.0.0.1", 8000)
    }

    fn allowed(pairs: &[(&str, &str)]) -> bool {
        check_request("GET", &headers(pairs), &own(), "").is_ok()
    }

    #[test]
    fn same_origin_is_allowed_and_another_site_is_refused() {
        assert!(allowed(&[("origin", "http://127.0.0.1:8000")]));
        let blocked = check_request("GET", &headers(&[("origin", "http://evil.example")]), &own(), "");
        let err = blocked.unwrap_err();
        assert_eq!(err.status, 403);
        assert!(err.reason.contains("evil.example"));
    }

    #[test]
    fn same_host_different_port_is_another_origin() {
        assert!(!allowed(&[("origin", "http://127.0.0.1:9000")]));
    }

    #[test]
    fn origin_null_is_refused_not_ignored() {
        let err = check_request("GET", &headers(&[("origin", "null")]), &own(), "").unwrap_err();
        assert_eq!(err.status, 403);
        assert!(err.reason.contains("unusable Origin"));
    }

    #[test]
    fn cross_site_marker_is_refused_even_without_an_origin() {
        let err = check_request("GET", &headers(&[("sec-fetch-site", "cross-site")]), &own(), "").unwrap_err();
        assert_eq!(err.status, 403);
        assert!(err.reason.contains("cross-site"));
    }

    #[test]
    fn same_origin_marker_is_allowed() {
        assert!(allowed(&[
            ("sec-fetch-site", "same-origin"),
            ("origin", "http://127.0.0.1:8000"),
        ]));
    }

    #[test]
    fn referer_must_be_one_of_our_origins() {
        assert!(!allowed(&[("referer", "http://evil.example/x")]));
        assert!(allowed(&[("referer", "http://127.0.0.1:8000/dashboard")]));
    }

    #[test]
    fn a_request_with_no_browser_headers_is_allowed() {
        assert!(allowed(&[]));
    }

    #[test]
    fn auth_is_checked_when_a_key_is_configured() {
        let own = own();
        let no_key = || headers(&[]);
        assert!(check_request("GET", &no_key(), &own, "").is_ok());
        assert_eq!(check_request("GET", &no_key(), &own, "secret").unwrap_err().status, 401);
        assert!(check_request("GET", &headers(&[("authorization", "Bearer secret")]), &own, "secret").is_ok());
        assert!(check_request("GET", &headers(&[("authorization", "secret")]), &own, "secret").is_ok());
        assert!(check_request("GET", &headers(&[("x-api-key", "secret")]), &own, "secret").is_ok());
        assert!(check_request("GET", &headers(&[("authorization", "Bearer wrong")]), &own, "secret").is_err());
    }

    #[test]
    fn write_marker_is_required_for_browser_provenance() {
        let own = own();
        let post = |pairs: &[(&str, &str)]| check_request("POST", &headers(pairs), &own, "");

        assert!(post(&[]).is_ok());
        assert!(post(&[("origin", "http://127.0.0.1:8000")]).unwrap_err().reason.contains("X-Requested-With"));
        assert!(post(&[
            ("origin", "http://127.0.0.1:8000"),
            ("x-requested-with", "chat2api"),
        ])
        .is_ok());
        assert!(post(&[("referer", "http://127.0.0.1:8000/dashboard")]).is_err());
        assert!(post(&[("sec-fetch-site", "same-origin"), ("sec-fetch-mode", "cors")]).is_ok());
    }

    #[test]
    fn origin_is_checked_before_the_key() {
        let err = check_request(
            "POST",
            &headers(&[("origin", "http://evil.example")]),
            &own(),
            "secret",
        )
        .unwrap_err();
        assert_eq!(err.status, 403);
    }

    #[test]
    fn wildcard_and_loopback_binds_cover_the_usual_names() {
        let own = own_origins("0.0.0.0", 8000);
        assert!(own.contains("http://127.0.0.1:8000"));
        assert!(own.contains("http://localhost:8000"));
        assert!(own.contains("http://[::1]:8000"));

        let own = own_origins("127.0.0.2", 8000);
        assert!(own.contains("http://127.0.0.2:8000"));
        let own = own_origins("127.0.0.1", 8000);
        assert!(!own.contains("http://rebind.example:8000"));
        assert!(!own.contains("http://evil.example:8000"));
        assert!(!own.contains("http://127.0.0.2:8000"));
    }

    #[test]
    fn loopback_is_the_whole_127_block() {
        assert!(is_loopback("127.0.0.2"));
        assert!(is_loopback("127.1.2.3"));
        assert!(is_loopback("localhost"));
        assert!(is_loopback("::1"));
        assert!(!is_loopback("192.168.0.10"));
        assert!(!is_loopback("0.0.0.0"));
        assert!(!is_loopback("example.com"));
    }

    #[test]
    fn default_ports_are_omitted_from_own_origins() {
        let own = own_origins("127.0.0.1", 80);
        assert!(own.contains("http://127.0.0.1"));
        assert!(own.contains("https://127.0.0.1"));
        assert!(!own.contains("http://127.0.0.1:80"));
    }
}
