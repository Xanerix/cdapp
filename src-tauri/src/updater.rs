use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Runtime};
use tokio::sync::{Mutex, watch};

use crate::error::{AppError, AppResult};

mod channel;
#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;
#[cfg(test)]
mod tests;

pub use self::channel::UpdateChannel;

pub const RELEASES_URL: &str = "https://github.com/peter2500zz/cdapp/releases";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub version: String,
    pub notes: String,
    pub pub_date: Option<String>,
    pub release_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum UpdateStatus {
    Idle {
        #[serde(rename = "currentVersion")]
        current_version: String,
        channel: UpdateChannel,
    },
    Checking {
        #[serde(rename = "currentVersion")]
        current_version: String,
        channel: UpdateChannel,
    },
    UpToDate {
        #[serde(rename = "currentVersion")]
        current_version: String,
        channel: UpdateChannel,
    },
    Available {
        channel: UpdateChannel,
        info: UpdateInfo,
    },
    Downloading {
        channel: UpdateChannel,
        info: UpdateInfo,
        downloaded: u64,
        total: Option<u64>,
    },
    Verifying {
        channel: UpdateChannel,
        info: UpdateInfo,
    },
    Installing {
        channel: UpdateChannel,
        info: UpdateInfo,
    },
    Error {
        #[serde(rename = "currentVersion")]
        current_version: String,
        channel: UpdateChannel,
        info: Option<UpdateInfo>,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum UpdateProgress {
    Downloading { downloaded: u64, total: Option<u64> },
    Verifying,
    Installing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdateCheckResult {
    UpToDate {
        #[serde(rename = "currentVersion")]
        current_version: String,
        channel: UpdateChannel,
    },
    Available {
        channel: UpdateChannel,
        info: UpdateInfo,
    },
}

#[cfg(desktop)]
type PlatformHandle = desktop::PendingUpdate;
#[cfg(mobile)]
type PlatformHandle = mobile::PendingUpdate;

struct Inner {
    current_version: String,
    channel: UpdateChannel,
    generation: u64,
    status: UpdateStatus,
    pending: Option<PlatformHandle>,
    pending_info: Option<UpdateInfo>,
    check_done: Option<watch::Receiver<bool>>,
    installing: bool,
}

pub struct UpdaterState {
    inner: Mutex<Inner>,
}

impl UpdaterState {
    #[must_use]
    pub fn new(current_version: String) -> Self {
        let initial_channel = channel::load(&current_version);
        Self::with_channel(current_version, initial_channel)
    }

    #[must_use]
    fn with_channel(current_version: String, initial_channel: UpdateChannel) -> Self {
        let status = UpdateStatus::Idle {
            current_version: current_version.clone(),
            channel: initial_channel,
        };
        Self {
            inner: Mutex::new(Inner {
                current_version,
                channel: initial_channel,
                generation: 0,
                status,
                pending: None,
                pending_info: None,
                check_done: None,
                installing: false,
            }),
        }
    }

    pub async fn status(&self) -> UpdateStatus {
        self.inner.lock().await.status.clone()
    }

    #[allow(clippy::missing_errors_doc)]
    pub async fn set_channel(&self, next: UpdateChannel) -> AppResult<UpdateStatus> {
        let mut guard = self.inner.lock().await;
        if guard.installing {
            return Err(AppError::Other("正在更新".into()));
        }
        if guard.channel == next {
            return Ok(guard.status.clone());
        }
        channel::save(next)?;
        Self::apply_channel_locked(&mut guard, next);
        log::info!("更新渠道已切换为：{}", next.label());
        Ok(guard.status.clone())
    }

    fn apply_channel_locked(guard: &mut Inner, next: UpdateChannel) {
        guard.channel = next;
        guard.generation = guard.generation.wrapping_add(1);
        guard.pending = None;
        guard.pending_info = None;
        guard.check_done = None;
        guard.status = UpdateStatus::Idle {
            current_version: guard.current_version.clone(),
            channel: next,
        };
    }

    async fn begin_check(&self) -> Result<CheckTicket, watch::Receiver<bool>> {
        let mut guard = self.inner.lock().await;
        if guard.installing {
            return Ok(CheckTicket::Busy);
        }
        if let Some(done) = &guard.check_done {
            return Err(done.clone());
        }
        let (tx, rx) = watch::channel(false);
        guard.check_done = Some(rx);
        guard.status = UpdateStatus::Checking {
            current_version: guard.current_version.clone(),
            channel: guard.channel,
        };
        Ok(CheckTicket::Leader {
            done_tx: tx,
            channel: guard.channel,
            generation: guard.generation,
        })
    }

    async fn finish_check(
        &self,
        done_tx: watch::Sender<bool>,
        generation: u64,
        outcome: AppResult<Option<(UpdateInfo, PlatformHandle)>>,
    ) -> AppResult<UpdateCheckResult> {
        let mut guard = self.inner.lock().await;
        if guard.generation != generation {
            let _ = done_tx.send(true);
            return Err(AppError::Other("更新渠道已切换".into()));
        }
        guard.check_done = None;
        let channel = guard.channel;
        let result = match outcome {
            Ok(Some((info, handle))) => {
                guard.pending = Some(handle);
                guard.pending_info = Some(info.clone());
                guard.status = UpdateStatus::Available {
                    channel,
                    info: info.clone(),
                };
                Ok(UpdateCheckResult::Available { channel, info })
            }
            Ok(None) => {
                guard.pending = None;
                guard.pending_info = None;
                guard.status = UpdateStatus::UpToDate {
                    current_version: guard.current_version.clone(),
                    channel,
                };
                Ok(UpdateCheckResult::UpToDate {
                    current_version: guard.current_version.clone(),
                    channel,
                })
            }
            Err(err) => {
                let message = err.to_string();
                guard.status = UpdateStatus::Error {
                    current_version: guard.current_version.clone(),
                    channel,
                    info: guard.pending_info.clone(),
                    message,
                };
                Err(err)
            }
        };
        let _ = done_tx.send(true);
        result
    }

    async fn snapshot_after_wait(&self) -> AppResult<UpdateCheckResult> {
        let guard = self.inner.lock().await;
        match &guard.status {
            UpdateStatus::Available { channel, info } => Ok(UpdateCheckResult::Available {
                channel: *channel,
                info: info.clone(),
            }),
            UpdateStatus::UpToDate {
                current_version,
                channel,
            } => Ok(UpdateCheckResult::UpToDate {
                current_version: current_version.clone(),
                channel: *channel,
            }),
            UpdateStatus::Error { message, .. } => Err(AppError::Other(message.clone())),
            _ => Ok(UpdateCheckResult::UpToDate {
                current_version: guard.current_version.clone(),
                channel: guard.channel,
            }),
        }
    }

    async fn begin_download(&self) -> AppResult<(UpdateInfo, PlatformHandle)> {
        let mut guard = self.inner.lock().await;
        if guard.installing {
            return Err(AppError::Other("正在更新".into()));
        }
        let Some(handle) = guard.pending.take() else {
            return Err(AppError::Other("暂无可用更新".into()));
        };
        let Some(info) = guard.pending_info.clone() else {
            guard.pending = Some(handle);
            return Err(AppError::Other("暂无可用更新".into()));
        };
        guard.installing = true;
        guard.status = UpdateStatus::Downloading {
            channel: guard.channel,
            info: info.clone(),
            downloaded: 0,
            total: None,
        };
        Ok((info, handle))
    }

    async fn set_progress(&self, info: &UpdateInfo, progress: &UpdateProgress) {
        let mut guard = self.inner.lock().await;
        let channel = guard.channel;
        guard.status = match progress {
            UpdateProgress::Downloading { downloaded, total } => UpdateStatus::Downloading {
                channel,
                info: info.clone(),
                downloaded: *downloaded,
                total: *total,
            },
            UpdateProgress::Verifying => UpdateStatus::Verifying {
                channel,
                info: info.clone(),
            },
            UpdateProgress::Installing => UpdateStatus::Installing {
                channel,
                info: info.clone(),
            },
        };
    }

    async fn fail_install(&self, handle: PlatformHandle, info: UpdateInfo, err: &AppError) {
        let mut guard = self.inner.lock().await;
        guard.installing = false;
        guard.pending = Some(handle);
        guard.pending_info = Some(info.clone());
        guard.status = UpdateStatus::Error {
            current_version: guard.current_version.clone(),
            channel: guard.channel,
            info: Some(info),
            message: err.to_string(),
        };
    }
}

enum CheckTicket {
    Leader {
        done_tx: watch::Sender<bool>,
        channel: UpdateChannel,
        generation: u64,
    },
    Busy,
}

#[must_use]
pub fn release_url(channel: UpdateChannel, version: &str) -> String {
    if channel == UpdateChannel::Nightly {
        return format!("{RELEASES_URL}/tag/nightly");
    }
    let tag = version.strip_prefix('v').unwrap_or(version);
    if tag.is_empty() {
        RELEASES_URL.to_owned()
    } else {
        format!("{RELEASES_URL}/tag/v{tag}")
    }
}

#[must_use]
pub fn format_date(year: i32, month: u8, day: u8) -> String {
    format!("{year:04}-{month:02}-{day:02}")
}

#[allow(clippy::missing_errors_doc)]
pub async fn check<R: Runtime>(
    app: &AppHandle<R>,
    state: &UpdaterState,
) -> AppResult<UpdateCheckResult> {
    match state.begin_check().await {
        Ok(CheckTicket::Leader {
            done_tx,
            channel,
            generation,
        }) => {
            #[cfg(desktop)]
            let outcome = desktop::check(app, channel).await;
            #[cfg(mobile)]
            let outcome = mobile::check(app, channel).await;
            state.finish_check(done_tx, generation, outcome).await
        }
        Ok(CheckTicket::Busy) => Err(AppError::Other("正在更新".into())),
        Err(mut done_rx) => {
            let _ = done_rx.wait_for(|done| *done).await;
            state.snapshot_after_wait().await
        }
    }
}

pub struct VerifiedPackage {
    info: UpdateInfo,
    handle: PlatformHandle,
    bytes: Vec<u8>,
}

#[allow(clippy::missing_errors_doc)]
pub async fn download<R: Runtime>(
    app: &AppHandle<R>,
    state: &UpdaterState,
    progress: &Channel<UpdateProgress>,
) -> AppResult<VerifiedPackage> {
    let (info, mut handle) = state.begin_download().await?;
    #[cfg(desktop)]
    let outcome = desktop::download(app, &mut handle, |stage| {
        let _ = progress.send(stage.clone());
    })
    .await;
    #[cfg(mobile)]
    let outcome = mobile::download(app, &mut handle, |stage| {
        let _ = progress.send(stage.clone());
    })
    .await;

    match outcome {
        Ok(bytes) => Ok(VerifiedPackage {
            info,
            handle,
            bytes,
        }),
        Err(err) => {
            state.fail_install(handle, info, &err).await;
            Err(err)
        }
    }
}

pub async fn mark_installing(
    state: &UpdaterState,
    package: &VerifiedPackage,
    progress: &Channel<UpdateProgress>,
) {
    state
        .set_progress(&package.info, &UpdateProgress::Installing)
        .await;
    let _ = progress.send(UpdateProgress::Installing);
}

pub async fn abort_install(state: &UpdaterState, package: VerifiedPackage, err: &AppError) {
    state.fail_install(package.handle, package.info, err).await;
}

#[allow(clippy::missing_errors_doc)]
pub async fn install(state: &UpdaterState, package: VerifiedPackage) -> AppResult<()> {
    let VerifiedPackage {
        info,
        handle,
        bytes,
    } = package;
    #[cfg(desktop)]
    let outcome = desktop::install(handle, bytes).await;
    #[cfg(mobile)]
    let outcome = mobile::install(handle, bytes).await;

    match outcome {
        Ok(()) => Ok(()),
        Err((returned_handle, err)) => {
            state.fail_install(returned_handle, info, &err).await;
            Err(err)
        }
    }
}
