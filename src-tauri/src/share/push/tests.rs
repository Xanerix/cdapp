use std::time::Duration;

use tokio::sync::oneshot;

use super::super::bridge::{EncoderStats, Event, Vendor};
use super::super::signaling::{LiveEncoding, Simulcast, ViewerInfo};
use super::driver::{Push, RoomAction, keep_early_event, release, room_action};
use super::recovery::{
    LIVE_VENDOR_TEST_LOCK, MAX_RESUMES, REBUILD_GRACE, Resumes, Voice, clear_live_vendor,
    set_live_vendor, until_voice_ends,
};
use super::{ShareEvent, VoiceEnded, live_vendor};
use crate::error::{AppError, AppResult};

#[test]
fn codec_changes_only_reconfigure_the_main_stream_when_the_limit_changes() {
    let encoding = LiveEncoding {
        max_bitrate: 5_950_000,
        max_bitrate_h265: Some(4_760_000),
        simulcast: Simulcast::Auto {
            resolution: 720,
            frame_rate: 60,
            bitrate: 4_250_000,
        },
    };
    let mut push = Push {
        encoding,
        ..Push::default()
    };
    assert_eq!(push.change_codec(false), None);
    let hevc = push.change_codec(true).unwrap();
    assert_eq!(hevc.bitrate(push.hevc), 4_760_000);
    assert_eq!(hevc.simulcast, Simulcast::SdkDefault);
    assert_eq!(push.encoding, encoding);
    assert_eq!(push.change_codec(true), None);
    let original = push.change_codec(false).unwrap();
    assert_eq!(original.bitrate(push.hevc), 5_950_000);
    assert_eq!(push.encoding, encoding);
}

#[test]
fn codec_is_remembered_for_later_tiers_even_without_a_separate_limit() {
    let mut push = Push::default();
    push.encoding.max_bitrate = 4_250_000;
    assert_eq!(push.change_codec(true), None);
    assert_eq!(push.encoding.bitrate(push.hevc), 4_250_000);
    push.encoding.max_bitrate_h265 = Some(3_400_000);
    assert_eq!(push.encoding.bitrate(push.hevc), 3_400_000);
    assert_eq!(push.change_codec(true), None);
}

#[tokio::test]
async fn encoder_reports_are_limited_and_a_failed_bitrate_update_is_nonfatal() {
    let mut push = Push::default();
    push.encoding.max_bitrate = 5_950_000;
    push.encoding.max_bitrate_h265 = Some(4_760_000);
    let mut stats = EncoderStats {
        hevc: Some(true),
        loss_percent: 0,
        encoded_fps: 60,
        sent_fps: 60,
    };
    push.encoder_stats(60, stats).await;
    assert!(push.hevc);
    assert!(push.last_report.is_none());
    let baseline = push.last_baseline.unwrap();
    push.encoder_stats(60, stats).await;
    assert_eq!(push.last_baseline, Some(baseline));
    stats.sent_fps = 30;
    push.encoder_stats(60, stats).await;
    let reported = push.last_report.unwrap();
    stats.loss_percent = 2;
    stats.sent_fps = 60;
    push.encoder_stats(60, stats).await;
    assert_eq!(push.last_report, Some(reported));
    stats.loss_percent = 0;
    push.encoder_stats(60, stats).await;
    assert!(push.last_baseline.unwrap() >= reported);
    stats.loss_percent = 2;
    push.last_report = reported.checked_sub(Duration::from_secs(31));
    push.encoder_stats(60, stats).await;
    assert!(push.last_report.unwrap() >= reported);
}

#[tokio::test]
async fn zero_output_is_logged_without_changing_the_codec_or_hiding_recovery() {
    let mut push = Push {
        hevc: true,
        ..Push::default()
    };
    let mut stats = EncoderStats {
        hevc: None,
        loss_percent: 0,
        encoded_fps: 0,
        sent_fps: 0,
    };
    push.encoder_stats(60, stats).await;
    assert!(push.hevc);
    assert!(push.last_report.is_some());
    assert!(push.last_baseline.is_none());
    stats.encoded_fps = 60;
    stats.sent_fps = 60;
    push.encoder_stats(60, stats).await;
    assert!(push.last_baseline.is_some());
    assert!(push.hevc);
}

#[test]
fn events_use_camel_case_fields() {
    let v = serde_json::to_value(ShareEvent::Tier {
        resolution: 1080,
        frame_rate: 60,
        width: 1920,
        height: 1080,
    })
    .unwrap();
    assert_eq!(v["kind"], "tier");
    assert_eq!(v["frameRate"], 60);
    let v = serde_json::to_value(ShareEvent::Live {
        width: 1280,
        height: 720,
        watchable: true,
    })
    .unwrap();
    assert_eq!(v["kind"], "live");
    assert_eq!(v["watchable"], true);
    let v = serde_json::to_value(ShareEvent::Viewers {
        viewers: vec![
            ViewerInfo {
                id: "u1".into(),
                name: Some("甲".into()),
                avatar: None,
            },
            ViewerInfo {
                id: "u2".into(),
                name: None,
                avatar: Some("https://a.test/2.png".into()),
            },
        ],
        limit: Some(20),
    })
    .unwrap();
    assert_eq!(v["kind"], "viewers");
    assert_eq!(v["limit"], 20);
    assert_eq!(v["viewers"][0]["id"], "u1");
    assert_eq!(v["viewers"][0]["name"], "甲");
    assert!(v["viewers"][0].get("avatar").is_none());
    assert_eq!(v["viewers"][1]["avatar"], "https://a.test/2.png");
}

#[test]
fn keeps_early_peer_and_datastream_events_during_begin() {
    assert_eq!(
        keep_early_event(Event::PeerJoined("42".into())),
        Some(Event::PeerJoined("42".into()))
    );
    assert_eq!(
        keep_early_event(Event::PeerLeft("42".into())),
        Some(Event::PeerLeft("42".into()))
    );
    assert_eq!(
        keep_early_event(Event::DataStream {
            uid: 7,
            data: vec![1, 2, 3]
        }),
        Some(Event::DataStream {
            uid: 7,
            data: vec![1, 2, 3]
        })
    );
    assert_eq!(
        keep_early_event(Event::Stats {
            kbps: 100,
            fps: 30,
            width: 1280,
            height: 720
        }),
        None
    );
    assert_eq!(keep_early_event(Event::TokenWillExpire), None);
}

fn fused(f: impl std::future::Future<Output = ()> + Send + 'static) -> Voice {
    use futures_util::FutureExt;
    let v: VoiceEnded = Box::pin(f);
    v.fuse()
}

#[tokio::test]
async fn startup_ends_when_voice_ends() {
    let mut voice = fused(tokio::time::sleep(std::time::Duration::from_millis(20)));
    let t = std::time::Instant::now();
    let r = until_voice_ends(&mut voice, std::future::pending::<AppResult<()>>()).await;
    assert!(t.elapsed() < std::time::Duration::from_secs(1));
    assert_eq!(r.unwrap_err().to_string(), "已退出语音频道");
    let mut voice = fused(std::future::pending());
    assert_eq!(
        until_voice_ends(&mut voice, async { Ok(7) }).await.unwrap(),
        7
    );
}

fn broken() -> AppError {
    AppError::Other("分享连接已断开：-10003".into())
}

#[tokio::test(start_paused = true)]
async fn voice_ended_after_rebuild_ends_share() {
    let (tx, mut rebuilt) = tokio::sync::watch::channel((0u64, false));
    let mut resumes = Resumes::new(&mut rebuilt);
    tx.send((1, false)).unwrap();
    let mut voice = fused(async {});
    let (_stop_tx, mut stop) = oneshot::channel();
    let r = until_voice_ends(&mut voice, std::future::pending::<AppResult<()>>()).await;
    let e = r.unwrap_err();
    let r = resumes
        .recover(e, &mut rebuilt, &mut voice, &mut stop, |_, _| {
            panic!("不应恢复")
        })
        .await;
    assert_eq!(r.unwrap_err().to_string(), "已退出语音频道");
}

#[tokio::test(start_paused = true)]
async fn voice_ending_during_grace_ends_share() {
    let (_tx, mut rebuilt) = tokio::sync::watch::channel((0u64, false));
    let mut resumes = Resumes::new(&mut rebuilt);
    let mut voice = fused(tokio::time::sleep(Duration::from_secs(1)));
    let (_stop_tx, mut stop) = oneshot::channel();
    let r = resumes
        .recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, _| {
            panic!("不应恢复")
        })
        .await;
    assert_eq!(r.unwrap_err().to_string(), "已退出语音频道");
}

#[tokio::test(start_paused = true)]
async fn stop_during_grace_returns_at_once() {
    let (_tx, mut rebuilt) = tokio::sync::watch::channel((0u64, false));
    let mut resumes = Resumes::new(&mut rebuilt);
    let mut voice = fused(std::future::pending());
    let (stop_tx, mut stop) = oneshot::channel();
    let t = tokio::time::Instant::now();
    let r = tokio::join!(
        resumes.recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, _| {
            panic!("不应恢复")
        }),
        async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            stop_tx.send(()).unwrap();
        }
    )
    .0;
    assert!(!r.unwrap());
    assert!(t.elapsed() < REBUILD_GRACE);
}

#[tokio::test(start_paused = true)]
async fn plain_error_ends_after_grace() {
    let (_tx, mut rebuilt) = tokio::sync::watch::channel((0u64, false));
    let mut resumes = Resumes::new(&mut rebuilt);
    let mut voice = fused(std::future::pending());
    let (_stop_tx, mut stop) = oneshot::channel();
    let t = tokio::time::Instant::now();
    let r = resumes
        .recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, _| {
            panic!("不应恢复")
        })
        .await;
    assert_eq!(r.unwrap_err().to_string(), broken().to_string());
    assert!(t.elapsed() >= REBUILD_GRACE);
}

#[tokio::test(start_paused = true)]
async fn plain_error_after_quiet_rebuild_is_not_resumed() {
    let (tx, mut rebuilt) = tokio::sync::watch::channel((0u64, false));
    let mut resumes = Resumes::new(&mut rebuilt);
    tx.send((0, true)).unwrap();
    resumes.sync(&mut rebuilt);
    assert_eq!(resumes.seen, 0);
    tx.send((1, false)).unwrap();
    resumes.sync(&mut rebuilt);
    assert_eq!(resumes.seen, 1);
    let mut voice = fused(std::future::pending());
    let (_stop_tx, mut stop) = oneshot::channel();
    let t = tokio::time::Instant::now();
    let r = resumes
        .recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, _| {
            panic!("不应恢复")
        })
        .await;
    assert_eq!(r.unwrap_err().to_string(), broken().to_string());
    assert!(t.elapsed() >= REBUILD_GRACE);
}

#[tokio::test(start_paused = true)]
async fn resumes_after_rebuild() {
    let (tx, mut rebuilt) = tokio::sync::watch::channel((0u64, false));
    let mut resumes = Resumes::new(&mut rebuilt);
    let mut voice = fused(std::future::pending());
    let (_stop_tx, mut stop) = oneshot::channel();
    let mut notified = 0;
    tx.send((0, true)).unwrap();
    let r = tokio::join!(
        resumes.recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, n| {
            notified = n;
        }),
        async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            tx.send((1, false)).unwrap();
        }
    )
    .0;
    assert!(r.unwrap());
    assert_eq!(notified, 1);
    assert_eq!(resumes.seen, 1);
    for n in 2..=MAX_RESUMES {
        tx.send((u64::from(n), false)).unwrap();
        let r = resumes
            .recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, _| {})
            .await;
        assert!(r.unwrap());
        assert_eq!(resumes.count, n);
    }
    tx.send((9, false)).unwrap();
    let r = resumes
        .recover(broken(), &mut rebuilt, &mut voice, &mut stop, |_, _| {})
        .await;
    assert_eq!(r.unwrap_err().to_string(), broken().to_string());
}

#[test]
fn release_clears_only_its_own_vendor_when_native_call_owns_live() {
    let _guard = LIVE_VENDOR_TEST_LOCK.blocking_lock();
    let owner = set_live_vendor(Some(Vendor::Agora));
    let mut unrelated = Push::default();
    release(&mut unrelated);
    assert_eq!(live_vendor(), Some(Vendor::Agora));
    let mut push = Push {
        owner: Some(owner),
        ..Push::default()
    };
    release(&mut push);
    assert_eq!(live_vendor(), None);
    let owner = set_live_vendor(Some(Vendor::Agora));
    let next = set_live_vendor(Some(Vendor::Volc));
    let mut old = Push {
        owner: Some(owner),
        ..Push::default()
    };
    release(&mut old);
    assert_eq!(live_vendor(), Some(Vendor::Volc));
    clear_live_vendor(next);
}

#[test]
fn classifies_room_codes() {
    assert_eq!(room_action(0), RoomAction::Ignore);
    assert_eq!(room_action(1), RoomAction::Ignore);
    assert_eq!(room_action(-1000), RoomAction::Renew);
    assert_eq!(room_action(-1010), RoomAction::Renew);
    assert_eq!(room_action(-10008), RoomAction::Renew);
    assert_eq!(room_action(-10009), RoomAction::Renew);
    for code in [-1004, -1006, -1009, -1011, -1084, -10003] {
        assert_eq!(room_action(code), RoomAction::End, "{code}");
    }
}

struct DelayedViewerSignaling {
    gate: tokio::sync::Notify,
}

#[async_trait::async_trait]
impl super::super::signaling::ShareSignaling for DelayedViewerSignaling {
    async fn start_live(
        &self,
        _: &str,
        _: &str,
        _: super::super::signaling::Tier,
        _: Vendor,
    ) -> AppResult<super::super::signaling::LiveGrant> {
        Err(AppError::Other("unused".into()))
    }

    async fn update_live(
        &self,
        _: &str,
        _: &str,
        _: super::super::signaling::Tier,
    ) -> AppResult<super::super::signaling::LiveEncoding> {
        Err(AppError::Other("unused".into()))
    }

    async fn refresh_live(
        &self,
        _: &str,
        _: Vendor,
    ) -> AppResult<super::super::signaling::RoomCredentials> {
        Err(AppError::Other("unused".into()))
    }

    async fn start_watch(
        &self,
        _: &str,
        _: &str,
    ) -> AppResult<super::super::signaling::WatchGrant> {
        Err(AppError::Other("unused".into()))
    }

    async fn refresh_watch(
        &self,
        _: &str,
        _: &str,
    ) -> AppResult<super::super::signaling::RoomCredentials> {
        Err(AppError::Other("unused".into()))
    }

    fn cached_viewers(&self, ids: &[String]) -> (Vec<ViewerInfo>, bool) {
        let snap = ids
            .iter()
            .map(|id| ViewerInfo {
                id: id.clone(),
                name: None,
                avatar: None,
            })
            .collect();
        (snap, !ids.is_empty())
    }

    async fn resolve_viewers(&self, ids: &[String]) -> Vec<ViewerInfo> {
        if ids.iter().any(|id| id == "slow") {
            self.gate.notified().await;
        }
        ids.iter()
            .map(|id| ViewerInfo {
                id: format!("uid-{id}"),
                name: Some(format!("用户-{id}")),
                avatar: None,
            })
            .collect()
    }
}

#[tokio::test]
async fn viewer_resolver_emits_cached_immediately_and_drops_stale_seq() {
    let sig_raw = std::sync::Arc::new(DelayedViewerSignaling {
        gate: tokio::sync::Notify::new(),
    });
    let sig: std::sync::Arc<dyn super::super::signaling::ShareSignaling> = sig_raw.clone();
    let mut resolver = super::super::viewers::ViewerResolver::default();

    let snap1 = resolver.emit(&sig, &["slow".into()], Some(3));
    assert_eq!(snap1.len(), 1);
    assert_eq!(snap1[0].id, "slow");
    assert_eq!(snap1[0].name, None);

    let snap2 = resolver.emit(&sig, &["fast".into()], Some(5));
    assert_eq!(snap2.len(), 1);
    assert_eq!(snap2[0].id, "fast");

    let (list, limit) = tokio::time::timeout(Duration::from_secs(1), resolver.next())
        .await
        .unwrap();
    assert_eq!(limit, Some(5));
    assert_eq!(list[0].id, "uid-fast");
    assert_eq!(list[0].name.as_deref(), Some("用户-fast"));

    sig_raw.gate.notify_waiters();
    tokio::task::yield_now().await;
    assert!(
        tokio::time::timeout(Duration::from_millis(50), resolver.next())
            .await
            .is_err()
    );
}
