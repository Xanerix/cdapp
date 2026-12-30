use std::time::Duration;

use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

use super::{UpdateInfo, UpdateProgress, format_date, release_url};
use crate::error::{AppError, AppResult};

const CHECK_TIMEOUT: Duration = Duration::from_secs(12);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

pub struct PendingUpdate(Box<Update>);

fn apply_debug_overrides(
    mut builder: tauri_plugin_updater::UpdaterBuilder,
) -> Result<tauri_plugin_updater::UpdaterBuilder, UpdaterError> {
    #[cfg(debug_assertions)]
    {
        if let Ok(raw) = std::env::var("CDAPP_UPDATE_ENDPOINTS") {
            let urls: Vec<url::Url> = raw
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(url::Url::parse)
                .collect::<Result<Vec<_>, _>>()?;
            if !urls.is_empty() {
                builder = builder.endpoints(urls)?;
            }
        }
        if let Ok(pubkey) = std::env::var("CDAPP_UPDATE_PUBKEY") {
            let trimmed = pubkey.trim();
            if !trimmed.is_empty() {
                builder = builder.pubkey(trimmed.to_owned());
            }
        }
    }
    Ok(builder)
}

fn map_check_error(err: &UpdaterError) -> AppError {
    match err {
        UpdaterError::ReleaseNotFound => AppError::Other("暂无可用更新".into()),
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) => {
            AppError::Other("检查更新失败".into())
        }
        UpdaterError::Serialization(_) | UpdaterError::Semver(_) | UpdaterError::FormatDate => {
            AppError::Format("更新信息格式无效".into())
        }
        _ => AppError::Other("检查更新失败".into()),
    }
}

fn map_download_error(err: &UpdaterError) -> AppError {
    match err {
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::InvalidUpdaterFormat => AppError::Other("更新校验失败".into()),
        _ => AppError::Other("下载更新失败".into()),
    }
}

fn map_install_error(err: &UpdaterError) -> AppError {
    match err {
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::InvalidUpdaterFormat => AppError::Other("更新校验失败".into()),
        _ => AppError::Other("安装更新失败".into()),
    }
}

fn into_info(update: &Update) -> UpdateInfo {
    let pub_date = update.date.map(|d| {
        let month = u8::from(d.month());
        format_date(d.year(), month, d.day())
    });
    UpdateInfo {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        notes: update.body.clone().unwrap_or_default().trim().to_owned(),
        pub_date,
        release_url: release_url(&update.version),
    }
}

pub async fn check<R: Runtime>(
    app: &AppHandle<R>,
) -> AppResult<Option<(UpdateInfo, PendingUpdate)>> {
    let builder =
        apply_debug_overrides(app.updater_builder().timeout(CHECK_TIMEOUT)).map_err(|e| {
            log::warn!("更新器配置失败：{e}");
            map_check_error(&e)
        })?;
    let updater = builder.build().map_err(|e| {
        log::warn!("创建更新器失败：{e}");
        map_check_error(&e)
    })?;
    match updater.check().await {
        Ok(Some(update)) => {
            let info = into_info(&update);
            log::info!("检测到新版本：{} -> {}", info.current_version, info.version);
            Ok(Some((info, PendingUpdate(Box::new(update)))))
        }
        Ok(None) => Ok(None),
        Err(UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_)) => {
            log::info!("当前平台暂无对应更新包");
            Ok(None)
        }
        Err(e) => {
            log::warn!("检查更新失败：{e}");
            Err(map_check_error(&e))
        }
    }
}

pub async fn download<F>(pending: &PendingUpdate, on_progress: F) -> AppResult<Vec<u8>>
where
    F: Fn(&UpdateProgress),
{
    let mut update = (*pending.0).clone();
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let mut downloaded: u64 = 0;
    let mut last_percent: Option<u8> = None;
    let mut sent_any = false;

    let bytes = update
        .download(
            |chunk_len, total| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let pct = total
                    .and_then(|t| downloaded.saturating_mul(100).checked_div(t))
                    .and_then(|v| u8::try_from(v).ok())
                    .map(|v| v.min(100));
                if !sent_any || pct != last_percent || total.is_none() {
                    sent_any = true;
                    last_percent = pct;
                    on_progress(&UpdateProgress::Downloading { downloaded, total });
                }
            },
            || {
                on_progress(&UpdateProgress::Verifying);
            },
        )
        .await
        .map_err(|e| {
            log::warn!("下载或校验更新失败：{e}");
            map_download_error(&e)
        })?;
    Ok(bytes)
}

pub async fn install<R: Runtime>(
    app: &AppHandle<R>,
    pending: PendingUpdate,
    bytes: Vec<u8>,
) -> Result<(), (PendingUpdate, AppError)> {
    let fallback = pending.0.clone();
    let update = (*pending.0).restart_after_install(true);
    let run = tauri::async_runtime::spawn_blocking(move || {
        let res = update.install(bytes);
        (Box::new(update), res)
    })
    .await;

    match run {
        Ok((_, Ok(()))) => {
            #[cfg(not(windows))]
            app.restart();
            #[cfg(windows)]
            let _ = app;
            Ok(())
        }
        Ok((update, Err(e))) => {
            log::warn!("安装更新失败：{e}");
            Err((PendingUpdate(update), map_install_error(&e)))
        }
        Err(e) => {
            log::warn!("更新安装任务异常：{e}");
            Err((
                PendingUpdate(fallback),
                AppError::Other("安装更新失败".into()),
            ))
        }
    }
}
