use tauri::{AppHandle, Runtime};

use super::{UpdateChannel, UpdateInfo, UpdateProgress};
use crate::error::{AppError, AppResult};

pub struct PendingUpdate;

pub async fn check<R: Runtime>(
    _app: &AppHandle<R>,
    _channel: UpdateChannel,
) -> AppResult<Option<(UpdateInfo, PendingUpdate)>> {
    Ok(None)
}

pub async fn download<R: Runtime, F>(
    _app: &AppHandle<R>,
    _pending: &mut PendingUpdate,
    _on_progress: F,
) -> AppResult<Vec<u8>>
where
    F: Fn(&UpdateProgress),
{
    Err(AppError::Other("当前平台暂不支持应用内更新".into()))
}

pub async fn install(
    pending: PendingUpdate,
    _bytes: Vec<u8>,
) -> Result<(), (PendingUpdate, AppError)> {
    Err((
        pending,
        AppError::Other("当前平台暂不支持应用内更新".into()),
    ))
}
