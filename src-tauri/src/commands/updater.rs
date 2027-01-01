#[cfg(windows)]
use tauri::Manager;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use super::VoiceState;
use crate::error::{AppError, AppResult};
use crate::updater::{
    self, UpdateChannel, UpdateCheckResult, UpdateProgress, UpdateStatus, UpdaterState,
};

#[tauri::command]
pub async fn update_status(state: State<'_, UpdaterState>) -> AppResult<UpdateStatus> {
    Ok(state.status().await)
}

#[tauri::command]
pub async fn update_set_channel(
    channel: UpdateChannel,
    state: State<'_, UpdaterState>,
) -> AppResult<UpdateStatus> {
    state.set_channel(channel).await
}

#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> AppResult<UpdateCheckResult> {
    updater::check(&app, &state).await
}

#[tauri::command]
pub async fn update_install(
    progress: Channel<UpdateProgress>,
    app: AppHandle,
    state: State<'_, UpdaterState>,
    voice: State<'_, VoiceState>,
) -> AppResult<()> {
    if crate::storage::is_busy_or_frozen() {
        return Err(AppError::Other("数据目录正在迁移".into()));
    }
    let package = updater::download(&app, &state, &progress).await?;
    if crate::storage::is_busy_or_frozen() {
        let err = AppError::Other("数据目录正在迁移".into());
        updater::abort_install(&state, package, &err).await;
        return Err(err);
    }
    updater::mark_installing(&state, &package, &progress).await;
    #[cfg(windows)]
    {
        log::info!("准备安装更新，停止快捷键、语音和共享");
        prepare_exit(&app, &voice, false).await;
        let res = updater::install(&state, package).await;
        if res.is_err() {
            log::warn!("更新安装失败，恢复应用服务");
            recover_after_install_failure(&app).await;
        }
        res
    }
    #[cfg(all(desktop, not(windows)))]
    {
        updater::install(&state, package).await?;
        prepare_exit(&app, &voice, true).await;
        app.restart();
    }
    #[cfg(mobile)]
    {
        let _ = (&app, &voice);
        updater::install(&state, package).await
    }
}

#[cfg(desktop)]
async fn prepare_exit(app: &AppHandle, voice: &VoiceState, stop_activity: bool) {
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || crate::hotkey::shutdown(&handle)).await;
    let session = {
        let mut slot = voice.0.lock().await;
        slot.talk.set(false);
        slot.stop_test();
        slot.session.take()
    };
    tokio::join!(
        super::stop_share(app),
        async {
            if stop_activity {
                crate::activity::shutdown(app).await;
            } else {
                crate::activity::pause_and_clear(app).await;
            }
        },
        async {
            if let Some(s) = session {
                s.leave().await;
            }
        }
    );
}

#[cfg(windows)]
async fn recover_after_install_failure(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || crate::hotkey::restore(&handle)).await;
    crate::activity::resume(app).await;
}
