use std::sync::Arc;

use tokio::sync::oneshot;

use super::super::bridge::Vendor;
use super::super::signaling::ShareSignaling;
use super::pacing::fetch_watch_token;
use super::{Request, Session, WatchState};
use crate::error::{AppError, AppResult};

#[derive(Default)]
struct MockWatchSignaling {
    calls: std::sync::Mutex<Vec<String>>,
    start_error: Option<String>,
}

#[async_trait::async_trait]
impl ShareSignaling for MockWatchSignaling {
    async fn start_live(
        &self,
        _channel_id: &str,
        _user_id: &str,
        _tier: super::super::signaling::Tier,
        _vendor: Vendor,
    ) -> AppResult<super::super::signaling::LiveGrant> {
        Err(AppError::Other("unused".into()))
    }

    async fn update_live(
        &self,
        _channel_id: &str,
        _user_id: &str,
        _tier: super::super::signaling::Tier,
    ) -> AppResult<super::super::signaling::LiveEncoding> {
        Err(AppError::Other("unused".into()))
    }

    async fn refresh_live(
        &self,
        _channel_id: &str,
        _vendor: Vendor,
    ) -> AppResult<super::super::signaling::RoomCredentials> {
        Err(AppError::Other("unused".into()))
    }

    async fn start_watch(
        &self,
        channel_id: &str,
        liver: &str,
    ) -> AppResult<super::super::signaling::WatchGrant> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("watch:{channel_id}:{liver}"));
        if let Some(msg) = &self.start_error {
            return Err(AppError::Other(msg.clone()));
        }
        Ok(super::super::signaling::WatchGrant {
            vendor: Vendor::Agora,
            credentials: super::super::signaling::RoomCredentials {
                app_id: "app".into(),
                channel_name: "room".into(),
                token: "watch-tok".into(),
            },
            rtc_user_id: None,
            rtc_liver: None,
        })
    }

    async fn refresh_watch(
        &self,
        channel_id: &str,
        liver: &str,
    ) -> AppResult<super::super::signaling::RoomCredentials> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("refresh_watch:{channel_id}:{liver}"));
        Ok(super::super::signaling::RoomCredentials {
            app_id: "app".into(),
            channel_name: "room".into(),
            token: "watch-renewed".into(),
        })
    }
}

#[tokio::test]
async fn watch_session_uses_signaling_and_refreshes_token() {
    let sig = Arc::new(MockWatchSignaling {
        calls: std::sync::Mutex::new(Vec::new()),
        start_error: Some("房间未开播".into()),
    });
    let req = Request {
        channel_id: "ch-2".into(),
        user_id: "u-1".into(),
        liver: "u-9".into(),
        volume: 80,
    };
    assert_eq!(
        fetch_watch_token(sig.as_ref(), &req).await.unwrap(),
        "watch-renewed"
    );
    let (done_tx, done_rx) = oneshot::channel();
    let done_tx = std::sync::Mutex::new(Some(done_tx));
    let (_, rebuilt) = tokio::sync::watch::channel((0u64, false));
    let session = Session::start(
        sig.clone(),
        req,
        1,
        Arc::new(move |s| {
            if let WatchState::Ended { message } = s
                && let Some(tx) = done_tx.lock().unwrap().take()
            {
                let _ = tx.send(message);
            }
        }),
        Box::new(|_| Ok(())),
        Box::pin(std::future::pending()),
        rebuilt,
    );
    let ended = done_rx.await.unwrap();
    session.stop().await;
    assert_eq!(
        *sig.calls.lock().unwrap(),
        vec![
            "refresh_watch:ch-2:u-9".to_owned(),
            "watch:ch-2:u-9".to_owned(),
        ]
    );
    assert_eq!(ended.as_deref(), Some("房间未开播"));
}

#[tokio::test]
async fn own_watch_skips_remote_signaling_when_not_sharing() {
    let _guard = super::super::push::LIVE_VENDOR_TEST_LOCK.lock().await;
    let sig = Arc::new(MockWatchSignaling::default());
    let (done_tx, done_rx) = oneshot::channel();
    let done_tx = std::sync::Mutex::new(Some(done_tx));
    let (_, rebuilt) = tokio::sync::watch::channel((0u64, false));
    let session = Session::start(
        sig.clone(),
        Request {
            channel_id: "ch-2".into(),
            user_id: "u-1".into(),
            liver: "u-1".into(),
            volume: 100,
        },
        1,
        Arc::new(move |s| {
            if let WatchState::Ended { message } = s
                && let Some(tx) = done_tx.lock().unwrap().take()
            {
                let _ = tx.send(message);
            }
        }),
        Box::new(|_| Ok(())),
        Box::pin(std::future::pending()),
        rebuilt,
    );
    let ended = done_rx.await.unwrap();
    session.stop().await;
    assert!(sig.calls.lock().unwrap().is_empty());
    assert_eq!(ended.as_deref(), Some("没有在屏幕共享"));
}

fn watch_request() -> Request {
    Request {
        channel_id: "room".into(),
        user_id: "11".into(),
        liver: "22".into(),
        volume: 80,
    }
}

fn player_channel() -> (
    super::player::Player,
    tokio::sync::mpsc::UnboundedReceiver<super::PlayerCommand>,
) {
    let (send, rx) = tokio::sync::mpsc::unbounded_channel();
    (
        super::player::Player {
            generation: 3,
            send: Box::new(move |command| send.send(command).is_ok()),
            closed: true,
        },
        rx,
    )
}

#[tokio::test(start_paused = true)]
async fn player_refreshes_and_clears_room_before_native_fallback() {
    use super::{Control, PlayerCommand, PlayerEvent, StateSink};
    use std::sync::atomic::AtomicU16;
    let sig: Arc<dyn ShareSignaling> = Arc::new(MockWatchSignaling::default());
    let req = watch_request();
    let mut grant = sig.start_watch(&req.channel_id, &req.liver).await.unwrap();
    grant.vendor = Vendor::Volc;
    grant.rtc_user_id = Some("111".into());
    grant.rtc_liver = Some("222".into());
    let (mut player, mut commands) = player_channel();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (send, mut states) = tokio::sync::mpsc::unbounded_channel();
    let state: StateSink = Arc::new(move |s| send.send(s).unwrap());
    let volume = Arc::new(AtomicU16::new(70));
    tx.send(Control::Volume).unwrap();
    for event in [
        PlayerEvent::Peer {
            uid: "222".into(),
            joined: true,
        },
        PlayerEvent::Peer {
            uid: "x".into(),
            joined: true,
        },
        PlayerEvent::Peer {
            uid: "333".into(),
            joined: true,
        },
        PlayerEvent::Joined,
        PlayerEvent::Playing,
        PlayerEvent::Expiring,
        PlayerEvent::Paused { paused: true },
        PlayerEvent::Failed,
        PlayerEvent::Closed,
    ] {
        tx.send(Control::Player(event)).unwrap();
    }
    player
        .receive(
            &req,
            &mut grant,
            &state,
            &volume,
            &mut rx,
            &sig,
            &mut crate::diag::Operation::start("观看测试", "准备"),
        )
        .await
        .unwrap();
    drop(player);
    assert_eq!(grant.credentials.token, "watch-renewed");
    assert!(
        matches!(commands.try_recv(),Ok(PlayerCommand::Open{generation:3,uid,liver,volume:70,..}) if uid=="111" && liver=="222")
    );
    assert!(matches!(
        commands.try_recv(),
        Ok(PlayerCommand::Volume { volume: 70 })
    ));
    assert!(
        matches!(commands.try_recv(),Ok(PlayerCommand::Token{token}) if token=="watch-renewed")
    );
    assert!(matches!(commands.try_recv(), Ok(PlayerCommand::Close)));
    assert!(commands.is_empty());
    assert!(matches!(states.try_recv(), Ok(WatchState::Waiting)));
    let WatchState::Viewers { viewers, .. } = states.try_recv().unwrap() else {
        panic!()
    };
    let mut ids: Vec<_> = viewers.iter().map(|v| v.id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(ids, ["111", "333"]);
    assert!(matches!(states.try_recv(), Ok(WatchState::Playing)));
    assert!(matches!(
        states.try_recv(),
        Ok(WatchState::Paused { paused: true })
    ));
    assert!(matches!(
        states.try_recv(),
        Ok(WatchState::Paused { paused: false })
    ));
    assert!(matches!(states.try_recv(),Ok(WatchState::Viewers{viewers,..}) if viewers.is_empty()));
    assert!(matches!(states.try_recv(), Ok(WatchState::Waiting)));
}

#[tokio::test(start_paused = true)]
async fn player_startup_timeout_bounds_fallback_and_closes_once() {
    use super::{PlayerCommand, StateSink};
    let sig: Arc<dyn ShareSignaling> = Arc::new(MockWatchSignaling::default());
    let req = watch_request();
    let mut grant = sig.start_watch(&req.channel_id, &req.liver).await.unwrap();
    grant.vendor = Vendor::Volc;
    let (mut player, mut commands) = player_channel();
    let (_tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let state: StateSink = Arc::new(|_| {});
    let now = tokio::time::Instant::now();
    player
        .receive(
            &req,
            &mut grant,
            &state,
            &Arc::default(),
            &mut rx,
            &sig,
            &mut crate::diag::Operation::start("观看测试", "准备"),
        )
        .await
        .unwrap();
    drop(player);
    assert_eq!(now.elapsed(), std::time::Duration::from_secs(9));
    assert!(
        matches!(commands.try_recv(),Ok(PlayerCommand::Open{uid,liver,..}) if uid=="11" && liver=="22")
    );
    assert!(matches!(commands.try_recv(), Ok(PlayerCommand::Close)));
    assert!(commands.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_paused_share_can_republish_after_the_startup_deadline() {
    use super::{Control, PlayerCommand, PlayerEvent, StateSink};
    use std::time::Duration;
    let sig: Arc<dyn ShareSignaling> = Arc::new(MockWatchSignaling::default());
    let req = watch_request();
    let mut grant = sig.start_watch(&req.channel_id, &req.liver).await.unwrap();
    grant.vendor = Vendor::Volc;
    let (mut player, mut commands) = player_channel();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (send, mut states) = tokio::sync::mpsc::unbounded_channel();
    let state: StateSink = Arc::new(move |s| send.send(s).unwrap());
    let play = async {
        player
            .receive(
                &req,
                &mut grant,
                &state,
                &Arc::default(),
                &mut rx,
                &sig,
                &mut crate::diag::Operation::start("观看测试", "准备"),
            )
            .await
            .unwrap();
    };
    let user = async {
        let emit = |event| tx.send(Control::Player(event)).unwrap();
        assert!(matches!(
            commands.recv().await,
            Some(PlayerCommand::Open { .. })
        ));
        emit(PlayerEvent::Playing);
        emit(PlayerEvent::Waiting);
        emit(PlayerEvent::Paused { paused: true });
        tokio::time::sleep(Duration::from_secs(20)).await;
        assert!(commands.is_empty());
        emit(PlayerEvent::Paused { paused: false });
        tokio::time::sleep(Duration::from_secs(3)).await;
        emit(PlayerEvent::Playing);
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert!(commands.is_empty());
        emit(PlayerEvent::Failed);
        assert!(matches!(commands.recv().await, Some(PlayerCommand::Close)));
        emit(PlayerEvent::Closed);
    };
    tokio::join!(play, user);
    drop(state);
    let mut shown = 0;
    while let Ok(s) = states.try_recv() {
        if matches!(s, WatchState::Playing) {
            shown += 1;
        }
    }
    assert_eq!(shown, 2);
}

#[tokio::test]
async fn user_closing_the_player_does_not_rejoin_with_the_native_sdk() {
    use super::{Control, PlayerCommand, PlayerEvent, StateSink};
    let sig: Arc<dyn ShareSignaling> = Arc::new(MockWatchSignaling::default());
    let req = watch_request();
    let mut grant = sig.start_watch(&req.channel_id, &req.liver).await.unwrap();
    grant.vendor = Vendor::Volc;
    let (mut player, mut commands) = player_channel();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let state: StateSink = Arc::new(|_| {});
    tx.send(Control::Player(PlayerEvent::Playing)).unwrap();
    tx.send(Control::Player(PlayerEvent::Closed)).unwrap();
    let result = player
        .receive(
            &req,
            &mut grant,
            &state,
            &Arc::default(),
            &mut rx,
            &sig,
            &mut crate::diag::Operation::start("观看测试", "准备"),
        )
        .await;
    drop(player);
    assert!(matches!(result, Err(AppError::Cancelled)));
    assert!(matches!(
        commands.try_recv(),
        Ok(PlayerCommand::Open { .. })
    ));
    assert!(commands.is_empty());
}
