use super::*;

#[test]
fn formats_release_url_by_channel() {
    assert_eq!(
        release_url(UpdateChannel::Stable, "0.2.0"),
        "https://github.com/peter2500zz/cdapp/releases/tag/v0.2.0"
    );
    assert_eq!(
        release_url(UpdateChannel::Stable, "v0.2.0"),
        "https://github.com/peter2500zz/cdapp/releases/tag/v0.2.0"
    );
    assert_eq!(release_url(UpdateChannel::Stable, ""), RELEASES_URL);
    assert_eq!(
        release_url(UpdateChannel::Nightly, "0.1.1-nightly.20261230.12"),
        "https://github.com/peter2500zz/cdapp/releases/tag/nightly"
    );
}

#[test]
fn formats_iso_date() {
    assert_eq!(format_date(2026, 12, 3), "2026-12-03");
}

#[tokio::test]
async fn status_starts_idle_and_blocks_download_without_pending_update() {
    let state = UpdaterState::with_channel("0.1.0".into(), UpdateChannel::Stable);
    assert_eq!(
        state.status().await,
        UpdateStatus::Idle {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Stable,
        }
    );
    assert!(state.begin_download().await.is_err());
}

#[tokio::test]
async fn check_records_up_to_date_and_error_states() {
    let state = UpdaterState::with_channel("0.1.0".into(), UpdateChannel::Stable);
    let Ok(CheckTicket::Leader {
        done_tx: tx,
        generation,
        ..
    }) = state.begin_check().await
    else {
        panic!("expected leader ticket");
    };
    assert_eq!(
        state.status().await,
        UpdateStatus::Checking {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Stable,
        }
    );
    let up = state.finish_check(tx, generation, Ok(None)).await.unwrap();
    assert_eq!(
        up,
        UpdateCheckResult::UpToDate {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Stable,
        }
    );
    assert_eq!(
        state.status().await,
        UpdateStatus::UpToDate {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Stable,
        }
    );

    let Ok(CheckTicket::Leader {
        done_tx: tx,
        generation,
        ..
    }) = state.begin_check().await
    else {
        panic!("expected leader ticket");
    };
    let err = state
        .finish_check(tx, generation, Err(AppError::Other("检查更新失败".into())))
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "检查更新失败");
    assert_eq!(
        state.status().await,
        UpdateStatus::Error {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Stable,
            info: None,
            message: "检查更新失败".into(),
        }
    );
}

#[tokio::test]
async fn channel_switch_invalidates_inflight_check() {
    let state = UpdaterState::with_channel("0.1.0".into(), UpdateChannel::Stable);
    let Ok(CheckTicket::Leader {
        done_tx: tx,
        generation,
        ..
    }) = state.begin_check().await
    else {
        panic!("expected leader ticket");
    };
    {
        let mut guard = state.inner.lock().await;
        UpdaterState::apply_channel_locked(&mut guard, UpdateChannel::Nightly);
    }
    let err = state
        .finish_check(tx, generation, Ok(None))
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "更新渠道已切换");
    assert_eq!(
        state.status().await,
        UpdateStatus::Idle {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Nightly,
        }
    );
}

#[tokio::test]
async fn concurrent_check_waits_for_inflight_leader() {
    let state = std::sync::Arc::new(UpdaterState::with_channel(
        "0.1.0".into(),
        UpdateChannel::Stable,
    ));
    let Ok(CheckTicket::Leader {
        done_tx: tx,
        generation,
        ..
    }) = state.begin_check().await
    else {
        panic!("expected leader ticket");
    };
    let mut done_rx = state.begin_check().await.err().unwrap();
    let state_bg = std::sync::Arc::clone(&state);
    let handle = tokio::spawn(async move {
        let _ = done_rx.wait_for(|done| *done).await;
        state_bg.snapshot_after_wait().await
    });
    let _ = state.finish_check(tx, generation, Ok(None)).await.unwrap();
    let outcome = handle.await.unwrap().unwrap();
    assert_eq!(
        outcome,
        UpdateCheckResult::UpToDate {
            current_version: "0.1.0".into(),
            channel: UpdateChannel::Stable,
        }
    );
}
