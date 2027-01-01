use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::super::signaling::{ShareSignaling, WatchGrant};
use super::super::viewers::{PeerTracker, ViewerResolver};
use super::pacing::{REFRESH_EVERY, fetch_watch_token};
use super::viewers::emit_watch_viewers;
use super::{Control, Request, StateSink, Volume, WatchState};
use crate::error::{AppError, AppResult};

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum PlayerCommand {
    Open {
        generation: u64,
        app_id: String,
        room: String,
        uid: String,
        liver: String,
        token: String,
        volume: u16,
    },
    Volume {
        volume: u16,
    },
    Token {
        token: String,
    },
    Close,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum PlayerEvent {
    Joined,
    Waiting,
    Playing,
    Paused {
        paused: bool,
    },
    Peer {
        uid: String,
        joined: bool,
    },
    Stats {
        kbps: i32,
        width: i32,
        height: i32,
        stalls: i32,
    },
    Expiring,
    Failed,
    Closed,
}

pub(crate) type PlayerSink = Box<dyn Fn(PlayerCommand) -> bool + Send + Sync>;

pub(super) struct Player {
    pub generation: u64,
    pub send: PlayerSink,
    pub closed: bool,
}

const STARTUP: Duration = Duration::from_secs(7);

struct Playback {
    playing: bool,
    paused: bool,
    deadline: Instant,
}

impl Playback {
    fn waiting() -> Self {
        Self {
            playing: false,
            paused: false,
            deadline: Instant::now() + STARTUP,
        }
    }

    fn wait(&mut self, state: &StateSink, op: &mut crate::diag::Operation, joined: bool) {
        if joined && self.playing {
            op.step("等待网页播放器恢复");
        }
        self.playing = false;
        self.deadline = Instant::now() + STARTUP;
        state(WatchState::Waiting);
    }

    fn set_paused(&mut self, paused: bool, state: &StateSink) {
        if self.paused && !paused && !self.playing {
            self.deadline = Instant::now() + STARTUP;
        }
        self.paused = paused;
        state(WatchState::Paused { paused });
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.close();
    }
}

impl Player {
    fn close(&mut self) -> bool {
        if self.closed {
            return false;
        }
        self.closed = true;
        (self.send)(PlayerCommand::Close)
    }

    fn start(&mut self, grant: &WatchGrant, uid: &str, liver: &str, volume: &Volume) -> bool {
        let sent = (self.send)(PlayerCommand::Open {
            generation: self.generation,
            app_id: grant.credentials.app_id.clone(),
            room: grant.credentials.channel_name.clone(),
            uid: uid.into(),
            liver: liver.into(),
            token: grant.credentials.token.clone(),
            volume: volume.load(Ordering::Relaxed),
        });
        self.closed = !sent;
        sent
    }

    async fn retire(
        &mut self,
        state: &StateSink,
        control: &mut mpsc::UnboundedReceiver<Control>,
        paused: bool,
        joined: bool,
    ) {
        if self.close() {
            let _ = tokio::time::timeout(Duration::from_secs(2), async {
                while let Some(c) = control.recv().await {
                    if matches!(c, Control::Player(PlayerEvent::Closed)) {
                        break;
                    }
                }
            })
            .await;
        }
        if paused {
            state(WatchState::Paused { paused: false });
        }
        if joined {
            state(WatchState::Viewers {
                viewers: Vec::new(),
                limit: None,
            });
        }
        state(WatchState::Waiting);
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn receive(
        &mut self,
        req: &Request,
        grant: &mut WatchGrant,
        state: &StateSink,
        volume: &Volume,
        control: &mut mpsc::UnboundedReceiver<Control>,
        signaling: &Arc<dyn ShareSignaling>,
        op: &mut crate::diag::Operation,
    ) -> AppResult<()> {
        let uid = grant.rtc_user_id.as_ref().unwrap_or(&req.user_id);
        let liver = grant.rtc_liver.as_ref().unwrap_or(&req.liver);
        let mut peers = PeerTracker::new(vec![uid.clone(), liver.clone()]);
        let mut resolver = ViewerResolver::default();
        op.step("打开火山网页播放器");
        if !self.start(grant, uid, liver, volume) {
            op.fail(&"打开指令未送达");
            return Ok(());
        }
        state(WatchState::Waiting);
        op.step("等待网页播放器入房");
        let mut joined = false;
        let mut playback = Playback::waiting();
        let mut refresh = tokio::time::interval(REFRESH_EVERY);
        refresh.reset();
        let viewers = |peers: &PeerTracker, resolver: &mut ViewerResolver| {
            emit_watch_viewers(resolver, signaling, state, &peers.list_with_self(uid), None);
        };
        let reason = loop {
            let event = tokio::select! {
                () = tokio::time::sleep_until(playback.deadline), if !playback.playing && !playback.paused => break "画面等待超时",
                _ = refresh.tick() => PlayerEvent::Expiring,
                (viewers, limit) = resolver.next() => {
                    state(WatchState::Viewers { viewers, limit });
                    continue;
                }
                command = control.recv() => match command {
                    Some(Control::Player(event)) => event,
                    Some(Control::Volume) => {
                        if !(self.send)(PlayerCommand::Volume { volume: volume.load(Ordering::Relaxed) }) {
                            break "音量指令未送达";
                        }
                        continue;
                    }
                    Some(Control::Redirected { .. }) => {
                        if playback.paused { state(WatchState::Paused { paused: true }); }
                        continue;
                    }
                    Some(Control::KeyFrame) => continue,
                    None => return Err(AppError::Cancelled),
                },
            };
            match event {
                PlayerEvent::Joined => {
                    if !playback.playing {
                        op.step("等待网页播放器首帧");
                    }
                    joined = true;
                    viewers(&peers, &mut resolver);
                }
                PlayerEvent::Waiting => playback.wait(state, op, joined),
                PlayerEvent::Playing => {
                    op.step("网页播放器持续播放");
                    playback.playing = true;
                    state(WatchState::Playing);
                }
                PlayerEvent::Paused { paused } => playback.set_paused(paused, state),
                PlayerEvent::Peer {
                    uid,
                    joined: present,
                } => {
                    if update_peer(&mut peers, &uid, present) && joined {
                        viewers(&peers, &mut resolver);
                    }
                }
                PlayerEvent::Stats {
                    kbps,
                    width,
                    height,
                    stalls,
                } => {
                    state(WatchState::Stats {
                        kbps,
                        width,
                        height,
                        stalls,
                    });
                }
                PlayerEvent::Expiring => {
                    let token = fetch_watch_token(signaling.as_ref(), req).await?;
                    grant.credentials.token.clone_from(&token);
                    if !(self.send)(PlayerCommand::Token { token }) {
                        break "续期指令未送达";
                    }
                    refresh.reset();
                }
                PlayerEvent::Failed => break "网页播放器报告失败",
                PlayerEvent::Closed => {
                    self.closed = true;
                    return Err(AppError::Cancelled);
                }
            }
        };
        op.fail(&reason);
        self.retire(state, control, playback.paused, joined).await;
        Ok(())
    }
}

fn update_peer(peers: &mut PeerTracker, uid: &str, present: bool) -> bool {
    if uid.is_empty() || uid.len() > 64 || !uid.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if present {
        peers.join(uid)
    } else {
        peers.leave(uid)
    }
}
