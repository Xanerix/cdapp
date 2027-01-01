use std::time::{Duration, Instant};

use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{Error as UpdaterError, Update, Updater, UpdaterExt};
use url::Url;

#[cfg(debug_assertions)]
use super::channel::parse_endpoint_list;
use super::channel::{UpdateChannel, source_label};
use super::{UpdateInfo, UpdateProgress, format_date, release_url};
use crate::diag::format_error_chain;
use crate::error::{AppError, AppResult};

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const TRANSIENT_RETRY_LIMIT: usize = 1;
const RETRY_BACKOFF: Duration = Duration::from_millis(800);

pub struct PendingUpdate {
    update: Box<Update>,
    source_index: usize,
    endpoints: Vec<Url>,
}

fn is_retryable_network_status(msg: &str) -> bool {
    let code = msg
        .split(|c: char| !c.is_ascii_digit())
        .find(|s| s.len() == 3)
        .and_then(|s| s.parse::<u16>().ok());
    code.is_none_or(|status| (500..=599).contains(&status) || matches!(status, 408 | 429))
}

pub(super) fn is_retryable_error(err: &UpdaterError) -> bool {
    match err {
        UpdaterError::Reqwest(req_err) => req_err.status().map_or_else(
            || {
                req_err.is_timeout()
                    || req_err.is_connect()
                    || req_err.is_request()
                    || req_err.is_body()
            },
            |status| status.is_server_error() || matches!(status.as_u16(), 408 | 429),
        ),
        UpdaterError::Network(msg) => is_retryable_network_status(msg),
        _ => false,
    }
}

fn resolve_endpoints(channel: UpdateChannel) -> AppResult<Vec<Url>> {
    #[cfg(debug_assertions)]
    {
        let env_key = match channel {
            UpdateChannel::Stable => "CDAPP_UPDATE_ENDPOINTS",
            UpdateChannel::Nightly => "CDAPP_UPDATE_NIGHTLY_ENDPOINTS",
        };
        if let Ok(raw) = std::env::var(env_key) {
            let urls = parse_endpoint_list(&raw).map_err(|e| {
                log::warn!("更新源调试配置无效（{env_key}）：{e}");
                AppError::Other("检查更新失败".into())
            })?;
            if !urls.is_empty() {
                return Ok(urls);
            }
        }
    }
    channel
        .default_endpoints()
        .iter()
        .map(|s| Url::parse(s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| {
            log::warn!("内置更新源地址无效：{e}");
            AppError::Other("检查更新失败".into())
        })
}

fn build_updater<R: Runtime>(
    app: &AppHandle<R>,
    endpoint: Url,
    timeout: Duration,
) -> Result<Updater, UpdaterError> {
    let builder = app
        .updater_builder()
        .timeout(timeout)
        .endpoints(vec![endpoint])?;
    #[cfg(debug_assertions)]
    let builder = if let Ok(pubkey) = std::env::var("CDAPP_UPDATE_PUBKEY") {
        let trimmed = pubkey.trim();
        if trimmed.is_empty() {
            builder
        } else {
            builder.pubkey(trimmed.to_owned())
        }
    } else {
        builder
    };
    builder.build()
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
        | UpdaterError::InvalidUpdaterFormat
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => AppError::Other("更新校验失败".into()),
        _ => AppError::Other("下载更新失败".into()),
    }
}

fn map_install_error(err: &UpdaterError) -> AppError {
    match err {
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::InvalidUpdaterFormat
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => AppError::Other("更新校验失败".into()),
        _ => AppError::Other("安装更新失败".into()),
    }
}

fn into_info(update: &Update, channel: UpdateChannel) -> UpdateInfo {
    let pub_date = update.date.map(|d| {
        let month = u8::from(d.month());
        format_date(d.year(), month, d.day())
    });
    UpdateInfo {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        notes: update.body.clone().unwrap_or_default().trim().to_owned(),
        pub_date,
        release_url: release_url(channel, &update.version),
    }
}

async fn check_with_retry(updater: &Updater, label: &str) -> Result<Option<Update>, UpdaterError> {
    let mut attempt = 0;
    loop {
        match updater.check().await {
            Ok(res) => return Ok(res),
            Err(e) if attempt < TRANSIENT_RETRY_LIMIT && is_retryable_error(&e) => {
                attempt += 1;
                log::warn!(
                    "{label}检查更新遇临时网络异常，{}ms 后第 {attempt} 次重试：{}",
                    RETRY_BACKOFF.as_millis(),
                    format_error_chain(&e)
                );
                tokio::time::sleep(RETRY_BACKOFF).await;
            }
            Err(e) => return Err(e),
        }
    }
}

pub async fn check<R: Runtime>(
    app: &AppHandle<R>,
    channel: UpdateChannel,
) -> AppResult<Option<(UpdateInfo, PendingUpdate)>> {
    let endpoints = resolve_endpoints(channel)?;
    let mut last_error: Option<UpdaterError> = None;
    let started = Instant::now();
    let channel_name = channel.label();

    for (idx, endpoint) in endpoints.iter().enumerate() {
        let label = source_label(endpoint);
        let source = format!("{channel_name} {label} {}/{}", idx + 1, endpoints.len());
        let attempt = Instant::now();
        log::info!("检查更新 {source}，请求版本清单");
        let updater = match build_updater(app, endpoint.clone(), CHECK_TIMEOUT) {
            Ok(u) => u,
            Err(e) => {
                log::warn!("{source} 创建更新器失败：{}", format_error_chain(&e));
                last_error = Some(e);
                continue;
            }
        };
        let result = check_with_retry(&updater, label).await;
        let total = started.elapsed().as_millis();
        match result {
            Ok(Some(update)) => {
                let info = into_info(&update, channel);
                log::info!(
                    "{source} 发现新版本 {} → {}，共 {total}ms",
                    info.current_version,
                    info.version
                );
                return Ok(Some((
                    info,
                    PendingUpdate {
                        update: Box::new(update),
                        source_index: idx,
                        endpoints,
                    },
                )));
            }
            Ok(None) => {
                log::info!("{source} 已是最新版本，共 {total}ms");
                return Ok(None);
            }
            Err(UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_)) => {
                log::info!("{source} 当前平台暂无更新包，共 {total}ms");
                return Ok(None);
            }
            Err(e) => {
                let next = if idx + 1 < endpoints.len() {
                    "切换更新源"
                } else {
                    "无可用更新源"
                };
                let detail = match &e {
                    UpdaterError::ReleaseNotFound => "更新源未返回成功的 HTTP 状态".to_owned(),
                    _ => format_error_chain(&e),
                };
                log::warn!(
                    "{source} 检查更新失败，耗时 {}ms，{next}：{detail}",
                    attempt.elapsed().as_millis()
                );
                last_error = Some(e);
            }
        }
    }
    Err(last_error
        .as_ref()
        .map_or_else(|| AppError::Other("检查更新失败".into()), map_check_error))
}

async fn download_single<F>(source: &Update, on_progress: &F) -> Result<Vec<u8>, UpdaterError>
where
    F: Fn(&UpdateProgress),
{
    let mut update = source.clone();
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let mut downloaded: u64 = 0;
    let mut last_percent: Option<u8> = None;
    let mut sent_any = false;

    update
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
                log::info!("更新包下载完成，开始验证签名");
                on_progress(&UpdateProgress::Verifying);
            },
        )
        .await
}

async fn download_with_retry<F>(
    source: &Update,
    label: &str,
    on_progress: &F,
) -> Result<Vec<u8>, UpdaterError>
where
    F: Fn(&UpdateProgress),
{
    let mut attempt = 0;
    loop {
        let started = Instant::now();
        log::info!("{label} 开始下载更新 v{}", source.version);
        match download_single(source, on_progress).await {
            Ok(bytes) => {
                log::info!(
                    "{label} 更新包校验通过，共 {}ms",
                    started.elapsed().as_millis()
                );
                return Ok(bytes);
            }
            Err(e) if attempt < TRANSIENT_RETRY_LIMIT && is_retryable_error(&e) => {
                attempt += 1;
                log::warn!(
                    "{label}下载更新遇临时网络异常，{}ms 后第 {attempt} 次重试：{}",
                    RETRY_BACKOFF.as_millis(),
                    format_error_chain(&e)
                );
                tokio::time::sleep(RETRY_BACKOFF).await;
                on_progress(&UpdateProgress::Downloading {
                    downloaded: 0,
                    total: None,
                });
            }
            Err(e) => return Err(e),
        }
    }
}

pub async fn download<R: Runtime, F>(
    app: &AppHandle<R>,
    pending: &mut PendingUpdate,
    on_progress: F,
) -> AppResult<Vec<u8>>
where
    F: Fn(&UpdateProgress),
{
    let primary_label = pending
        .endpoints
        .get(pending.source_index)
        .map_or("当前源", source_label);

    match download_with_retry(&pending.update, primary_label, &on_progress).await {
        Ok(bytes) => Ok(bytes),
        Err(first_err) => {
            let first_detail = format_error_chain(&first_err);
            if pending.source_index + 1 >= pending.endpoints.len() {
                log::warn!("{primary_label}下载或校验更新失败：{first_detail}");
                return Err(map_download_error(&first_err));
            }
            log::warn!("{primary_label}下载或校验更新失败，静默回退下一源：{first_detail}");
            let expected_version = pending.update.version.clone();
            let mut last_err = map_download_error(&first_err);

            for idx in (pending.source_index + 1)..pending.endpoints.len() {
                let endpoint = &pending.endpoints[idx];
                let label = source_label(endpoint);
                let updater = match build_updater(app, endpoint.clone(), CHECK_TIMEOUT) {
                    Ok(u) => u,
                    Err(e) => {
                        log::warn!(
                            "创建备用源更新器失败（{label}）：{}",
                            format_error_chain(&e)
                        );
                        last_err = map_download_error(&e);
                        continue;
                    }
                };
                log::info!("切换到{label}，重新核对版本 v{expected_version}");
                match check_with_retry(&updater, label).await {
                    Ok(Some(candidate)) if candidate.version == expected_version => {
                        on_progress(&UpdateProgress::Downloading {
                            downloaded: 0,
                            total: None,
                        });
                        match download_with_retry(&candidate, label, &on_progress).await {
                            Ok(bytes) => {
                                *pending.update = candidate;
                                pending.source_index = idx;
                                return Ok(bytes);
                            }
                            Err(e) => {
                                log::warn!(
                                    "备用源（{label}）下载或校验更新失败：{}",
                                    format_error_chain(&e)
                                );
                                last_err = map_download_error(&e);
                            }
                        }
                    }
                    Ok(Some(candidate)) => {
                        log::warn!(
                            "备用源（{label}）版本不一致（期望 {expected_version}，实际 {}），跳过",
                            candidate.version
                        );
                    }
                    Ok(None) => {
                        log::warn!("备用源（{label}）暂无目标版本（{expected_version}）");
                    }
                    Err(e) => {
                        log::warn!(
                            "备用源（{label}）获取更新清单失败：{}",
                            format_error_chain(&e)
                        );
                    }
                }
            }

            Err(last_err)
        }
    }
}

pub async fn install(
    mut pending: PendingUpdate,
    bytes: Vec<u8>,
) -> Result<(), (PendingUpdate, AppError)> {
    log::info!("开始安装已校验的更新 v{}", pending.update.version);
    let fallback = pending.update.clone();
    let update = (*pending.update).restart_after_install(true);
    let run = tauri::async_runtime::spawn_blocking(move || {
        let res = update.install(bytes);
        (Box::new(update), res)
    })
    .await;

    match run {
        Ok((_, Ok(()))) => Ok(()),
        Ok((update, Err(e))) => {
            log::warn!("安装更新失败：{}", format_error_chain(&e));
            pending.update = update;
            Err((pending, map_install_error(&e)))
        }
        Err(e) => {
            log::warn!("更新安装任务异常：{}", format_error_chain(&e));
            pending.update = fallback;
            Err((pending, AppError::Other("安装更新失败".into())))
        }
    }
}
