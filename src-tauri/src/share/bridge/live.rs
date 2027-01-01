use std::ffi::{CStr, c_char, c_void};
use std::sync::atomic::{AtomicI32, Ordering};

use tokio::sync::mpsc::UnboundedSender;

use cdapp_rtc_bridge::RawLive;
use cdapp_rtc_bridge::agora::ffi as agora_ffi;
use cdapp_rtc_bridge::volc::ffi as volc_ffi;

use super::Vendor;
use super::types::{BridgeError, SourceKind, check, cstr, int};
use crate::share::fit;
use crate::share::signaling::{LiveEncoding, Simulcast};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderStats {
    pub hevc: Option<bool>,
    pub loss_percent: i32,
    pub encoded_fps: i32,
    pub sent_fps: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    RoomState(i32),
    FirstFrame {
        width: u32,
        height: u32,
    },
    SizeChanged {
        width: u32,
        height: u32,
    },
    TokenWillExpire,
    Encoder(EncoderStats),
    Stats {
        kbps: i32,
        fps: i32,
        width: i32,
        height: i32,
    },
    Error(i32),
    VideoState {
        state: i32,
        error: i32,
    },
    SourceGone,
    Paused(bool),
    PeerJoined(String),
    PeerLeft(String),
    DataStream {
        uid: u32,
        data: Vec<u8>,
    },
}

fn capture_failure(stage: i32, error: i32, timeout: i32, elapsed: i32) {
    let phase = match stage {
        1 => "系统支持",
        2 => "获取共享源",
        3 => "创建图形设备",
        4 => "创建采集会话",
        5 => "等待首帧",
        6 => "处理纹理",
        7 => "提交画面",
        8 => "上次采集仍在退出",
        9 => "创建外部视频轨",
        _ => "未知",
    };
    let reason = match timeout {
        1 => "超时",
        2 => "超时且提交尚未返回",
        _ => "失败",
    };
    log::warn!("WGC 启动{reason}：{phase}，耗时 {elapsed} ms，状态码 {error:#010x}");
}

pub(super) fn event(kind: i32, a: i32, b: i32, c: i32, d: i32) -> Option<Event> {
    let size = |w: i32, h: i32| (w.max(0).cast_unsigned(), h.max(0).cast_unsigned());
    Some(match kind {
        1 => Event::RoomState(a),
        2 => {
            let (width, height) = size(a, b);
            Event::FirstFrame { width, height }
        }
        3 => {
            let (width, height) = size(a, b);
            Event::SizeChanged { width, height }
        }
        4 => Event::TokenWillExpire,
        5 => Event::Stats {
            kbps: a,
            fps: b,
            width: c,
            height: d,
        },
        6 => Event::Error(a),
        7 => Event::VideoState { state: a, error: b },
        8 => Event::SourceGone,
        9 => Event::Paused(a != 0),
        10 => {
            let mode = if a == 1 {
                "Windows Graphics Capture"
            } else {
                "厂商 SDK"
            };
            log::info!("屏幕共享采集方式：{mode}");
            return None;
        }
        11 => Event::Encoder(EncoderStats {
            hevc: matches!(a, 0 | 1).then_some(a == 1),
            loss_percent: b,
            encoded_fps: c,
            sent_fps: d,
        }),
        12 => {
            capture_failure(a, b, c, d);
            return None;
        }
        13 if b == 4 => {
            log::warn!("WGC 重建图形设备：设备失效，状态码 {c:#010x}");
            return None;
        }
        13 => {
            let reason = match b {
                1 => "独立采样与缓存不一致",
                2 => "恢复后未取得画面",
                3 => "帧尺寸无效",
                _ => "未知",
            };
            log::warn!("WGC 重建采集会话：{reason}，有效帧间隔 {a} ms");
            return None;
        }
        14 => {
            log::info!(
                "WGC 推帧延迟：间隔 {a} ms，提交耗时 {b} ms，复用画面 {}",
                c != 0
            );
            return None;
        }
        15 => {
            match (a, b) {
                (2, 0) | (3, 1) | (1, 5) => log::debug!("声网推流连接状态 {a}，原因码 {b}"),
                (3, 15) => log::info!("声网推流重新入房成功"),
                (4, _) => log::warn!("声网推流断开，正在重连，原因码 {b}"),
                (5, _) => log::warn!("声网推流连接失败，原因码 {b}"),
                _ => log::info!("声网推流连接状态 {a}，原因码 {b}"),
            }
            return None;
        }
        _ => return None,
    })
}

pub(super) fn capture_level(baseline: &AtomicI32, fps: i32, gap_ms: i32) -> log::Level {
    let old = baseline.load(Ordering::Relaxed);
    if gap_ms >= 100 {
        baseline.store(-1, Ordering::Relaxed);
    } else if old >= 0 && old.abs_diff(fps) <= 1 {
        return log::Level::Debug;
    } else {
        baseline.store(fps, Ordering::Relaxed);
    }
    log::Level::Info
}

struct Callbacks {
    capture_fps: AtomicI32,
    events: UnboundedSender<Event>,
    progress: Option<UnboundedSender<&'static str>>,
}

unsafe extern "C" fn on_event(user: *mut c_void, kind: i32, a: i32, b: i32, c: i32, d: i32) {
    if user.is_null() {
        return;
    }
    let callbacks = unsafe { &*user.cast::<Callbacks>() };
    if kind == 16 && a > 0 {
        let fps = f64::from(b) * 1000.0 / f64::from(a);
        let rounded = b.saturating_mul(1000).saturating_add(a / 2) / a;
        let level = capture_level(&callbacks.capture_fps, rounded, d);
        log::log!(
            level,
            "WGC 采集统计：{a} ms 内提交新帧 {b}（{fps:.1} fps），复用 {c} 帧，最长提交间隔 {d} ms"
        );
    } else if kind == 17 {
        let stage = match a {
            1 => "初始化推流引擎",
            2 => "请求加入分享房间",
            3 => "启动 WGC 采集",
            4 => "回退到厂商采集",
            _ => return,
        };
        if let Some(progress) = &callbacks.progress {
            let _ = progress.send(stage);
        }
    } else if let Some(e) = event(kind, a, b, c, d) {
        let _ = callbacks.events.send(e);
    }
}

unsafe extern "C" fn on_peer(user: *mut c_void, joined: i32, uid: *const c_char) {
    if user.is_null() || uid.is_null() {
        return;
    }
    let s = unsafe { CStr::from_ptr(uid) }
        .to_string_lossy()
        .into_owned();
    if s.is_empty() {
        return;
    }
    let tx = unsafe { &(*user.cast::<Callbacks>()).events };
    let ev = if joined != 0 {
        Event::PeerJoined(s)
    } else {
        Event::PeerLeft(s)
    };
    let _ = tx.send(ev);
}

unsafe extern "C" fn on_data(
    user: *mut c_void,
    uid: u32,
    _stream_id: i32,
    data: *const u8,
    len: i32,
) {
    if user.is_null() || data.is_null() || len <= 0 {
        return;
    }
    let n = usize::try_from(len).unwrap_or(0);
    if n == 0 {
        return;
    }
    let tx = unsafe { &(*user.cast::<Callbacks>()).events };
    let bytes = unsafe { std::slice::from_raw_parts(data, n) }.to_vec();
    let _ = tx.send(Event::DataStream { uid, data: bytes });
}

pub struct LiveParams<'a> {
    pub app_id: &'a str,
    pub agora_china: bool,
    pub room: &'a str,
    pub uid: &'a str,
    pub token: &'a str,
    pub source_kind: SourceKind,
    pub source_id: u64,
    pub width: u32,
    pub height: u32,
    pub frame_rate: u32,
    pub max_kbps: u32,
    pub audio: bool,
    pub window_owner: u32,
}

pub struct Live {
    sender: *mut Callbacks,
    vendor: Vendor,
}

unsafe impl Send for Live {}

pub(super) fn secondary_layer(
    size: (u32, u32),
    fps: u32,
    encoding: LiveEncoding,
) -> Option<agora_ffi::RawVideoLayer> {
    match encoding.simulcast {
        Simulcast::SdkDefault => None,
        Simulcast::Disabled => Some(agora_ffi::RawVideoLayer::default()),
        Simulcast::Auto {
            resolution,
            frame_rate,
            bitrate,
        } => {
            let (width, height) = fit::fit(resolution, size);
            Some(agora_ffi::RawVideoLayer {
                width: int(width),
                height: int(height),
                frame_rate: int(frame_rate.min(fps)),
                kbps: int(fit::kbps(bitrate.min(encoding.max_bitrate))),
            })
        }
    }
}

impl Live {
    #[allow(clippy::missing_errors_doc)]
    pub fn start(
        vendor: Vendor,
        p: &LiveParams<'_>,
        events: UnboundedSender<Event>,
    ) -> Result<Self, BridgeError> {
        Self::start_with_progress(vendor, p, events, None)
    }

    pub(in crate::share) fn start_with_progress(
        vendor: Vendor,
        p: &LiveParams<'_>,
        events: UnboundedSender<Event>,
        progress: Option<UnboundedSender<&'static str>>,
    ) -> Result<Self, BridgeError> {
        let (app_id, room, uid, token) =
            (cstr(p.app_id)?, cstr(p.room)?, cstr(p.uid)?, cstr(p.token)?);
        let raw = RawLive {
            app_id: app_id.as_ptr(),
            room: room.as_ptr(),
            uid: uid.as_ptr(),
            token: token.as_ptr(),
            source_kind: p.source_kind.raw(),
            source_id: p.source_id,
            width: int(p.width),
            height: int(p.height),
            frame_rate: int(p.frame_rate),
            max_kbps: int(p.max_kbps),
            audio: i32::from(p.audio),
            window_owner: p.window_owner,
        };
        let sender = Box::into_raw(Box::new(Callbacks {
            capture_fps: AtomicI32::new(-1),
            events,
            progress,
        }));
        let mut sdk = 0i32;
        let rc = unsafe {
            match vendor {
                Vendor::Volc => volc_ffi::volc_live_start(
                    &raw const raw,
                    on_event,
                    Some(on_peer),
                    sender.cast(),
                    &raw mut sdk,
                ),
                Vendor::Agora => agora_ffi::agora_live_start(
                    &raw const raw,
                    i32::from(p.agora_china),
                    on_event,
                    Some(on_peer),
                    Some(on_data),
                    sender.cast(),
                    &raw mut sdk,
                ),
            }
        };
        if let Err(e) = check(rc, sdk) {
            drop(unsafe { Box::from_raw(sender) });
            return Err(e);
        }
        Ok(Self { sender, vendor })
    }

    #[must_use]
    pub fn vendor(&self) -> Vendor {
        self.vendor
    }

    pub(in crate::share) fn agora_connected() -> bool {
        unsafe { agora_ffi::agora_live_connected() != 0 }
    }

    #[allow(clippy::missing_errors_doc)]
    pub fn publish(&self) -> Result<(), BridgeError> {
        let mut sdk = 0i32;
        let rc = unsafe {
            match self.vendor {
                Vendor::Volc => volc_ffi::volc_publish(&raw mut sdk),
                Vendor::Agora => agora_ffi::agora_publish(&raw mut sdk),
            }
        };
        check(rc, sdk)
    }

    #[allow(clippy::missing_errors_doc)]
    pub fn encoder(
        &self,
        size: (u32, u32),
        frame_rate: u32,
        encoding: LiveEncoding,
        hevc: bool,
    ) -> Result<(), BridgeError> {
        let mut sdk = 0i32;
        let (width, height) = (int(size.0), int(size.1));
        let fps = int(frame_rate);
        let kbps = int(fit::kbps(encoding.bitrate(hevc)));
        let rc = unsafe {
            match self.vendor {
                Vendor::Volc => volc_ffi::volc_encoder(width, height, fps, kbps, &raw mut sdk),
                Vendor::Agora => {
                    let secondary = secondary_layer(size, frame_rate, encoding);
                    agora_ffi::agora_encoder(
                        width,
                        height,
                        fps,
                        kbps,
                        secondary
                            .as_ref()
                            .map_or(std::ptr::null(), std::ptr::from_ref),
                        &raw mut sdk,
                    )
                }
            }
        };
        check(rc, sdk)
    }

    #[allow(clippy::missing_errors_doc)]
    pub fn token(&self, token: &str) -> Result<(), BridgeError> {
        let t = cstr(token)?;
        let mut sdk = 0i32;
        let rc = unsafe {
            match self.vendor {
                Vendor::Volc => volc_ffi::volc_token(t.as_ptr(), &raw mut sdk),
                Vendor::Agora => agora_ffi::agora_token(t.as_ptr(), &raw mut sdk),
            }
        };
        check(rc, sdk)
    }

    #[allow(clippy::missing_errors_doc)]
    pub fn pause(&self, paused: bool) -> Result<(), BridgeError> {
        let mut sdk = 0i32;
        let p = i32::from(paused);
        let rc = unsafe {
            match self.vendor {
                Vendor::Volc => volc_ffi::volc_pause(p, &raw mut sdk),
                Vendor::Agora => agora_ffi::agora_pause(p, &raw mut sdk),
            }
        };
        check(rc, sdk)
    }

    #[allow(clippy::missing_errors_doc)]
    pub fn send_data(&self, data: &[u8]) -> Result<(), BridgeError> {
        if self.vendor != Vendor::Agora {
            return Err(BridgeError::State);
        }
        let len = i32::try_from(data.len()).map_err(|_| BridgeError::DataStream(-2))?;
        if len <= 0 {
            return Err(BridgeError::DataStream(-2));
        }
        let mut sdk = 0i32;
        let rc = unsafe { agora_ffi::agora_live_send_data(data.as_ptr(), len, &raw mut sdk) };
        check(rc, sdk)
    }
}

#[allow(clippy::missing_errors_doc)]
pub fn push_audio(vendor: Vendor, pcm: &[i16]) -> Result<(), BridgeError> {
    let frames = i32::try_from(pcm.len() / 2).unwrap_or(0);
    let mut sdk = 0i32;
    let rc = unsafe {
        match vendor {
            Vendor::Volc => volc_ffi::volc_push_audio(pcm.as_ptr(), frames, &raw mut sdk),
            Vendor::Agora => agora_ffi::agora_push_audio(pcm.as_ptr(), frames, &raw mut sdk),
        }
    };
    check(rc, sdk)
}

impl Drop for Live {
    fn drop(&mut self) {
        unsafe {
            match self.vendor {
                Vendor::Volc => volc_ffi::volc_live_stop(),
                Vendor::Agora => agora_ffi::agora_live_stop(),
            }
        };
        drop(unsafe { Box::from_raw(self.sender) });
    }
}
