use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Runtime};
use tokio::sync::{Mutex, watch};

use crate::error::{AppError, AppResult};

#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;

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
    },
    Checking {
        #[serde(rename = "currentVersion")]
        current_version: String,
    },
    UpToDate {
        #[serde(rename = "currentVersion")]
        current_version: String,
    },
    Available {
        info: UpdateInfo,
    },
    Downloading {
        info: UpdateInfo,
        downloaded: u64,
        total: Option<u64>,
    },
    Verifying {
        info: UpdateInfo,
    },
    Installing {
        info: UpdateInfo,
    },
    Error {
        #[serde(rename = "currentVersion")]
        current_version: String,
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
    },
    Available {
        info: UpdateInfo,
    },
}

#[cfg(desktop)]
type PlatformHandle = desktop::PendingUpdate;
#[cfg(mobile)]
type PlatformHandle = mobile::PendingUpdate;

struct Inner {
    current_version: String,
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
        let status = UpdateStatus::Idle {
            current_version: current_version.clone(),
        };
        Self {
            inner: Mutex::new(Inner {
                current_version,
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
        };
        Ok(CheckTicket::Leader(tx))
    }

    async fn finish_check(
        &self,
        done_tx: watch::Sender<bool>,
        outcome: AppResult<Option<(UpdateInfo, PlatformHandle)>>,
    ) -> AppResult<UpdateCheckResult> {
        let mut guard = self.inner.lock().await;
        guard.check_done = None;
        let result = match outcome {
            Ok(Some((info, handle))) => {
                guard.pending = Some(handle);
                guard.pending_info = Some(info.clone());
                guard.status = UpdateStatus::Available { info: info.clone() };
                Ok(UpdateCheckResult::Available { info })
            }
            Ok(None) => {
                guard.pending = None;
                guard.pending_info = None;
                guard.status = UpdateStatus::UpToDate {
                    current_version: guard.current_version.clone(),
                };
                Ok(UpdateCheckResult::UpToDate {
                    current_version: guard.current_version.clone(),
                })
            }
            Err(err) => {
                let message = err.to_string();
                guard.status = UpdateStatus::Error {
                    current_version: guard.current_version.clone(),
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
            UpdateStatus::Available { info } => {
                Ok(UpdateCheckResult::Available { info: info.clone() })
            }
            UpdateStatus::UpToDate { current_version } => Ok(UpdateCheckResult::UpToDate {
                current_version: current_version.clone(),
            }),
            UpdateStatus::Error { message, .. } => Err(AppError::Other(message.clone())),
            _ => Ok(UpdateCheckResult::UpToDate {
                current_version: guard.current_version.clone(),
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
            info: info.clone(),
            downloaded: 0,
            total: None,
        };
        Ok((info, handle))
    }

    async fn set_progress(&self, info: &UpdateInfo, progress: &UpdateProgress) {
        let mut guard = self.inner.lock().await;
        guard.status = match progress {
            UpdateProgress::Downloading { downloaded, total } => UpdateStatus::Downloading {
                info: info.clone(),
                downloaded: *downloaded,
                total: *total,
            },
            UpdateProgress::Verifying => UpdateStatus::Verifying { info: info.clone() },
            UpdateProgress::Installing => UpdateStatus::Installing { info: info.clone() },
        };
    }

    async fn fail_install(&self, handle: PlatformHandle, info: UpdateInfo, err: &AppError) {
        let mut guard = self.inner.lock().await;
        guard.installing = false;
        guard.pending = Some(handle);
        guard.pending_info = Some(info.clone());
        guard.status = UpdateStatus::Error {
            current_version: guard.current_version.clone(),
            info: Some(info),
            message: err.to_string(),
        };
    }
}

enum CheckTicket {
    Leader(watch::Sender<bool>),
    Busy,
}

#[must_use]
pub fn release_url(version: &str) -> String {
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
        Ok(CheckTicket::Leader(done_tx)) => {
            #[cfg(desktop)]
            let outcome = desktop::check(app).await;
            #[cfg(mobile)]
            let outcome = mobile::check(app).await;
            state.finish_check(done_tx, outcome).await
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
pub async fn download(
    state: &UpdaterState,
    progress: &Channel<UpdateProgress>,
) -> AppResult<VerifiedPackage> {
    let (info, handle) = state.begin_download().await?;
    #[cfg(desktop)]
    let outcome = desktop::download(&handle, |stage| {
        let _ = progress.send(stage.clone());
    })
    .await;
    #[cfg(mobile)]
    let outcome = mobile::download(&handle, |stage| {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_release_url_without_duplicate_prefix() {
        assert_eq!(
            release_url("0.2.0"),
            "https://github.com/peter2500zz/cdapp/releases/tag/v0.2.0"
        );
        assert_eq!(
            release_url("v0.2.0"),
            "https://github.com/peter2500zz/cdapp/releases/tag/v0.2.0"
        );
        assert_eq!(release_url(""), RELEASES_URL);
    }

    #[test]
    fn formats_iso_date() {
        assert_eq!(format_date(2026, 12, 3), "2026-12-03");
    }

    #[tokio::test]
    async fn status_starts_idle_and_blocks_download_without_pending_update() {
        let state = UpdaterState::new("0.1.0".into());
        assert_eq!(
            state.status().await,
            UpdateStatus::Idle {
                current_version: "0.1.0".into()
            }
        );
        assert!(state.begin_download().await.is_err());
    }

    #[tokio::test]
    async fn check_records_up_to_date_and_error_states() {
        let state = UpdaterState::new("0.1.0".into());
        let Ok(CheckTicket::Leader(tx)) = state.begin_check().await else {
            panic!("expected leader ticket");
        };
        assert_eq!(
            state.status().await,
            UpdateStatus::Checking {
                current_version: "0.1.0".into()
            }
        );
        let up = state.finish_check(tx, Ok(None)).await.unwrap();
        assert_eq!(
            up,
            UpdateCheckResult::UpToDate {
                current_version: "0.1.0".into()
            }
        );
        assert_eq!(
            state.status().await,
            UpdateStatus::UpToDate {
                current_version: "0.1.0".into()
            }
        );

        let Ok(CheckTicket::Leader(tx)) = state.begin_check().await else {
            panic!("expected leader ticket");
        };
        let err = state
            .finish_check(tx, Err(AppError::Other("检查更新失败".into())))
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "检查更新失败");
        assert_eq!(
            state.status().await,
            UpdateStatus::Error {
                current_version: "0.1.0".into(),
                info: None,
                message: "检查更新失败".into(),
            }
        );
    }

    #[tokio::test]
    async fn concurrent_check_waits_for_inflight_leader() {
        let state = std::sync::Arc::new(UpdaterState::new("0.1.0".into()));
        let Ok(CheckTicket::Leader(tx)) = state.begin_check().await else {
            panic!("expected leader ticket");
        };
        let mut done_rx = state.begin_check().await.err().unwrap();
        let state_bg = std::sync::Arc::clone(&state);
        let handle = tokio::spawn(async move {
            let _ = done_rx.wait_for(|done| *done).await;
            state_bg.snapshot_after_wait().await
        });
        let _ = state.finish_check(tx, Ok(None)).await.unwrap();
        let outcome = handle.await.unwrap().unwrap();
        assert_eq!(
            outcome,
            UpdateCheckResult::UpToDate {
                current_version: "0.1.0".into()
            }
        );
    }
}
