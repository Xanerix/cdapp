use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use super::VoiceState;
use crate::error::{AppError, AppResult};
use crate::updater::{self, UpdateCheckResult, UpdateProgress, UpdateStatus, UpdaterState};

#[tauri::command]
pub async fn update_status(state: State<'_, UpdaterState>) -> AppResult<UpdateStatus> {
    Ok(state.status().await)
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
    if crate::storage::is_frozen() {
        return Err(AppError::Other("数据目录正在迁移".into()));
    }
    let package = updater::download(&state, &progress).await?;
    prepare_exit(&app, &voice).await;
    updater::install(&app, &state, package).await
}

async fn prepare_exit(app: &AppHandle, voice: &VoiceState) {
    #[cfg(desktop)]
    crate::hotkey::shutdown(app);
    let session = {
        let mut slot = voice.0.lock().await;
        slot.talk.set(false);
        slot.stop_test();
        slot.session.take()
    };
    tokio::join!(
        super::stop_share(app),
        crate::activity::shutdown(app),
        async {
            if let Some(s) = session {
                s.leave().await;
            }
        }
    );
}
