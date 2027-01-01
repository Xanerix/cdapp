use std::time::{Duration, Instant};

use tokio::sync::mpsc;

use super::super::bridge::{self, BridgeError, EncoderStats, Event, Live, LiveParams, Vendor};
use super::super::fit;
use super::super::loopback::Loopback;
use super::super::signaling::{LiveEncoding, LiveGrant, ShareSignaling, Simulcast, Tier};
use super::Request;
use super::recovery::{clear_live_vendor, set_live_vendor};
use crate::diag::Operation;
use crate::error::{AppError, AppResult};

pub(super) const STOP_REMOTE_TIMEOUT: Duration = Duration::from_secs(3);
const VIDEO_CAPTURING: i32 = 1;
pub(super) const VIDEO_FAILED: i32 = 3;
const TOKEN_ERRORS: [i32; 4] = [-1000, -1010, -10008, -10009];

#[derive(Debug, PartialEq, Eq)]
pub(super) enum RoomAction {
    Ignore,
    Renew,
    End,
}

pub(super) fn room_action(code: i32) -> RoomAction {
    if code >= 0 {
        RoomAction::Ignore
    } else if TOKEN_ERRORS.contains(&code) {
        RoomAction::Renew
    } else {
        RoomAction::End
    }
}

#[derive(Default)]
pub(super) struct Push {
    pub(super) live: Option<Live>,
    pub(super) sound: Option<Loopback>,
    pub(super) size: (u32, u32),
    pub(super) source: (u32, u32),
    pub(super) encoding: LiveEncoding,
    pub(super) hevc: bool,
    pub(super) last_baseline: Option<Instant>,
    pub(super) last_report: Option<Instant>,
    pub(super) vendor: Vendor,
    pub(super) rtc_uid: String,
    pub(super) owner: Option<u64>,
    pub(super) started: bool,
}

impl Push {
    pub(super) fn read_source(&mut self, req: &Request) -> (u32, u32) {
        if let Some(s) = super::super::source::size(req.source_kind, req.source_id) {
            self.source = s;
        }
        self.source
    }

    pub(super) async fn call<T: Send + 'static>(
        &mut self,
        f: impl FnOnce(&Live) -> Result<T, BridgeError> + Send + 'static,
    ) -> AppResult<T> {
        let live = self
            .live
            .take()
            .ok_or_else(|| AppError::Other("推流已结束".into()))?;
        let (result, live) = super::super::start::native(move || Ok((f(&live), live))).await?;
        self.live = Some(live);
        result.map_err(|e| AppError::Other(e.to_string()))
    }

    pub(super) async fn encode(
        &mut self,
        size: (u32, u32),
        fps: u32,
        encoding: LiveEncoding,
    ) -> AppResult<()> {
        let hevc = self.hevc;
        self.call(move |l| l.encoder(size, fps, encoding, hevc))
            .await?;
        self.encoding = encoding;
        self.size = size;
        Ok(())
    }

    pub(super) fn change_codec(&mut self, hevc: bool) -> Option<LiveEncoding> {
        let previous = std::mem::replace(&mut self.hevc, hevc);
        if fit::kbps(self.encoding.bitrate(previous)) == fit::kbps(self.encoding.bitrate(hevc)) {
            return None;
        }
        Some(LiveEncoding {
            simulcast: Simulcast::SdkDefault,
            ..self.encoding
        })
    }

    pub(super) async fn encoder_stats(&mut self, fps: u32, stats: EncoderStats) {
        let EncoderStats {
            hevc,
            loss_percent: loss,
            encoded_fps: encoded,
            sent_fps: sent,
        } = stats;
        if let Some(hevc) = hevc
            && let Some(encoding) = self.change_codec(hevc)
        {
            let size = self.size;
            let kbps = fit::kbps(encoding.bitrate(hevc));
            match self
                .call(move |l| l.encoder(size, fps, encoding, hevc))
                .await
            {
                Ok(()) => log::info!("屏幕共享按实际编码调整主流码率：H.265={hevc}，{kbps} kbps"),
                Err(e) => log::warn!("调整屏幕共享主流码率失败，保留当前推流：{e}"),
            }
        }
        let low = i64::from(encoded.min(sent)) * 5 < i64::from(fps) * 4;
        let impaired = loss > 0 || low;
        let recovered = !impaired && self.last_report > self.last_baseline;
        let last = if impaired {
            &mut self.last_report
        } else {
            &mut self.last_baseline
        };
        if recovered || last.is_none_or(|t| t.elapsed() >= Duration::from_secs(30)) {
            let level = if impaired || recovered || last.is_none() {
                log::Level::Info
            } else {
                log::Level::Debug
            };
            *last = Some(Instant::now());
            log::log!(
                level,
                "屏幕共享推流统计：目标 {fps} 帧，编码 {encoded} 帧，发送 {sent} 帧，上行视频丢包 {loss}%"
            );
        }
    }
}

pub(super) fn release(push: &mut Push) {
    let (sound, live) = (push.sound.take(), push.live.take());
    if let Some(owner) = push.owner.take() {
        clear_live_vendor(owner);
    }
    if let Some(sound) = &sound {
        sound.stop();
    }
    super::super::start::retire((sound, live));
}

pub(super) async fn stop_remote(signaling: &dyn ShareSignaling, req: &Request, push: &mut Push) {
    let started = std::mem::take(&mut push.started);
    release(push);
    if !started {
        return;
    }
    match tokio::time::timeout(
        STOP_REMOTE_TIMEOUT,
        signaling.stop_live(&req.channel_id, &req.user_id),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(e)) => log::warn!("通知停止屏幕共享失败：{e}"),
        Err(_) => log::warn!("通知停止屏幕共享超时"),
    }
}

pub(super) async fn fetch_renew_token(
    signaling: &dyn ShareSignaling,
    req: &Request,
    vendor: Vendor,
) -> AppResult<String> {
    Ok(signaling.refresh_live(&req.channel_id, vendor).await?.token)
}

pub(super) async fn renew(
    signaling: &dyn ShareSignaling,
    req: &Request,
    push: &mut Push,
) -> AppResult<()> {
    let token = fetch_renew_token(signaling, req, push.vendor).await?;
    push.call(move |l| l.token(&token)).await?;
    log::info!("屏幕共享令牌已续期");
    Ok(())
}

pub(super) async fn update(
    signaling: &dyn ShareSignaling,
    req: &mut Request,
    tier: Tier,
    push: &mut Push,
) -> AppResult<()> {
    let encoding = signaling
        .update_live(&req.channel_id, &req.user_id, tier)
        .await?;
    let source = push.read_source(req);
    push.encode(fit::fit(tier.resolution, source), tier.frame_rate, encoding)
        .await?;
    req.tier = tier;
    push.last_baseline = None;
    log::info!(
        "屏幕共享改档：{}p {} 帧，源 {}x{}，编码 {}x{} {} kbps",
        tier.resolution,
        tier.frame_rate,
        source.0,
        source.1,
        push.size.0,
        push.size.1,
        fit::kbps(encoding.bitrate(push.hevc))
    );
    Ok(())
}

pub(super) fn keep_early_event(e: Event) -> Option<Event> {
    match e {
        Event::PeerJoined(_) | Event::PeerLeft(_) | Event::DataStream { .. } => Some(e),
        _ => None,
    }
}

pub(super) async fn begin(
    signaling: &dyn ShareSignaling,
    req: &Request,
    push: &mut Push,
    op: &mut Operation,
) -> AppResult<(mpsc::UnboundedReceiver<Event>, Vec<Event>)> {
    let got = signaling
        .start_live(&req.channel_id, &req.user_id, req.tier, req.vendor)
        .await?;
    push.started = true;
    if got.vendor == Vendor::Agora && !super::super::agora_sdk::ready() {
        op.step("加载声网推流组件");
        super::super::agora_sdk::sync().await;
        if !super::super::agora_sdk::ready() {
            return Err(AppError::Other("Agora 分享组件不可用".into()));
        }
    }
    let agora_china = got.vendor == Vendor::Agora
        && signaling.agora_region() == crate::share::region::Region::China;
    op.step("等待原生任务队列");
    super::super::start::startup(
        publish(req, push, got, agora_china, op),
        std::future::pending(),
        "屏幕共享启动超时",
    )
    .await
}

async fn publish(
    req: &Request,
    push: &mut Push,
    got: LiveGrant,
    agora_china: bool,
    op: &mut Operation,
) -> AppResult<(mpsc::UnboundedReceiver<Event>, Vec<Event>)> {
    let vendor = got.vendor;
    let cred = got.credentials;
    let rtc_uid = got.rtc_user_id.unwrap_or_else(|| req.user_id.clone());
    push.vendor = vendor;
    push.hevc = false;
    push.last_baseline = None;
    push.last_report = None;
    push.rtc_uid.clone_from(&rtc_uid);
    let access = match (vendor, agora_china) {
        (Vendor::Agora, true) => "声网大陆",
        (Vendor::Agora, false) => "声网自动",
        (Vendor::Volc, _) => "火山",
    };
    log::info!(
        "{op} {access} {:?} {}p {}fps 共享声音={}",
        req.source_kind,
        req.tier.resolution,
        req.tier.frame_rate,
        req.audio
    );
    push.size = fit::tier_box(req.tier.resolution);
    let (tx, mut events) = mpsc::unbounded_channel();
    let (r, kbps, (width, height)) = (req.clone(), fit::kbps(got.encoding.max_bitrate), push.size);
    let live = super::super::start::native_start(op, move |progress| {
        Live::start_with_progress(
            vendor,
            &LiveParams {
                app_id: &cred.app_id,
                agora_china,
                room: &cred.channel_name,
                uid: &rtc_uid,
                token: &cred.token,
                source_kind: r.source_kind,
                source_id: r.source_id,
                width,
                height,
                frame_rate: r.tier.frame_rate,
                max_kbps: kbps,
                audio: r.audio,
                window_owner: r.source_pid,
            },
            tx,
            Some(progress),
        )
        .map_err(|e| AppError::Other(e.to_string()))
    })
    .await?;
    push.live = Some(live);

    let (frame, paused, early) = wait_ready(req, vendor, &mut events, op, || {
        super::super::start::native(|| Ok(Live::agora_connected()))
    })
    .await?;
    push.source = frame;
    op.step("配置编码");
    let source = push.read_source(req);
    push.encode(
        fit::fit(req.tier.resolution, source),
        req.tier.frame_rate,
        got.encoding,
    )
    .await?;
    op.step("发布画面");
    push.call(Live::publish).await?;
    if paused {
        push.call(|l| l.pause(true)).await?;
    }
    push.owner = Some(set_live_vendor(Some(vendor)));
    push.sound = req.audio.then(|| start_sound(req, vendor));
    Ok((events, early))
}

pub(super) async fn wait_ready<F: Future<Output = AppResult<bool>>>(
    req: &Request,
    vendor: Vendor,
    events: &mut mpsc::UnboundedReceiver<Event>,
    op: &mut Operation,
    mut connected: impl FnMut() -> F,
) -> AppResult<((u32, u32), bool, Vec<Event>)> {
    let mut joined = false;
    let mut frame = None;
    let mut paused = false;
    let mut early = Vec::new();
    let mut check = tokio::time::interval(Duration::from_secs(3));
    check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    check.reset();
    while !joined || frame.is_none() {
        if events.is_empty() || (!joined && frame.is_none()) {
            op.step(match (joined, frame.is_some()) {
                (true, _) => "等待采集首帧",
                (_, true) => "等待进入分享房间",
                _ => "核对入房和采集首帧",
            });
        }
        let next = tokio::select! {
            biased;
            event = events.recv() => event,
            _ = check.tick(), if vendor == Vendor::Agora && !joined && frame.is_some() => {
                joined = connected().await?;
                if joined {
                    log::info!("{op} 声网入房回调延迟，已核实当前推流频道连接成功");
                }
                continue;
            }
        };
        match next {
            Some(Event::RoomState(0)) => joined = true,
            Some(Event::RoomState(code)) if room_action(code) != RoomAction::Ignore => {
                return Err(AppError::Other(format!("进入分享房间失败：{code}")));
            }
            Some(Event::FirstFrame { width, height }) => frame = Some((width, height)),
            Some(Event::VideoState {
                state: VIDEO_CAPTURING,
                ..
            }) if vendor == Vendor::Agora => {
                frame.get_or_insert((0, 0));
            }
            Some(Event::VideoState {
                state: VIDEO_FAILED,
                error,
            }) => {
                return Err(AppError::Other(format!("屏幕采集失败：{error}")));
            }
            Some(Event::SourceGone) => return Err(req.source_gone()),
            Some(Event::Paused(value)) => paused = value,
            Some(Event::Error(code)) => log::warn!("{op} SDK 报错：{code}"),
            Some(ev) => {
                if let Some(kept) = keep_early_event(ev) {
                    early.push(kept);
                }
            }
            None => return Err(AppError::Other("推流已结束".into())),
        }
    }
    Ok((frame.unwrap_or_default(), paused, early))
}

fn start_sound(req: &Request, vendor: Vendor) -> Loopback {
    Loopback::start(req.audio_scope(), move |pcm| {
        if let Err(e) = bridge::push_audio(vendor, pcm)
            && e != BridgeError::State
        {
            log::debug!("屏幕声音推送失败：{e}");
        }
    })
}
