use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::mpsc;

use super::super::bridge::{Frame, WatchEvent};
use super::FrameSink;

pub(super) const QUEUE: usize = 60;
pub(super) const GOP_LIMIT: usize = 16 << 20;

pub(super) fn pack(f: &Frame<'_>) -> Vec<u8> {
    let mut out = Vec::with_capacity(14 + f.data.len());
    out.push(u8::from(f.key));
    out.push(u8::try_from(f.codec).unwrap_or(0));
    out.extend_from_slice(&u16::try_from(f.width).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(&u16::try_from(f.height).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(&f.ts_us.to_le_bytes());
    out.extend_from_slice(f.data);
    out
}

#[derive(Default)]
pub(super) struct Gop {
    pub(super) frames: Vec<Vec<u8>>,
    pub(super) bytes: usize,
    pub(super) broken: bool,
}

impl Gop {
    pub(super) fn push(&mut self, msg: &[u8], limit: usize) {
        let key = msg.first() == Some(&1);
        if key {
            self.clear();
            self.broken = false;
        } else if self.frames.is_empty() {
            return;
        }
        if self.bytes + msg.len() > limit {
            log::warn!(
                "自看画面缓存超过上限 {limit} 字节，已清空 {} 帧",
                self.frames.len()
            );
            self.clear();
            self.broken = true;
            return;
        }
        self.bytes += msg.len();
        self.frames.push(msg.to_vec());
    }

    fn clear(&mut self) {
        self.frames.clear();
        self.bytes = 0;
    }

    pub(super) fn complete(&self) -> bool {
        !self.frames.is_empty() && !self.broken
    }
}

struct Outlet {
    sink: FrameSink,
    gop: Gop,
    cache: bool,
    backlog: Option<Vec<Vec<u8>>>,
}

#[derive(Clone)]
pub struct Frames(
    std::sync::Arc<std::sync::Mutex<Outlet>>,
    std::sync::Arc<std::sync::Mutex<()>>,
);

impl Frames {
    #[must_use]
    pub fn new(sink: FrameSink) -> Self {
        Self(
            std::sync::Arc::new(std::sync::Mutex::new(Outlet {
                sink,
                gop: Gop::default(),
                cache: false,
                backlog: None,
            })),
            std::sync::Arc::default(),
        )
    }

    pub(super) fn cache(&self, on: bool) {
        if let Ok(mut o) = self.0.lock() {
            o.cache = on;
            o.gop.clear();
            o.gop.broken = false;
        }
    }

    pub(super) fn replace(&self, sink: FrameSink) -> bool {
        let Ok(_swap) = self.1.lock() else {
            return false;
        };
        let (mut batch, complete) = {
            let Ok(mut o) = self.0.lock() else {
                return false;
            };
            if !o.cache {
                o.sink = sink;
                return false;
            }
            o.backlog = Some(Vec::new());
            (o.gop.frames.clone(), o.gop.complete())
        };
        let begin = std::time::Instant::now();
        let mut sent = 0usize;
        let (delivered, whole) = loop {
            let mut ok = true;
            for m in batch {
                if sink(m).is_err() {
                    ok = false;
                    break;
                }
                sent += 1;
            }
            let Ok(mut o) = self.0.lock() else {
                return false;
            };
            let pending = o.backlog.take().unwrap_or_default();
            if !ok || pending.is_empty() {
                o.sink = sink;
                break (ok, complete && ok);
            }
            o.backlog = Some(Vec::new());
            batch = pending;
        };
        log::info!(
            "已向新窗口重放 {sent} 帧，耗时 {} 毫秒，缓存{}",
            begin.elapsed().as_millis(),
            if complete { "完整" } else { "不完整" }
        );
        if !delivered {
            log::warn!("重放画面未能全部送达新窗口");
        }
        whole
    }

    pub(super) fn send(&self, msg: Vec<u8>) -> Result<(), String> {
        let mut o = self.0.lock().map_err(|e| e.to_string())?;
        if o.cache {
            o.gop.push(&msg, GOP_LIMIT);
        }
        if let Some(b) = o.backlog.as_mut() {
            b.push(msg);
            return Ok(());
        }
        (o.sink)(msg)
    }
}

#[derive(Default, PartialEq, Eq)]
enum Phase {
    #[default]
    NeedKey,
    Queued,
    Playing,
    Offline,
    Rejoining,
}

#[derive(Default)]
struct Stream {
    phase: Phase,
    generation: u64,
}

impl Stream {
    fn reset(&mut self, phase: Phase) {
        self.generation = self.generation.wrapping_add(1);
        self.phase = phase;
    }
}

pub(super) struct Gate(Mutex<Stream>);

impl Gate {
    pub(super) fn new() -> Self {
        Self(Mutex::default())
    }

    fn lock(&self) -> MutexGuard<'_, Stream> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn agora_event(
        &self,
        event: WatchEvent,
        events: &mpsc::UnboundedSender<WatchEvent>,
    ) {
        let mut s = self.lock();
        match event {
            WatchEvent::Published if s.phase == Phase::Offline => s.phase = Phase::NeedKey,
            WatchEvent::Unpublished(_) if s.phase != Phase::Rejoining => s.reset(Phase::Offline),
            WatchEvent::PeersReset | WatchEvent::Reconnecting => s.reset(Phase::Rejoining),
            WatchEvent::RoomState(0) if s.phase == Phase::Rejoining => s.phase = Phase::NeedKey,
            _ => {}
        }
        let _ = events.send(event);
    }

    pub(super) fn need_key(&self) {
        let mut s = self.lock();
        if matches!(s.phase, Phase::Queued | Phase::Playing) {
            s.reset(Phase::NeedKey);
        }
    }

    pub(super) fn waiting(&self) -> bool {
        self.pending().is_some()
    }

    pub(super) fn pending(&self) -> Option<u64> {
        let s = self.lock();
        (s.phase == Phase::NeedKey).then_some(s.generation)
    }

    pub(super) fn playing(&self) -> bool {
        self.lock().phase == Phase::Playing
    }

    pub(super) fn current(&self, generation: u64) -> bool {
        let s = self.lock();
        s.generation == generation && matches!(s.phase, Phase::Queued | Phase::Playing)
    }

    fn enqueue(&self, key: bool, send: impl FnOnce(u64) -> bool) -> Result<(), u64> {
        let mut s = self.lock();
        match s.phase {
            Phase::Queued | Phase::Playing => {}
            Phase::NeedKey if key => {}
            _ => return Ok(()),
        }
        if !send(s.generation) {
            s.reset(Phase::NeedKey);
            return Err(s.generation);
        }
        if s.phase == Phase::NeedKey {
            s.phase = Phase::Queued;
        }
        Ok(())
    }

    fn delivered(&self, generation: u64) -> bool {
        let mut s = self.lock();
        if s.generation != generation || s.phase != Phase::Queued {
            return false;
        }
        s.phase = Phase::Playing;
        true
    }

    fn failed(&self, generation: u64) -> Option<u64> {
        let mut s = self.lock();
        if s.generation != generation {
            return None;
        }
        s.reset(Phase::NeedKey);
        Some(s.generation)
    }

    #[cfg(test)]
    pub(super) fn pass(&self, key: bool) -> (bool, bool) {
        let mut accepted = None;
        self.enqueue(key, |id| {
            accepted = Some(id);
            true
        })
        .unwrap();
        (
            accepted.is_some(),
            accepted.is_some_and(|id| self.delivered(id)),
        )
    }
}

pub(super) fn forwarder(
    frames: Frames,
    gate: Arc<Gate>,
    need_key: mpsc::UnboundedSender<u64>,
    seen: mpsc::UnboundedSender<u64>,
) -> (
    impl Fn(&Frame<'_>) + Send + Sync,
    std::thread::JoinHandle<()>,
) {
    let (tx, rx) = sync_channel::<(u64, Vec<u8>)>(QUEUE);
    let input = gate.clone();
    let retry = need_key.clone();
    let on_frame = move |f: &Frame<'_>| {
        if let Err(id) = input.enqueue(f.key, |id| tx.try_send((id, pack(f))).is_ok()) {
            let _ = retry.send(id);
        }
    };
    let handle = std::thread::spawn(move || {
        let mut failing = false;
        for (id, msg) in rx {
            if !gate.current(id) {
                continue;
            }
            match frames.send(msg) {
                Ok(()) => {
                    failing = false;
                    if gate.delivered(id) {
                        let _ = seen.send(id);
                    }
                }
                Err(e) => {
                    if !failing {
                        log::warn!("屏幕共享画面发送失败：{e}");
                        failing = true;
                    }
                    if let Some(next) = gate.failed(id) {
                        let _ = need_key.send(next);
                    }
                }
            }
        }
    });
    (on_frame, handle)
}
