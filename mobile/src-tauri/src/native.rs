use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::json;
use tauri::Wry;
use tauri::plugin::{PluginHandle, TauriPlugin};

use crate::error::{AppError, AppResult};
use crate::oopz::auth::OopzCredential;

static BRIDGE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub fn plugin() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("mobile-auth")
        .setup(|_, api| {
            let handle =
                api.register_android_plugin("io.github.mistyry.cdapp.mobile", "AuthPlugin")?;
            BRIDGE.set(handle).map_err(|_| "重复注册登录组件")?;
            Ok(())
        })
        .build()
}

pub fn bridge() -> AppResult<&'static PluginHandle<Wry>> {
    BRIDGE
        .get()
        .ok_or_else(|| AppError::Other("登录组件未就绪".into()))
}

pub fn http_client() -> reqwest::ClientBuilder {
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder_with_provider(
        rustls::crypto::aws_lc_rs::default_provider().into(),
    )
    .with_safe_default_protocol_versions()
    .expect("无法配置 TLS")
    .with_root_certificates(roots)
    .with_no_client_auth();
    reqwest::Client::builder().tls_backend_preconfigured(config)
}

pub fn decode_upload(data: &serde_json::Value) -> AppResult<Vec<u8>> {
    use crate::kook::api::UPLOAD_LIMIT;
    use base64::Engine;
    let invalid = || AppError::Other("上传内容格式错误".into());
    let body = data
        .get("base64")
        .and_then(|v| v.as_str())
        .ok_or_else(invalid)?;
    if body.len() as u64 > UPLOAD_LIMIT.div_ceil(3) * 4 {
        return Err(invalid());
    }
    base64::engine::general_purpose::STANDARD
        .decode(body)
        .map_err(|_| invalid())
}

#[derive(Deserialize)]
struct ResultValue {
    value: Option<String>,
}

fn credentials(op: &str, platform: &str, value: Option<&str>) -> AppResult<Option<String>> {
    let result = bridge()?
        .run_mobile_plugin::<ResultValue>(
            "credentials",
            json!({"op": op, "platform": platform, "value": value}),
        )
        .map_err(|_| AppError::Other("无法访问 Android 安全存储，请重试".into()))?;
    Ok(result.value.filter(|s| !s.is_empty()))
}

pub(crate) fn load_token() -> AppResult<Option<String>> {
    credentials("read", "kook", None)
}

pub(crate) fn save_token(token: &str) -> AppResult<()> {
    credentials("write", "kook", Some(token)).map(drop)
}

pub(crate) fn clear_token() -> AppResult<()> {
    credentials("delete", "kook", None).map(drop)
}

pub(crate) fn load() -> AppResult<Option<OopzCredential>> {
    let data = credentials("read", "oopz", None)?;
    Ok(data
        .as_deref()
        .and_then(|s| crate::oopz::auth::decode_credential(s.as_bytes())))
}

pub(crate) fn save(cred: &OopzCredential) -> AppResult<()> {
    credentials("write", "oopz", Some(&serde_json::to_string(cred)?)).map(drop)
}

pub(crate) fn clear() -> AppResult<()> {
    credentials("delete", "oopz", None).map(drop)
}
