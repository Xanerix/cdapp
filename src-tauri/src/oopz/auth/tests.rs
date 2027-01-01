use super::*;
use std::fs;
use std::sync::OnceLock;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FILE: &str = "oopz.json";
pub(super) static PATH: OnceLock<PathBuf> = OnceLock::new();

fn make_jwt(claims: &Value) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
    format!("{header}.{payload}.sig")
}

#[test]
fn save_load_overwrite_corrupt_delete_and_debug_redact() {
    let dir = std::env::temp_dir().join(format!("cdapp-oopz-cred-{}", std::process::id()));
    let _ = PATH.set(dir.join(FILE));
    assert_eq!(load().unwrap(), None);

    let c1 = OopzCredential {
        uid: "u1".into(),
        signature: "secret-sig-1".into(),
        device_id: "dev1".into(),
        signature_near_expired: "1800000000".into(),
        api_host: DEFAULT_HOST.into(),
    };
    save(&c1).unwrap();
    let dbg = format!("{c1:?}");
    assert!(!dbg.contains("secret-sig-1"));
    assert!(dbg.contains("[REDACTED]"));

    let c2 = OopzCredential {
        uid: "u1".into(),
        signature: "secret-sig-2".into(),
        device_id: "dev1".into(),
        signature_near_expired: "1900000000".into(),
        api_host: "gateway-n.oopz.cn".into(),
    };
    save(&c2).unwrap();
    assert_eq!(load().unwrap(), Some(c2));

    let saved: Value = serde_json::from_slice(&fs::read(dir.join(FILE)).unwrap()).unwrap();
    assert_eq!(saved["v"], 1);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(dir.join(FILE)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    fs::write(
        dir.join(FILE),
        br#"{"uid":"u1","signature":"s","device_id":"d","api_host":"evil.example"}"#,
    )
    .unwrap();
    let loaded = load().unwrap().unwrap();
    assert_eq!(loaded.api_host, DEFAULT_HOST);

    fs::write(dir.join(FILE), b"{}").unwrap();
    assert_eq!(load().unwrap(), None);
    fs::write(dir.join(FILE), b"broken").unwrap();
    assert_eq!(load().unwrap(), None);

    clear().unwrap();
    clear().unwrap();
    assert_eq!(load().unwrap(), None);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn should_refresh_parses_near_expired_and_jwt_exp() {
    let now = 1_700_000_000;
    let fresh_jwt = make_jwt(&serde_json::json!({ "exp": now + 10 * 86_400 }));
    let near_jwt = make_jwt(&serde_json::json!({ "exp": now + 2 * 86_400 }));

    let base = OopzCredential {
        uid: "u".into(),
        signature: fresh_jwt,
        device_id: "d".into(),
        signature_near_expired: (now + 5 * 86_400).to_string(),
        api_host: DEFAULT_HOST.into(),
    };
    assert!(!should_refresh(&base, now));

    let by_near = OopzCredential {
        signature_near_expired: now.to_string(),
        ..base.clone()
    };
    assert!(should_refresh(&by_near, now));

    let by_jwt = OopzCredential {
        signature: near_jwt,
        signature_near_expired: String::new(),
        ..base
    };
    assert!(should_refresh(&by_jwt, now));
    assert_eq!(jwt_exp("invalid.jwt"), None);
}

#[tokio::test]
async fn restore_falls_back_to_auto_login_on_unauthorized() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let responses = [
            (
                "HTTP/1.1 401 Unauthorized",
                r#"{"status":false,"code":"401","message":"expired"}"#,
            ),
            (
                "HTTP/1.1 200 OK",
                r#"{"status":true,"code":"200","data":{"uid":"u1","signature":"new-sig","signatureNearExpired":"1900000000"}}"#,
            ),
            (
                "HTTP/1.1 200 OK",
                r#"{"status":true,"code":"200","data":{"uid":"u1","pid":"123","name":"alice","avatar":"https://a"}}"#,
            ),
            (
                "HTTP/1.1 200 OK",
                r#"{"status":true,"code":"200","data":{"checkResult":1}}"#,
            ),
        ];
        for (status, body) in responses {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await.unwrap();
            let resp = format!(
                "{status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let now = 1_700_000_000;
    let cred = OopzCredential {
        uid: "u1".into(),
        signature: make_jwt(&serde_json::json!({ "exp": now + 10 * 86_400 })),
        device_id: "dev1".into(),
        signature_near_expired: (now + 10 * 86_400).to_string(),
        api_host: DEFAULT_HOST.into(),
    };
    let base_url = format!("http://{addr}");
    let mut op = Operation::start("恢复登录测试", "检查凭据有效期");
    let outcome = restore_with_host(&cred, now, &mut op, |c| {
        OopzApi::with_base_url_for_test(
            base_url.clone(),
            c.device_id.clone(),
            Some((c.uid.clone(), c.signature.clone())),
        )
    })
    .await;
    assert_eq!(
        outcome.refreshed.as_ref().map(|c| c.signature.as_str()),
        Some("new-sig")
    );
    let (updated, profile) = outcome.result.unwrap();
    assert_eq!(op.stage(), "校验登录状态");
    assert_eq!(updated.signature, "new-sig");
    assert_eq!(profile.name, "alice");
    assert_eq!(profile.pid, "123");
}

async fn serve_sequence(responses: Vec<(&'static str, &'static str)>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        for (status, body) in responses {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await.unwrap();
            let resp = format!(
                "{status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn restore_identifies_a_failed_renewal_before_fetching_the_profile() {
    let base = serve_sequence(vec![("HTTP/1.1 428 Precondition Required", "{}")]).await;
    let cred = OopzCredential {
        uid: "u1".into(),
        signature: "old-sig".into(),
        device_id: "dev1".into(),
        signature_near_expired: "1".into(),
        ..Default::default()
    };
    let mut op = Operation::start("恢复登录测试", "检查凭据有效期");
    let result = restore_with_host(&cred, 2, &mut op, |c| {
        OopzApi::with_base_url_for_test(
            base.clone(),
            c.device_id.clone(),
            Some((c.uid.clone(), c.signature.clone())),
        )
    })
    .await;
    assert!(result.result.is_err());
    assert!(result.refreshed.is_none());
    assert_eq!(op.stage(), "凭据临近或已过期，申请续期");
}

#[tokio::test]
async fn restore_preserves_refreshed_credential_when_verify_hits_transient_error() {
    let now = 1_700_000_000;
    let pre_refresh_base = serve_sequence(vec![
        (
            "HTTP/1.1 200 OK",
            r#"{"status":true,"code":"200","data":{"uid":"u1","signature":"rotated-pre","signatureNearExpired":"1900000000"}}"#,
        ),
        (
            "HTTP/1.1 500 Internal Server Error",
            r#"{"status":false,"code":"500","message":"temporary"}"#,
        ),
    ])
    .await;
    let near_cred = OopzCredential {
        uid: "u1".into(),
        signature: make_jwt(&serde_json::json!({ "exp": now + 60 })),
        device_id: "dev1".into(),
        signature_near_expired: (now - 10).to_string(),
        api_host: DEFAULT_HOST.into(),
    };
    let mut op = Operation::start("恢复登录测试", "检查凭据有效期");
    let out_pre = restore_with_host(&near_cred, now, &mut op, |c| {
        OopzApi::with_base_url_for_test(
            pre_refresh_base.clone(),
            c.device_id.clone(),
            Some((c.uid.clone(), c.signature.clone())),
        )
    })
    .await;
    assert_eq!(
        out_pre.refreshed.as_ref().map(|c| c.signature.as_str()),
        Some("rotated-pre")
    );
    assert!(matches!(
        out_pre.result,
        Err(AppError::Api { code: 500, .. })
    ));

    let fallback_base = serve_sequence(vec![
        (
            "HTTP/1.1 401 Unauthorized",
            r#"{"status":false,"code":"401","message":"expired"}"#,
        ),
        (
            "HTTP/1.1 200 OK",
            r#"{"status":true,"code":"200","data":{"uid":"u1","signature":"rotated-401","signatureNearExpired":"1900000000"}}"#,
        ),
        (
            "HTTP/1.1 200 OK",
            r#"{"status":true,"code":"200","data":{"uid":"u1","pid":"123","name":"alice","avatar":""}}"#,
        ),
        (
            "HTTP/1.1 502 Bad Gateway",
            r#"{"status":false,"code":"502","message":"upstream"}"#,
        ),
    ])
    .await;
    let fresh_cred = OopzCredential {
        uid: "u1".into(),
        signature: make_jwt(&serde_json::json!({ "exp": now + 10 * 86_400 })),
        device_id: "dev1".into(),
        signature_near_expired: (now + 10 * 86_400).to_string(),
        api_host: DEFAULT_HOST.into(),
    };
    let out_401 = restore_with_host(&fresh_cred, now, &mut op, |c| {
        OopzApi::with_base_url_for_test(
            fallback_base.clone(),
            c.device_id.clone(),
            Some((c.uid.clone(), c.signature.clone())),
        )
    })
    .await;
    assert_eq!(
        out_401.refreshed.as_ref().map(|c| c.signature.as_str()),
        Some("rotated-401")
    );
    assert!(matches!(
        out_401.result,
        Err(AppError::Api { code: 502, .. })
    ));

    let unauthorized_base = serve_sequence(vec![
        (
            "HTTP/1.1 200 OK",
            r#"{"status":true,"code":"200","data":{"uid":"u1","signature":"rotated-bad","signatureNearExpired":"1900000000"}}"#,
        ),
        (
            "HTTP/1.1 401 Unauthorized",
            r#"{"status":false,"code":"401","message":"revoked"}"#,
        ),
    ])
    .await;
    let out_unauth = restore_with_host(&near_cred, now, &mut op, |c| {
        OopzApi::with_base_url_for_test(
            unauthorized_base.clone(),
            c.device_id.clone(),
            Some((c.uid.clone(), c.signature.clone())),
        )
    })
    .await;
    assert_eq!(op.stage(), "获取个人资料");
    assert_eq!(out_unauth.refreshed, None);
    assert!(matches!(out_unauth.result, Err(AppError::Unauthorized(_))));
}
