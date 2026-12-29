use std::sync::Mutex;

use tauri::State;

use super::AppState;
#[cfg(desktop)]
use super::VoiceState;
use crate::error::AppResult;
use crate::kook::api::Api;
#[cfg(desktop)]
use crate::kook::auth::{self, QrStatus};

mod kook;
mod oopz;
#[cfg(test)]
mod tests;

pub use kook::Restore;
pub use oopz::OopzRestore;

#[tauri::command]
pub async fn restore_session(state: State<'_, Mutex<AppState>>) -> AppResult<Restore> {
    kook::restore_session(&state).await
}

#[tauri::command]
pub async fn sayings() -> AppResult<Vec<crate::kook::saying::Saying>> {
    crate::kook::saying::list(Api::new(None)?).await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn login_qr_code(state: State<'_, Mutex<AppState>>) -> AppResult<String> {
    let generation = super::begin_kook_login(&state)?;
    let api = Api::new(None)?;
    let content = auth::qr_code(&api).await?;
    {
        let mut s = super::lock(&state)?;
        if s.kook_login_gen == generation && s.token.is_none() {
            s.kook_login_qr = Some(content.clone());
            return Ok(content);
        }
    }
    let _ = auth::qr_cancel(&api, &content).await;
    Err(crate::error::AppError::Cancelled)
}

#[cfg(desktop)]
#[tauri::command]
pub async fn login_qr_poll(
    content: String,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<QrStatus> {
    kook::login_qr_poll(content, &state).await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn login_qr_cancel(content: String, state: State<'_, Mutex<AppState>>) -> AppResult<()> {
    {
        let mut s = super::lock(&state)?;
        if s.kook_login_qr.as_deref() == Some(content.as_str()) {
            s.kook_login_qr = None;
            s.kook_login_gen = s.kook_login_gen.wrapping_add(1);
        }
    }
    auth::qr_cancel(&Api::new(None)?, &content).await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn logout(
    app: tauri::AppHandle,
    state: State<'_, Mutex<AppState>>,
    voice: State<'_, VoiceState>,
) -> AppResult<()> {
    kook::logout(app, &state, &voice).await
}

#[cfg(mobile)]
#[tauri::command]
pub async fn logout(app: tauri::AppHandle, state: State<'_, Mutex<AppState>>) -> AppResult<()> {
    kook::logout(app, &state).await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn sound_sync(
    progress: tauri::ipc::Channel<crate::kook::sound::Progress>,
) -> AppResult<crate::kook::sound::Summary> {
    let api = Api::new(None)?;
    crate::kook::sound::sync(&api, |p| {
        let _ = progress.send(p);
    })
    .await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn denoise_sync() -> AppResult<()> {
    crate::audio::denoise::sync().await
}

#[tauri::command]
pub async fn oopz_restore_session(state: State<'_, Mutex<AppState>>) -> AppResult<OopzRestore> {
    oopz::restore_session(&state).await
}

#[tauri::command]
pub async fn oopz_send_sms(
    phone: String,
    country_code: String,
    app: tauri::AppHandle,
    state: State<'_, Mutex<AppState>>,
    captcha: State<'_, crate::oopz::captcha::OopzCaptchaState>,
) -> AppResult<()> {
    oopz::send_sms(phone, country_code, &app, &state, &captcha).await
}

#[tauri::command]
pub async fn oopz_login_sms(
    phone: String,
    country_code: String,
    code: String,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<crate::oopz::api::OopzProfile> {
    oopz::login_sms(phone, country_code, code, &state).await
}

#[tauri::command]
pub async fn oopz_login_password(
    phone: String,
    country_code: String,
    password: String,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<crate::oopz::api::OopzProfile> {
    oopz::login_password(phone, country_code, password, &state).await
}

#[tauri::command]
pub async fn set_active_platform(
    platform: crate::platform::Platform,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<()> {
    oopz::set_active_platform(platform, &state)
}

#[cfg(desktop)]
#[tauri::command]
pub async fn oopz_logout(
    app: tauri::AppHandle,
    state: State<'_, Mutex<AppState>>,
    voice: State<'_, VoiceState>,
) -> AppResult<()> {
    oopz::logout(app, &state, &voice).await
}

#[cfg(mobile)]
#[tauri::command]
pub async fn oopz_logout(
    app: tauri::AppHandle,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<()> {
    oopz::logout(app, &state).await
}
