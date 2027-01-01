pub(crate) mod env;
mod operation;
pub(crate) use operation::Operation;
#[cfg(test)]
mod tests;

use std::sync::OnceLock;

use regex::Regex;

use crate::error::AppError;

const MAX_LOG_CHARS: usize = 800;

fn source_file(file: &str) -> String {
    let path = file.replace('\\', "/");
    if let Some((prefix, relative)) = path.rsplit_once("/src/") {
        if prefix.contains("/registry/src/")
            && let Some((_, package)) = prefix.rsplit_once('/')
        {
            return format!("{package}/src/{relative}");
        }
        return format!("src/{relative}");
    }
    if path.starts_with("src/") {
        return path;
    }
    path.rsplit('/').next().unwrap_or_default().to_owned()
}

pub(crate) fn install_panic_log() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(site) = info.location() {
            log::error!(
                "Rust panic，位置={}:{}:{}",
                source_file(site.file()),
                site.line(),
                site.column()
            );
        } else {
            log::error!("Rust panic，缺少源码位置");
        }
        previous(info);
    }));
}

struct RedactRules {
    url: Regex,
    route_id: Regex,
    cookie_header: Regex,
    kv_secret: Regex,
    bearer: Regex,
    win_home: Regex,
    unix_home: Regex,
    wasapi: Regex,
}

static RULES: OnceLock<RedactRules> = OnceLock::new();

fn rules() -> &'static RedactRules {
    RULES.get_or_init(|| RedactRules {
        url: Regex::new(r#"(?i)(?:https?|wss?)://[^\s"'<>]+"#).expect("valid url regex"),
        route_id: Regex::new(
            r"(?i)(/api/v2/(?:user-chats/message|channel-roles(?:/sync)?|channels(?:/token)?|messages(?:/0)?|invites|guilds/users-v2|games(?:/activity)?|guild-mutes|users))/[^/?#]+$",
        ).expect("valid route regex"),
        cookie_header: Regex::new(r"(?i)\b(set-cookie|cookie)[ \t]*:[^\r\n\u{2028}\u{2029}]*")
            .expect("valid cookie header regex"),
        kv_secret: Regex::new(
            r#"(?i)\b(authorization|(?:access|refresh|rtc|auth)?[_-]?token|signature|oopz-signature|oopz-sign|oopz-device-id|device[_-]?id|session[_-]?id|suppliersign|signedurl|password|passwd|secret|ticket|randstr|phone|mobile|cookie|set-cookie)\b(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|(?:bearer |bot |basic )?(?:\[REDACTED\]|[^\s"',;}\]]+))"#,
        )
        .expect("valid kv regex"),
        bearer: Regex::new(r"(?i)\b(bearer|bot|basic)\s+[A-Za-z0-9._~+/=-]{6,}")
            .expect("valid bearer regex"),
        win_home: Regex::new(r#"(?i)[a-z]:[\\/]+users[\\/]+[^\\/"')]+"#).expect("valid win_home regex"),
        unix_home: Regex::new(r#"/(?:Users|home)/[^/"')]+"#).expect("valid unix_home regex"),
        wasapi: Regex::new(r"(?i)(?:wasapi:)?\{[0-9.]+\}\.\{[a-f0-9-]+\}")
            .expect("valid wasapi regex"),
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
        return rules()
            .route_id
            .replace(parsed.as_str(), "$1/:id")
            .into_owned();
    }
    let path = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    if let Some((scheme, rest)) = path.split_once("://")
        && let Some((_, host)) = rest.rsplit_once('@')
    {
        return format!("{scheme}://{host}");
    }
    rules().route_id.replace(path, "$1/:id").into_owned()
}

pub(crate) fn sanitize_text(raw: &str) -> String {
    let r = rules();
    let single_line: String = r
        .cookie_header
        .replace_all(raw, "$1=[REDACTED]")
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let step1 = r
        .url
        .replace_all(&single_line, |caps: &regex::Captures<'_>| {
            redact_url(&caps[0])
        });
    let step2 = r.bearer.replace_all(&step1, "$1 [REDACTED]");
    let step3 = r.kv_secret.replace_all(&step2, "$1$2[REDACTED]");
    let step4 = r.win_home.replace_all(&step3, r"[USER_HOME]");
    let step5 = r.unix_home.replace_all(&step4, "[USER_HOME]");
    let step6 = r.wasapi.replace_all(&step5, "[DEVICE]");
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

pub(crate) fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut out = err.to_string();
    let mut current = err.source();
    while let Some(cause) = current {
        let part = cause.to_string();
        if !part.is_empty() && !out.ends_with(&part) {
            out.push_str(" -> ");
            out.push_str(&part);
        }
        current = cause.source();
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
        sanitize_text(&format_error_chain(err))
    );
}

pub(crate) fn log_slow_response(
    service: &str,
    method: &str,
    url: &str,
    status: u16,
    headers_ms: u128,
    total_ms: u128,
) {
    if total_ms >= 3_000 {
        log::warn!(
            "HTTP 慢响应 service={service} {method} {} status={status}，等待响应头 {headers_ms}ms，读取并解析 {}ms，共 {total_ms}ms",
            redact_url(url),
            total_ms.saturating_sub(headers_ms)
        );
    }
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
    let built = built.inspect_err(|e| {
        log::warn!(
            "HTTP 构造请求失败 service={service} kind={} err={}",
            reqwest_error_tag(e),
            format_error_chain(e)
        );
    })?;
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
        AppError::Http(e) if e.is_status() => "kind=status".to_owned(),
        AppError::Http(e) => format!(
            "kind={} msg={}",
            reqwest_error_tag(e),
            format_error_chain(e)
        ),
        other => format!("kind={:?} msg={other}", other.kind()),
    }
}
