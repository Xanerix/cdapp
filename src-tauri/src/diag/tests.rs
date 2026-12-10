use std::sync::{Mutex, OnceLock};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;
use crate::error::AppError;

struct CaptureLogger {
    records: Mutex<Vec<(log::Level, String, String)>>,
}

static LOGGER: OnceLock<CaptureLogger> = OnceLock::new();

impl log::Log for CaptureLogger {
    fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
        true
    }

    fn log(&self, record: &log::Record<'_>) {
        if let Ok(mut guard) = self.records.lock() {
            guard.push((
                record.level(),
                record.target().to_owned(),
                record.args().to_string(),
            ));
        }
    }

    fn flush(&self) {}
}

fn ensure_logger() -> &'static CaptureLogger {
    let logger = LOGGER.get_or_init(|| CaptureLogger {
        records: Mutex::new(Vec::new()),
    });
    let _ = log::set_logger(logger);
    log::set_max_level(log::LevelFilter::Debug);
    logger
}

fn snapshot_logs(logger: &CaptureLogger) -> Vec<(log::Level, String, String)> {
    logger.records.lock().unwrap().clone()
}

#[test]
fn redact_url_strips_queries_fragments_and_userinfo() {
    assert_eq!(
        redact_url("https://www.kookapp.cn/api/v3/user/qr-code-info?content=secret-code#frag"),
        "https://www.kookapp.cn/api/v3/user/qr-code-info"
    );
    assert_eq!(
        redact_url("wss://ws.oopz.cn/?v=91507&d=dev-1&s=sig-secret&p=windows"),
        "wss://ws.oopz.cn/"
    );
    assert_eq!(
        redact_url("https://user:pass@cdn.oopz.cn/path/file.png?q-signature=abc"),
        "https://cdn.oopz.cn/path/file.png"
    );
    assert_eq!(
        redact_url("/client/v1/person/v1/personDetail?uid=123&phone=13800138000"),
        "/client/v1/person/v1/personDetail"
    );
}

#[test]
fn sanitize_text_redacts_secrets_paths_phones_and_newlines() {
    let raw = concat!(
        "error for url (https://cos.ap-shanghai.myqcloud.com/a.png?q-signature=my-cos-sig)\n",
        "Authorization: Bot secret-kook-token-12345 ",
        "signature=\"oopz-sig-xyz\" ",
        "phone=13812345678 ",
        r"path=C:\Users\alice\AppData\Local\cdapp ",
        "mac=/Users/bob/Library/Logs"
    );
    let cleaned = sanitize_text(raw);
    assert!(!cleaned.contains('\n'));
    assert!(!cleaned.contains("my-cos-sig"), "{cleaned}");
    assert!(!cleaned.contains("secret-kook-token"), "{cleaned}");
    assert!(!cleaned.contains("oopz-sig-xyz"), "{cleaned}");
    assert!(!cleaned.contains("13812345678"), "{cleaned}");
    assert!(!cleaned.contains("alice"), "{cleaned}");
    assert!(!cleaned.contains("bob"), "{cleaned}");
    assert!(
        cleaned.contains("https://cos.ap-shanghai.myqcloud.com/a.png"),
        "{cleaned}"
    );
    assert!(cleaned.contains("[REDACTED]"), "{cleaned}");
    assert!(cleaned.contains("[USER_HOME]"), "{cleaned}");
}

#[test]
fn sanitize_client_message_truncates_oversized_payloads() {
    let huge = "x".repeat(1200);
    let out = sanitize_client_message(&huge);
    assert_eq!(out.chars().count(), 803);
    assert!(out.ends_with("..."));
}

#[test]
fn format_app_error_preserves_code_and_kind() {
    assert_eq!(
        format_app_error(&AppError::Api {
            code: 40000,
            message: "数量超过限制".into()
        }),
        "code=40000 msg=数量超过限制"
    );
    assert_eq!(
        format_app_error(&AppError::RateLimited),
        "kind=rate_limited"
    );
    assert_eq!(
        format_app_error(&AppError::Unauthorized("失效".into())),
        "kind=unauthorized msg=失效"
    );
}

async fn spawn_mock_http_server(
    replies: &'static [(&'static str, &'static str)],
) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        for &(status, body) in replies {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });
    (addr, handle)
}

#[tokio::test]
async fn abnormal_kook_oopz_http_and_client_log_emit_redacted_records() {
    let logger = ensure_logger();
    let (addr, server) = spawn_mock_http_server(&[
        (
            "400 Bad Request",
            r#"{"code":40000,"message":"数量超过限制","data":{}}"#,
        ),
        (
            "200 OK",
            r#"{"code":40012,"message":"消息不存在","data":{}}"#,
        ),
        (
            "200 OK",
            r#"{"status":false,"code":"ERR.003.00012","message":"密码不对"}"#,
        ),
    ])
    .await;

    let kook_api = crate::kook::api::Api::with_base_url_for_test(
        format!("http://{addr}"),
        Some("Bot super-secret-kook-token".into()),
    )
    .unwrap();
    let _ = kook_api
        .get("/api/v3/invite/list", &[("content", "secret-query-param")])
        .await;
    let _ = kook_api.locate_message("msg-gone").await;

    let oopz_api = crate::oopz::api::OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-secret-999".into(),
        Some(("uid-1".into(), "oopz-sig-secret".into())),
    )
    .unwrap();
    let _ = oopz_api.person_detail("uid-target").await;

    crate::commands::client_log("error".into(), "前端崩溃 token=leak123\n第二行".into())
        .await
        .unwrap();

    server.await.unwrap();

    let logs = snapshot_logs(logger);
    assert!(
        logs.iter().any(|(lvl, _, msg)| {
            *lvl == log::Level::Warn
                && msg.contains("service=kook")
                && msg.contains("/api/v3/invite/list")
                && msg.contains("status=400")
                && msg.contains("code=40000 msg=数量超过限制")
                && !msg.contains("secret-query-param")
                && !msg.contains("super-secret-kook-token")
        }),
        "{logs:?}"
    );
    assert!(
        logs.iter().any(|(lvl, _, msg)| {
            *lvl == log::Level::Debug
                && msg.contains("service=kook")
                && msg.contains("/api/v3/message/view")
                && msg.contains("code=40012")
        }),
        "{logs:?}"
    );
    assert!(
        !logs.iter().any(|(lvl, _, msg)| {
            *lvl == log::Level::Warn
                && msg.contains("/api/v3/message/view")
                && msg.contains("code=40012")
        }),
        "{logs:?}"
    );
    assert!(
        logs.iter().any(|(lvl, _, msg)| {
            *lvl == log::Level::Warn
                && msg.contains("service=oopz")
                && msg.contains("/client/v1/person/v1/personDetail")
                && msg.contains("raw_code=ERR.003.00012")
                && msg.contains("code=40310")
                && !msg.contains("uid-target")
                && !msg.contains("oopz-sig-secret")
                && !msg.contains("dev-secret-999")
        }),
        "{logs:?}"
    );
    assert!(
        logs.iter().any(|(lvl, target, msg)| {
            *lvl == log::Level::Error
                && target == "app"
                && msg.contains("前端崩溃 token=[REDACTED] 第二行")
                && !msg.contains("leak123")
        }),
        "{logs:?}"
    );
}

#[cfg(windows)]
#[test]
fn windows_os_summary_normalizes_win11_and_reads_live_registry() {
    assert_eq!(
        env::format_windows_os(
            Some("Windows 10 Pro"),
            Some("24H2"),
            Some("26100"),
            Some(3476),
        ),
        "Windows 11 Pro 24H2 build 26100.3476"
    );
    assert_eq!(
        env::format_windows_os(Some("Windows 10 IoT"), Some("22H2"), Some("19045"), None),
        "Windows 10 IoT 22H2 build 19045"
    );
    let live = env::detect_os_summary();
    assert!(live.contains("Windows"), "{live}");
    assert!(live.contains("build"), "{live}");
}
