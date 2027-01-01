use std::sync::Arc;

use tokio::sync::{mpsc, oneshot};

use super::super::bridge::{Vendor, Watch, WatchEvent, WatchParams, WatchSink};
use super::super::signaling::ShareSignaling;
use super::super::viewers::{OOPZ_JOIN_RETRY_INTERVAL, ViewerResolver};
use super::frames::{Frames, Gate, forwarder};
use super::pacing::{KeyCheck, REFRESH_EVERY, Why, call, own_vendor, renew, request_key, until};
use super::viewers::{
    WatchViewers, on_peers_reset, on_rejoin_outcome, on_watch_data_stream, on_watch_peer,
    on_watch_room_ready, retire_watch,
};
use super::{Control, Request, StateSink, Volume, WatchState};
use crate::error::{AppError, AppResult};

const MAX_RESUMES: u32 = 3;

#[allow(clippy::too_many_arguments)]
pub(super) async fn run(
    signaling: &Arc<dyn ShareSignaling>,
    req: &Request,
    mut stop: oneshot::Receiver<()>,
    mut control: mpsc::UnboundedReceiver<Control>,
    state: &StateSink,
    frames: Frames,
    volume: &Volume,
    voice: super::super::push::VoiceEnded,
    mut rebuilt: super::super::push::Rebuilt,
    mut player: Option<super::player::Player>,
    op: &mut crate::diag::Operation,
) -> AppResult<()> {
    use futures_util::FutureExt;
    let mut voice = voice.fuse();
    let mut resumes = super::super::push::Resumes::new(&mut rebuilt);
    loop {
        resumes.sync(&mut rebuilt);
        let mut held = None;
        let mut leave_payload = None;
        let r = super::super::start::until_stopped(
            &mut stop,
            watch_once(
                signaling,
                req,
                &mut control,
                state,
                frames.clone(),
                volume,
                &mut voice,
                &mut held,
                &mut leave_payload,
                player.take(),
                op,
            ),
        )
        .await;
        if let Err(e) = &r
            && !matches!(e, AppError::Cancelled)
        {
            op.fail(e);
        }
        retire_watch(&mut held, &mut leave_payload).await;
        let Err(e) = r else { return Ok(()) };
        if matches!(e, AppError::Cancelled) {
            return Ok(());
        }
        let go = resumes
            .recover(e, &mut rebuilt, &mut voice, &mut stop, |_, n| {
                log::warn!("{op} 等待语音恢复后重新观看 {n}/{MAX_RESUMES}");
                state(WatchState::Waiting);
                if !req.own() {
                    state(WatchState::Viewers {
                        viewers: Vec::new(),
                        limit: None,
                    });
                }
            })
            .await?;
        if !go {
            return Ok(());
        }
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn watch_once(
    signaling: &Arc<dyn ShareSignaling>,
    req: &Request,
    control: &mut mpsc::UnboundedReceiver<Control>,
    state: &StateSink,
    frames: Frames,
    volume: &Volume,
    voice: &mut super::super::push::Voice,
    held: &mut Option<Watch>,
    leave_payload: &mut Option<Vec<u8>>,
    player: Option<super::player::Player>,
    op: &mut crate::diag::Operation,
) -> AppResult<()> {
    let own = req.own();
    let mut cred = if own {
        None
    } else {
        op.step("申请观看凭据");
        let c = super::super::push::until_voice_ends(
            voice,
            signaling.start_watch(&req.channel_id, &req.liver),
        )
        .await?;
        if c.vendor == Vendor::Agora && !super::super::agora_sdk::ready() {
            op.step("加载声网观看组件");
            super::super::push::until_voice_ends(voice, async {
                super::super::agora_sdk::sync().await;
                Ok(())
            })
            .await?;
            if !super::super::agora_sdk::ready() {
                return Err(AppError::Other("Agora 观看组件不可用".into()));
            }
        }
        Some(c)
    };
    let vendor = match &cred {
        Some(c) => c.vendor,
        None => own_vendor(super::super::push::live_vendor())?,
    };
    if let (Some(mut player), Some(grant)) = (player, cred.as_mut())
        && vendor == Vendor::Volc
    {
        super::super::push::until_voice_ends(
            voice,
            player.receive(req, grant, state, volume, control, signaling, op),
        )
        .await?;
        op.step("切回火山原生接收");
    }
    let mut resolver = ViewerResolver::default();
    let mut viewers = WatchViewers::new(signaling.as_ref(), req, cred.as_ref());
    let (need_key_tx, mut need_key) = mpsc::unbounded_channel();
    let replay = own && vendor == Vendor::Volc;
    let remote_agora = !own && vendor == Vendor::Agora;
    frames.cache(replay);
    let gate = Arc::new(Gate::new());
    let (seen_tx, mut seen) = mpsc::unbounded_channel();
    let (on_frame, forward) = forwarder(frames, gate.clone(), need_key_tx, seen_tx);
    let (tx, mut events) = mpsc::unbounded_channel();
    let g = gate.clone();
    let on_event = move |event| {
        if remote_agora {
            g.agora_event(event, &tx);
        } else {
            let _ = tx.send(event);
        }
    };
    let r = req.clone();
    let level = volume.load(std::sync::atomic::Ordering::Relaxed);
    let agora_china = vendor == Vendor::Agora
        && !own
        && signaling.agora_region() == crate::share::region::Region::China;
    op.step("等待原生任务队列");
    let start = move |progress: mpsc::UnboundedSender<&'static str>| {
        let _ = progress.send(match (own, vendor, agora_china) {
            (true, _, _) => "连接本机预览",
            (_, Vendor::Volc, _) => "初始化火山并入房",
            (_, Vendor::Agora, true) => "初始化声网大陆并入房",
            (_, Vendor::Agora, false) => "初始化声网自动接入并入房",
        });
        let sink = WatchSink {
            event: Box::new(on_event),
            frame: Box::new(on_frame),
        };
        let Some(c) = cred else {
            return Watch::own(vendor, sink).map_err(|e| AppError::Other(e.to_string()));
        };
        let v = c.credentials;
        let rtc_uid = c.rtc_user_id.as_deref().unwrap_or(&r.user_id);
        let rtc_liver = c.rtc_liver.as_deref().unwrap_or(&r.liver);
        Watch::start(
            vendor,
            &WatchParams {
                app_id: &v.app_id,
                agora_china,
                room: &v.channel_name,
                uid: rtc_uid,
                token: &v.token,
                liver: rtc_liver,
                volume: level,
            },
            sink,
        )
        .map_err(|e| AppError::Other(e.to_string()))
    };
    let ready = tokio::sync::Notify::new();
    let watch = async {
        let init = super::super::start::native_start(op, start);
        let watch = super::super::push::until_voice_ends(voice, init).await?;
        *held = Some(watch);
        op.step("等待入房回调");
        let mut first_frame = false;
        let mut joined = false;
        let mut refresh = tokio::time::interval(REFRESH_EVERY);
        refresh.tick().await;
        let mut last_key: Option<tokio::time::Instant> = None;
        let mut retry = KeyCheck::default();
        let mut oopz_retry: Option<tokio::time::Instant> = None;
        let mut paused = false;
        let mut subscribed = false;
        let show_ready = || {
            state(if gate.playing() {
                WatchState::Playing
            } else {
                WatchState::Waiting
            });
        };
        loop {
            tokio::select! {
                () = &mut *voice => return Err(AppError::Other("已退出语音频道".into())),
                _ = refresh.tick() => renew(signaling.as_ref(), req, held).await?,
                (list, limit) = resolver.next() => {
                    state(WatchState::Viewers { viewers: list, limit });
                }
                Some(id) = seen.recv() => {
                    if gate.current(id) {
                        if !first_frame {
                            first_frame = true;
                            op.step(if joined { "首帧已送达，持续接收" } else { "首帧已送达，等待入房回调" });
                        }
                        subscribed = true;
                        if !paused {
                            state(WatchState::Playing);
                        }
                    }
                }
                c = control.recv() => match c {
                    Some(Control::Player(_)) => {}
                    Some(Control::KeyFrame) => {
                        gate.need_key();
                        if !gate.waiting() {
                            continue;
                        }
                        let res = request_key(held, &mut last_key, Why::Decoder).await;
                        on_rejoin_outcome(
                            res.rejoin,
                            &mut viewers,
                            &mut resolver,
                            joined,
                            leave_payload,
                            &mut oopz_retry,
                            signaling,
                            state,
                        );
                        retry.defer(&gate, res.retry_at);
                    }
                    Some(Control::Redirected { complete }) => {
                        if paused {
                            state(WatchState::Paused { paused });
                        }
                        let why = if replay && !complete { Why::Incomplete } else { Why::Redirected };
                        let res = request_key(held, &mut last_key, why).await;
                        on_rejoin_outcome(
                            res.rejoin,
                            &mut viewers,
                            &mut resolver,
                            joined,
                            leave_payload,
                            &mut oopz_retry,
                            signaling,
                            state,
                        );
                    }
                    Some(Control::Volume) => {
                        let level = volume.load(std::sync::atomic::Ordering::Relaxed);
                        if let Err(e) = call(held, move |w| w.volume(level)).await {
                            log::warn!("调整屏幕共享音量失败：{e}");
                        }
                    }
                    None => std::future::pending::<()>().await,
                },
                Some(id) = need_key.recv() => {
                    if forward.is_finished() {
                        return Err(AppError::Other("画面已无法送达界面".into()));
                    }
                    if gate.pending() != Some(id) {
                        continue;
                    }
                    let res = request_key(held, &mut last_key, Why::Dropped).await;
                    on_rejoin_outcome(
                        res.rejoin,
                        &mut viewers,
                        &mut resolver,
                        joined,
                        leave_payload,
                        &mut oopz_retry,
                        signaling,
                        state,
                    );
                    retry.defer(&gate, res.retry_at);
                }
                () = until(retry.deadline()) => {
                    if retry.take(&gate, paused, subscribed) {
                        let res = request_key(held, &mut last_key, Why::Dropped).await;
                        on_rejoin_outcome(
                            res.rejoin,
                            &mut viewers,
                            &mut resolver,
                            joined,
                            leave_payload,
                            &mut oopz_retry,
                            signaling,
                            state,
                        );
                        retry.defer(&gate, res.retry_at);
                    }
                }
                () = until(oopz_retry) => {
                    oopz_retry = None;
                    if !viewers.is_blocked()
                        && let WatchViewers::Oopz { state: ref mut oopz, .. } = viewers
                        && let Some(payload) = oopz.next_retry()
                    {
                        if let Err(e) = call(held, move |w| w.send_data(&payload)).await {
                            log::debug!("重试发送 OOPZ 加入观看消息失败：{e}");
                        }
                        oopz_retry = oopz
                            .needs_retry()
                            .then(|| tokio::time::Instant::now() + OOPZ_JOIN_RETRY_INTERVAL);
                    }
                }
                e = events.recv() => match e {
                    Some(WatchEvent::RoomState(0)) => {
                        if viewers.has_pending_reset() {
                            continue;
                        }
                        if !joined {
                            joined = true;
                            ready.notify_one();
                            op.step(if first_frame { "持续接收" } else if subscribed || own { "等待画面首帧" } else { "等待分享者发布画面" });
                            show_ready();
                        }
                        on_watch_room_ready(
                            &mut viewers,
                            &mut resolver,
                            held,
                            leave_payload,
                            &mut oopz_retry,
                            signaling,
                            state,
                        )
                        .await;
                    }
                    Some(WatchEvent::PeersReset) => {
                        on_peers_reset(
                            &mut viewers,
                            &mut resolver,
                            joined,
                            leave_payload,
                            &mut oopz_retry,
                            signaling,
                            state,
                        );
                    }
                    Some(WatchEvent::RoomState(code)) if code < 0 => {
                        if code == -1000 || code == -1010 {
                            log::warn!("分享房间报告令牌无效：{code}");
                            renew(signaling.as_ref(), req, held).await?;
                        } else {
                            return Err(AppError::Other(format!("分享连接已断开：{code}")));
                        }
                    }
                    Some(WatchEvent::RoomState(_) | WatchEvent::Volume { raw: 0, .. }) => {}
                    Some(WatchEvent::Reconnecting) => {
                        subscribed = false;
                        if joined && !paused {
                            show_ready();
                        }
                    }
                    Some(WatchEvent::Published) => {
                        subscribed = true;
                        if !first_frame && joined {
                            op.step(if remote_agora { "等待画面首帧" } else { "订阅屏幕流" });
                        }
                        if remote_agora {
                            if !paused {
                                show_ready();
                            }
                            retry.schedule(&gate, tokio::time::Instant::now());
                            continue;
                        }
                        gate.need_key();
                        call(held, Watch::subscribe).await?;
                        if !first_frame && joined { op.step("等待画面首帧"); }
                        state(WatchState::Playing);
                        let res = request_key(held, &mut last_key, Why::Subscribed).await;
                        on_rejoin_outcome(
                            res.rejoin,
                            &mut viewers,
                            &mut resolver,
                            joined,
                            leave_payload,
                            &mut oopz_retry,
                            signaling,
                            state,
                        );
                        retry.schedule(&gate, tokio::time::Instant::now());
                    }
                    Some(WatchEvent::Unpublished(reason)) => {
                        log::info!("分享者取消发布屏幕流：{reason}");
                        subscribed = false;
                        if !remote_agora {
                            gate.need_key();
                        }
                        if joined && !paused {
                            show_ready();
                        }
                    }
                    Some(WatchEvent::Paused(p)) => {
                        if p != paused {
                            paused = p;
                            log::info!("分享者{}屏幕共享", if p { "暂停了" } else { "恢复了" });
                            state(WatchState::Paused { paused: p });
                        }
                        if !p {
                            if gate.playing() {
                                state(WatchState::Playing);
                            }
                            let res = request_key(held, &mut last_key, Why::Resumed).await;
                            on_rejoin_outcome(
                                res.rejoin,
                                &mut viewers,
                                &mut resolver,
                                joined,
                                leave_payload,
                                &mut oopz_retry,
                                signaling,
                                state,
                            );
                            retry.schedule(&gate, tokio::time::Instant::now());
                        }
                    }
                    Some(WatchEvent::TokenWillExpire) => renew(signaling.as_ref(), req, held).await?,
                    Some(WatchEvent::Stats { kbps, width, height, stalls }) => {
                        state(WatchState::Stats { kbps, width, height, stalls });
                    }
                    Some(WatchEvent::Volume { raw, volume, why }) => {
                        log::warn!("应用屏幕共享音量 {volume} 失败：{raw}，{why}");
                    }
                    Some(WatchEvent::PeerJoined(uid)) => {
                        on_watch_peer(&mut viewers, &mut resolver, joined, true, &uid, signaling, state);
                    }
                    Some(WatchEvent::PeerLeft(uid)) => {
                        on_watch_peer(&mut viewers, &mut resolver, joined, false, &uid, signaling, state);
                    }
                    Some(WatchEvent::DataStream { uid, data }) => {
                        if let Some(rejoin_payload) = on_watch_data_stream(
                            &mut viewers,
                            &mut resolver,
                            &mut oopz_retry,
                            uid,
                            &data,
                            std::time::Instant::now(),
                            signaling,
                            state,
                        ) && let Err(e) = call(held, move |w| w.send_data(&rejoin_payload)).await
                        {
                            log::debug!("补发 OOPZ 加入观看消息失败：{e}");
                        }
                    }
                    Some(WatchEvent::Ended) => {
                        return Ok(());
                    }
                    None => return Err(AppError::Other("观看已结束".into())),
                },
            }
        }
    };
    let result = super::super::start::startup(watch, ready.notified(), "进入分享房间超时").await;
    drop(forward);
    result
}
