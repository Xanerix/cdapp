use crate::error::{AppError, AppResult};
use crate::native;

#[allow(dead_code, unused_imports)]
#[path = "../../../src-tauri/src/oopz/captcha/protocol.rs"]
mod protocol;
mod state {
    pub(crate) struct CaptchaTicket {
        pub(crate) ticket: String,
        pub(crate) rand_str: String,
    }
}

#[derive(Default)]
pub struct OopzCaptchaState(tokio::sync::Mutex<()>);

#[derive(serde::Deserialize)]
struct Callback {
    url: String,
}

pub(crate) async fn verify(
    _app: &tauri::AppHandle,
    state: &OopzCaptchaState,
) -> AppResult<state::CaptchaTicket> {
    let _lock = state
        .0
        .try_lock()
        .map_err(|_| AppError::Other("人机验证正在进行".into()))?;
    let html = protocol::serve_request("/", false);
    let content =
        |path| String::from_utf8_lossy(protocol::serve_request(path, false).body()).into_owned();
    let input = serde_json::json!({
        "html": content("/"),
        "css": content("/captcha.css"),
        "js": content("/captcha.js"),
        "hosts": protocol::ALLOWED_TENCENT_HOSTS,
        "callbackHost": protocol::CALLBACK_HOST,
        "policy": html.headers()["content-security-policy"].to_str().unwrap_or("default-src 'none'"),
    });
    let url = show(input).await?;
    protocol::parse_callback_url(&url).ok_or_else(|| AppError::Other("验证结果无效".into()))?
}

pub(crate) async fn show(input: serde_json::Value) -> AppResult<url::Url> {
    let callback: Callback = native::bridge()?
        .run_mobile_plugin_async("captcha", input)
        .await
        .map_err(|_| AppError::Other("人机验证未完成，请重试".into()))?;
    url::Url::parse(&callback.url).map_err(|_| AppError::Other("验证结果无效".into()))
}
