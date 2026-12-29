//! Single voice session with an Android foreground service. Both providers share the desktop session,
//! event and account contracts. Mobile never restores an open microphone.
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::audio::capture::Talk;
use crate::audio::{denoise::Denoise, dsp::Gain, mic::MicStatus};
use crate::commands::{AppState, resolve_platform_for_channel};
use crate::error::{AppError, AppResult};
use crate::platform::Platform;
use crate::voice::{EndReason, MicPrefs, Phase, Sink, VoiceEvent, VoiceSession};
use crate::voice_gate::MicGate;
use crate::voice_native;

mod input;

#[derive(Default)]
pub struct MobileVoice(tokio::sync::Mutex<Slot>);

#[derive(Default)]
struct Slot {
    latest: u64,
    generation: u64,
    mic: Arc<Mutex<MicGate>>,
    talk: Talk,
    gain: Gain,
    denoise: Denoise,
    probe: Option<input::Probe>,
    session: Option<VoiceSession>,
}

impl Slot {
    fn busy(&self) -> bool {
        self.probe.is_some() || self.session.as_ref().is_some_and(|s| !s.is_finished())
    }

    fn session(&self, generation: u64) -> AppResult<&VoiceSession> {
        self.session
            .as_ref()
            .filter(|s| s.generation == generation && !s.is_finished())
            .ok_or(AppError::Cancelled)
    }

    async fn close(&mut self) {
        self.talk.set(false);
        if let Some(test) = &self.probe {
            test.stop.send_replace(true);
        }
        if let Some(session) = self.session.take() {
            session.leave().await;
            voice_native::finish(self.generation).await;
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    channel_id: String,
    generation: u64,
    event: VoiceEvent,
}

#[tauri::command]
pub async fn voice_join(
    channel_id: String,
    request: u64,
    password: Option<String>,
    platform: Option<Platform>,
    app: AppHandle,
    state: State<'_, Mutex<AppState>>,
    voice: State<'_, MobileVoice>,
) -> AppResult<u64> {
    let platform = resolve_platform_for_channel(&state, &channel_id, platform)?;
    {
        let mut slot = voice.0.lock().await;
        if request <= slot.latest {
            return Err(AppError::Cancelled);
        }
        slot.latest = request;
        // Do not transmit to an old channel while resolving a new one.
        slot.close().await;
    }
    let prepared = platform
        .backend()
        .prepare_voice_join(&state, &channel_id)
        .await?;
    // Notification permission is optional. Do not hold the slot mutex while Android prompts.
    let _ = voice_native::call("callNotifications", serde_json::json!({})).await;
    let mut slot = voice.0.lock().await;
    if request != slot.latest {
        return Err(AppError::Cancelled);
    }
    prepared.still_valid(&state)?;
    if slot.probe.is_some() {
        return Err(AppError::Other("麦克风检测正在停止，请稍后重试".into()));
    }
    slot.generation += 1;
    let generation = slot.generation;
    let settings = input::Settings::load(&app, platform);
    voice_native::prepare(
        &app,
        generation,
        platform == Platform::Kook,
        false,
        settings.gain,
    )
    .await?;
    if let Err(e) = prepared.still_valid(&state) {
        voice_native::finish(generation).await;
        return Err(e);
    }
    let unauthorized = prepared.unauthorized_handler(app.clone());
    let channel = channel_id.clone();
    slot.talk = Talk::default();
    slot.talk.set(false);
    slot.gain = Gain::default();
    slot.gain.set(settings.gain);
    slot.denoise = Denoise::default();
    slot.denoise.set(settings.denoise);
    slot.mic = Arc::default();
    let mic = slot.mic.clone();
    let talk = slot.talk.clone();
    let (notice, mut notices) = tokio::sync::mpsc::unbounded_channel();
    tauri::async_runtime::spawn(async move {
        while let Some((phase, muted, ticket)) = notices.recv().await {
            voice_native::status(generation, phase, muted, ticket).await;
        }
    });
    let sink: Sink = Arc::new(move |event| {
        let revoked = match &event {
            VoiceEvent::State { phase, .. } => mic
                .lock()
                .is_ok_and(|mut m| m.connection(*phase == Phase::Connected)),
            VoiceEvent::Joined { me, .. } => mic
                .lock()
                .is_ok_and(|mut m| m.joined(&me.id, me.permission_say, me.server_mute)),
            VoiceEvent::PeerChanged { patch } => mic
                .lock()
                .is_ok_and(|mut m| m.patch(&patch.id, patch.permission_say, patch.server_mute)),
            _ => false,
        };
        if revoked {
            talk.set(false);
            control(&app, generation, false);
        }
        match &event {
            VoiceEvent::State { phase, .. } if *phase != Phase::Disconnected => {
                let _ = notice.send((Some(*phase), false, 0));
            }
            VoiceEvent::Mic { status, muted, .. }
                if *muted || !matches!(status, MicStatus::Starting | MicStatus::Active) =>
            {
                if let Ok(gate) = mic.lock() {
                    let _ = notice.send((None, true, gate.ticket()));
                }
            }
            _ => {}
        }
        let expired = match &event {
            VoiceEvent::State {
                reason: Some(EndReason::Unauthorized),
                message,
                ..
            } => Some(message.clone().unwrap_or_default()),
            _ => None,
        };
        let _ = app.emit(
            "voice://event",
            Payload {
                channel_id: channel.clone(),
                generation,
                event,
            },
        );
        if let Some(message) = expired {
            unauthorized(message);
        }
    });
    let prefs = MicPrefs {
        muted: true,
        gain: slot.gain.clone(),
        denoise: slot.denoise.clone(),
        talk: slot.talk.clone(),
        password: password.filter(|v| !v.is_empty()),
        ..MicPrefs::default()
    };
    let session = prepared.start(channel_id, generation, sink, prefs);
    let ended = session.ended();
    tauri::async_runtime::spawn(async move {
        ended.wait().await;
        voice_native::finish(generation).await;
    });
    slot.session = Some(session);
    Ok(generation)
}

async fn leave(voice: &MobileVoice, request: Option<u64>, platform: Option<Platform>) {
    let mut slot = voice.0.lock().await;
    if platform.is_some_and(|p| slot.session.as_ref().is_some_and(|s| s.platform != p)) {
        return;
    }
    if let Some(request) = request {
        if request < slot.latest {
            return;
        }
        slot.latest = request;
    }
    slot.close().await;
}

#[tauri::command]
pub async fn voice_leave(
    request: Option<u64>,
    platform: Option<Platform>,
    voice: State<'_, MobileVoice>,
) -> AppResult<()> {
    leave(&voice, request, platform).await;
    Ok(())
}

#[tauri::command]
pub async fn voice_wake(voice: State<'_, MobileVoice>) -> AppResult<()> {
    if let Some(s) = &voice.0.lock().await.session {
        s.control().wake();
    }
    Ok(())
}

pub(crate) fn wake_voice(app: &AppHandle, platform: Platform) {
    if let Ok(slot) = app.state::<MobileVoice>().0.try_lock()
        && let Some(session) = &slot.session
        && session.platform == platform
    {
        session.control().wake();
    }
}

pub(crate) fn stop_voice_for(app: &AppHandle, platform: Option<Platform>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        leave(&app.state::<MobileVoice>(), None, platform).await;
    });
}

pub(crate) async fn logout(app: &AppHandle, platform: Platform) {
    leave(&app.state::<MobileVoice>(), None, Some(platform)).await;
}

async fn set_mic(voice: &MobileVoice, generation: u64, paused: bool) -> AppResult<()> {
    let ticket = {
        let slot = voice.0.lock().await;
        slot.session(generation)?;
        if paused {
            slot.talk.set(false);
        }
        slot.mic
            .lock()
            .map_err(|_| AppError::Cancelled)?
            .begin(paused)
            .ok_or_else(|| AppError::Other("当前无法开麦，请检查连接和频道权限".into()))?
    };
    if !paused {
        // System UI can outlive a channel change, logout or a trip to the background.
        voice_native::permission(generation, ticket).await?;
    }
    let control = {
        let slot = voice.0.lock().await;
        let session = slot.session(generation)?;
        let mic = slot.mic.lock().map_err(|_| AppError::Cancelled)?;
        mic.current(ticket).then(|| {
            slot.talk.set(!paused);
            session.control()
        })
    };
    let Some(control) = control else {
        voice_native::status(generation, None, true, ticket).await;
        return Err(AppError::Cancelled);
    };
    let result = control.pause(paused).await;
    if paused || result.is_err() {
        voice_native::status(generation, None, true, ticket).await;
    }
    if result.is_err() && !paused {
        let slot = voice.0.lock().await;
        if slot.generation == generation && slot.mic.lock().is_ok_and(|m| m.current(ticket)) {
            slot.talk.set(false);
        }
    }
    result
}

#[tauri::command]
pub async fn voice_set_mic(
    generation: u64,
    paused: bool,
    voice: State<'_, MobileVoice>,
) -> AppResult<()> {
    set_mic(&voice, generation, paused).await
}

pub(crate) fn control(app: &AppHandle, generation: u64, leave: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let voice = app.state::<MobileVoice>();
        {
            let mut slot = voice.0.lock().await;
            if slot.generation != generation {
                return;
            }
            if leave || slot.probe.is_some() {
                slot.close().await;
                return;
            }
        }
        let _ = set_mic(&voice, generation, true).await;
    });
}

#[tauri::command]
pub async fn voice_input(
    app: AppHandle,
    voice: State<'_, MobileVoice>,
    platform: Platform,
    settings: Option<input::Settings>,
) -> AppResult<input::Settings> {
    input::configure(&app, &voice, platform, settings).await
}

#[tauri::command]
pub async fn voice_mic_test(
    app: AppHandle,
    voice: State<'_, MobileVoice>,
    request: u64,
) -> AppResult<input::Levels> {
    input::test(&app, &voice, request).await
}

#[tauri::command]
pub async fn voice_mic_test_stop(voice: State<'_, MobileVoice>, request: u64) -> AppResult<()> {
    let slot = voice.0.lock().await;
    if let Some(probe) = &slot.probe
        && probe.request == request
    {
        probe.stop.send_replace(true);
    }
    Ok(())
}

mod check;

/// Local, receive-only diagnostics. Never enrolls in a room or opens an input stream.
#[tauri::command]
pub async fn voice_check(
    app: AppHandle,
    voice: State<'_, MobileVoice>,
) -> AppResult<check::Checks> {
    let busy = || AppError::Other("请先退出语音频道再检测".into());
    let mut slot = voice.0.try_lock().map_err(|_| busy())?;
    if slot.busy() {
        return Err(busy());
    }
    slot.generation += 1;
    Ok(check::run(&app, slot.generation).await)
}
