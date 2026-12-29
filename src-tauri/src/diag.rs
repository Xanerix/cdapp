#[cfg(desktop)]
pub(crate) mod env;
#[cfg(test)]
mod tests;

use std::sync::OnceLock;

use regex::Regex;

use crate::error::AppError;

const MAX_LOG_CHARS: usize = 800;

struct RedactRules {
    url: Regex,
    kv_secret: Regex,
    bearer: Regex,
    win_home: Regex,
    unix_home: Regex,
    phone_kv: Regex,
}

static RULES: OnceLock<RedactRules> = OnceLock::new();

fn rules() -> &'static RedactRules {
    RULES.get_or_init(|| RedactRules {
        url: Regex::new(r#"(?i)(?:https?|wss?)://[^\s"'<>)\]]+"#).expect("valid url regex"),
        kv_secret: Regex::new(
            r#"(?i)\b(authorization|token|access_token|refresh_token|signature|oopz-signature|oopz-sign|oopz-device-id|device_id|deviceid|suppliersign|signedurl|password|passwd|secret|ticket|randstr)\b(\s*[:=]\s*["']?)([^\s"',;}\]]+)"#,
        )
        .expect("valid kv regex"),
        bearer: Regex::new(r"(?i)\b(bearer|bot)\s+[A-Za-z0-9._~+/=-]{6,}")
            .expect("valid bearer regex"),
        win_home: Regex::new(r#"(?i)[a-z]:\\users\\[^\\\s"')]+"#).expect("valid win_home regex"),
        unix_home: Regex::new(r#"/(?:Users|home)/[^/\s"')]+"#).expect("valid unix_home regex"),
        phone_kv: Regex::new(r#"(?i)\b(phone|mobile)\b(\s*[:=]\s*["']?)\+?[0-9-]{6,20}"#)
            .expect("valid phone regex"),
    })
}

pub(crate) fn resolved_log_level() -> log::LevelFilter {
    let default = if cfg!(debug_assertions) {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    };
    std::env::var("CDAPP_LOG")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

pub(crate) fn redact_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        parsed.set_query(None);
        parsed.set_fragment(None);
        if !parsed.username().is_empty() {
            let _ = parsed.set_username("");
        }
        if parsed.password().is_some() {
            let _ = parsed.set_password(None);
        }
        return parsed.into();
    }
    trimmed
        .split(['?', '#'])
        .next()
        .unwrap_or(trimmed)
        .to_owned()
}

pub(crate) fn sanitize_text(raw: &str) -> String {
    let single_line: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let r = rules();
    let step1 = r
        .url
        .replace_all(&single_line, |caps: &regex::Captures<'_>| {
            redact_url(&caps[0])
        });
    let step2 = r.bearer.replace_all(&step1, "$1 [REDACTED]");
    let step3 = r.kv_secret.replace_all(&step2, "$1$2[REDACTED]");
    let step4 = r.win_home.replace_all(&step3, r"[USER_HOME]");
    let step5 = r.unix_home.replace_all(&step4, "[USER_HOME]");
    let step6 = r.phone_kv.replace_all(&step5, "$1$2[REDACTED]");
    truncate_chars(step6.trim(), MAX_LOG_CHARS)
}

pub(crate) fn sanitize_client_message(raw: &str) -> String {
    sanitize_text(raw)
}

fn truncate_chars(s: &str, limit: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= limit {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

pub(crate) fn reqwest_error_tag(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else if err.is_connect() {
        "connect"
    } else if err.is_redirect() {
        "redirect"
    } else if err.is_decode() {
        "decode"
    } else if err.is_body() {
        "body"
    } else if err.is_request() {
        "request"
    } else if err.is_status() {
        "status"
    } else {
        "network"
    }
}

pub(crate) fn log_http_transport_err(
    service: &str,
    method: &str,
    url: &str,
    elapsed_ms: u128,
    err: &reqwest::Error,
) {
    log::warn!(
        "HTTP 请求失败 service={service} method={method} url={} kind={} elapsed={}ms err={}",
        redact_url(url),
        reqwest_error_tag(err),
        elapsed_ms,
        sanitize_text(&err.to_string())
    );
}

pub(crate) fn log_http_anomaly(
    level: log::Level,
    service: &str,
    method: &str,
    url: &str,
    status: u16,
    elapsed_ms: u128,
    detail: &str,
) {
    log::log!(
        level,
        "HTTP 响应异常 service={service} method={method} url={} status={status} elapsed={}ms {}",
        redact_url(url),
        elapsed_ms,
        sanitize_text(detail)
    );
}

pub(crate) fn log_kook_err(
    service: &str,
    method: &str,
    url: &str,
    status: u16,
    elapsed_ms: u128,
    err: &AppError,
) {
    let benign = matches!(err, AppError::Api { code: 40012, .. })
        || matches!(
            err,
            AppError::Api {
                code: 40000,
                message
            } if message.contains("已经点过") || message.contains("reaction不存在")
        );
    let level = if benign {
        log::Level::Debug
    } else {
        log::Level::Warn
    };
    let detail = format_app_error(err);
    log_http_anomaly(level, service, method, url, status, elapsed_ms, &detail);
}

pub(crate) fn log_oopz_err(
    service: &str,
    method: &str,
    url: &str,
    status: u16,
    elapsed_ms: u128,
    raw_code: Option<&str>,
    err: &AppError,
) {
    let base = format_app_error(err);
    let detail = match raw_code.filter(|s| !s.is_empty()) {
        Some(rc) => format!("raw_code={rc} {base}"),
        None => base,
    };
    log_http_anomaly(
        log::Level::Warn,
        service,
        method,
        url,
        status,
        elapsed_ms,
        &detail,
    );
}

pub(crate) async fn execute_logged(
    service: &str,
    req: reqwest::RequestBuilder,
) -> crate::error::AppResult<(reqwest::Response, String, String, std::time::Instant)> {
    let (client, built) = req.build_split();
    let built = built?;
    let method = built.method().as_str().to_owned();
    let url = redact_url(built.url().as_str());
    let started = std::time::Instant::now();
    let resp = client.execute(built).await.map_err(|e| {
        log_http_transport_err(service, &method, &url, started.elapsed().as_millis(), &e);
        AppError::Http(e)
    })?;
    Ok((resp, method, url, started))
}

pub(crate) fn check_status_logged(
    service: &str,
    method: &str,
    url: &str,
    started: std::time::Instant,
    resp: reqwest::Response,
) -> crate::error::AppResult<reqwest::Response> {
    let status = resp.status().as_u16();
    resp.error_for_status().map_err(|e| {
        log_http_anomaly(
            log::Level::Warn,
            service,
            method,
            url,
            status,
            started.elapsed().as_millis(),
            &e.to_string(),
        );
        AppError::Http(e)
    })
}

pub(crate) fn format_app_error(err: &AppError) -> String {
    match err {
        AppError::Api { code, message } => format!("code={code} msg={message}"),
        AppError::Unauthorized(m) => format!("kind=unauthorized msg={m}"),
        AppError::RateLimited => "kind=rate_limited".to_owned(),
        AppError::Format(m) => format!("kind=format msg={m}"),
        AppError::Json(e) => format!("kind=json msg={e}"),
        AppError::Http(e) => format!("kind={} msg={e}", reqwest_error_tag(e)),
        other => format!("kind={:?} msg={other}", other.kind()),
    }
}
