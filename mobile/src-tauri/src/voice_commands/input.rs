use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicU8, Ordering},
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, watch};

use super::MobileVoice;
use crate::audio::{
    capture::{AudioUplink, Capture, CaptureEvent, PcmUplink, Source, Talk},
    denoise::Denoise,
    dsp::{self, Gain},
};
use crate::error::{AppError, AppResult};
use crate::platform::Platform;
use crate::{storage, voice_native};

#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct Settings {
    pub gain: u16,
    pub denoise: bool,
}

impl Settings {
    fn path(app: &AppHandle, platform: Platform) -> AppResult<PathBuf> {
        let file = match platform {
            Platform::Kook => "voice-input-kook.json",
            Platform::Oopz => "voice-input-oopz.json",
        };
        Ok(app
            .path()
            .app_config_dir()
            .map_err(|_| AppError::Other("无法读取语音设置目录".into()))?
            .join(file))
    }

    pub fn load(app: &AppHandle, platform: Platform) -> Self {
        Self::path(app, platform)
            .ok()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .unwrap_or(Self {
                gain: if platform == Platform::Kook { 150 } else { 100 },
                denoise: true,
            })
            .bounded()
    }

    fn bounded(self) -> Self {
        Self {
            gain: self.gain.clamp(50, dsp::MAX_GAIN),
            ..self
        }
    }
}

pub async fn configure(
    app: &AppHandle,
    voice: &MobileVoice,
    platform: Platform,
    next: Option<Settings>,
) -> AppResult<Settings> {
    let slot = voice.0.lock().await;
    let Some(input) = next.map(Settings::bounded) else {
        return Ok(Settings::load(app, platform));
    };
    if let Some(s) = slot
        .session
        .as_ref()
        .filter(|s| !s.is_finished() && s.platform == platform)
    {
        if platform == Platform::Oopz {
            voice_native::call(
                "inputGain",
                json!({"generation":s.generation, "gain":input.gain}),
            )
            .await?;
        } else {
            slot.gain.set(input.gain);
            slot.denoise.set(input.denoise);
        }
    }
    if platform == Platform::Kook
        && let Some(probe) = &slot.probe
    {
        probe.gain.set(input.gain);
        probe.denoise.set(input.denoise);
    }
    storage::write(
        &Settings::path(app, platform)?,
        &serde_json::to_vec(&input)?,
    )?;
    Ok(input)
}

pub(super) struct Probe {
    pub request: u64,
    pub stop: watch::Sender<bool>,
    gain: Gain,
    denoise: Denoise,
}

// No network, loopback or recording. Only a single numeric peak survives a frame.
#[derive(Default)]
struct Peak(AtomicU8);
impl PcmUplink for Peak {
    fn write_pcm(&self, _: &[i16], _: Duration, level: u8, _: u16) -> Result<(), String> {
        self.0.fetch_max(dsp::meter(level), Ordering::Relaxed);
        Ok(())
    }
}

#[derive(Clone, Copy, Default, Serialize)]
pub struct Levels {
    request: u64,
    input: u8,
    output: u8,
}

async fn sample(
    app: &AppHandle,
    request: u64,
    generation: u64,
    gain: Gain,
    denoise: Denoise,
    mut stop: watch::Receiver<bool>,
) -> AppResult<Levels> {
    let mut peak = Levels {
        request,
        ..Levels::default()
    };
    voice_native::prepare(app, generation, true, true, gain.percent()).await?;
    tokio::select! {
        biased;
        _ = stop.changed() => return Err(AppError::Cancelled),
        permission = voice_native::permission(generation, 0) => permission?,
    };
    if *stop.borrow() {
        return Err(AppError::Cancelled);
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    let post = Arc::new(Peak::default());
    let capture = Capture::start(
        Source::Device(None),
        gain,
        denoise.clone(),
        AudioUplink::Pcm(post.clone()),
        Talk::default(),
        generation,
        tx,
    );
    let timer = tokio::time::sleep(Duration::from_secs(8));
    tokio::pin!(timer);
    let mut frames = false;
    let result = loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break Err(AppError::Cancelled),
            _ = &mut timer => break if frames { Ok(peak) } else { Err(AppError::Other("没有收到麦克风音频，请检查权限或设备占用".into())) },
            event = rx.recv() => match event {
                Some(CaptureEvent::Level{..}) => {
                    frames = true;
                    let input = denoise.input_level();
                    let output = post.0.swap(0,Ordering::Relaxed);
                    peak.input = peak.input.max(input);
                    peak.output = peak.output.max(output);
                    let _ = app.emit("voice://sample", Levels { request, input, output });
                }
                Some(CaptureEvent::Started{..}) => {}
                Some(CaptureEvent::Failed{message,..}) => break Err(AppError::Other(message)),
                None => break Err(AppError::Other("麦克风已断开".into())),
            }
        }
    };
    capture.stop().await;
    result
}

pub async fn test(app: &AppHandle, voice: &MobileVoice, request: u64) -> AppResult<Levels> {
    let (stop, rx) = watch::channel(false);
    let gain = Gain::default();
    let denoise = Denoise::with_meter();
    let generation = {
        let mut slot = voice.0.lock().await;
        if slot.busy() {
            return Err(AppError::Other("请先结束语音或检测".into()));
        }
        let input = Settings::load(app, Platform::Kook);
        gain.set(input.gain);
        denoise.set(input.denoise);
        slot.generation += 1;
        slot.probe = Some(Probe {
            request,
            stop,
            gain: gain.clone(),
            denoise: denoise.clone(),
        });
        slot.generation
    };
    let result = sample(app, request, generation, gain, denoise, rx).await;
    voice_native::finish(generation).await;
    let mut slot = voice.0.lock().await;
    if slot.generation == generation {
        slot.probe = None;
    }
    result
}
