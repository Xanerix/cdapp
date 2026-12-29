use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::json;
use tauri::AppHandle;
use tokio::sync::mpsc;
use tokio::time::timeout;

use crate::audio::{
    capture,
    mixer::Mixer,
    output::{OutputEvent, Playback, Sink},
};
use crate::kook::voice::peer::Media;
use crate::voice_native;

#[derive(Serialize)]
pub struct Checks {
    codec: bool,
    playback: bool,
    webrtc: bool,
    agora: bool,
    issue: Option<String>,
}

// Only in memory. Exercise the actual encoder, jitter buffer, decoder and
// mixer with a non-silent signal so a zero-filled decoder cannot pass.
fn codec() -> bool {
    let Ok(mut encoder) = capture::encoder() else {
        return false;
    };
    let mut mixer = Mixer::default();
    mixer.add_track(1, "local");
    let mut input = [0i16; 960];
    for (i, v) in input.iter_mut().enumerate() {
        *v = if i % 79 == 0 { 8000 } else { 0 };
    }
    let mut packet = [0u8; 1500];
    let mut output = [0f32; 960];
    let mut heard = false;
    for seq in 0..16u16 {
        let Ok(size) = encoder.encode(&input, &mut packet) else {
            return false;
        };
        mixer.push(
            1,
            seq,
            u32::from(seq) * 960,
            bytes::Bytes::copy_from_slice(&packet[..size]),
        );
        mixer.render(&mut output);
        heard |= output.iter().any(|v| v.abs() > 0.001);
    }
    heard
}

async fn playback() -> bool {
    let (tx, mut rx) = mpsc::unbounded_channel();
    // The real audio output only receives an empty (silent) mixer.
    let stream = Playback::start(
        Sink::Device(None),
        Arc::new(Mutex::new(Mixer::default())),
        1,
        tx,
    );
    let ready = matches!(
        timeout(Duration::from_secs(5), rx.recv()).await,
        Ok(Some(OutputEvent::Started { .. }))
    );
    stream.stop().await;
    ready
}

async fn webrtc() -> bool {
    let (tx, _rx) = mpsc::unbounded_channel();
    let Ok(media) = Media::new(tx, None).await else {
        return false;
    };
    let ok = !media.fingerprint().is_empty() && !media.offer().mid.is_empty();
    media.close().await;
    ok
}

async fn agora(app: &AppHandle, generation: u64) -> Result<(), String> {
    let mut events = voice_native::subscribe();
    voice_native::prepare(app, generation, false, true, 100)
        .await
        .map_err(|e| e.to_string())?;
    let ready = async {
        voice_native::call("probeRtc", json!({"generation":generation}))
            .await
            .map_err(|e| e.to_string())?;
        match timeout(Duration::from_secs(2), events.recv()).await {
            Ok(Ok(msg)) if msg["type"] == "probe" && msg["generation"] == generation => Ok(()),
            Ok(Ok(_)) => Err("语音组件回调格式不匹配".into()),
            _ => Err("未收到语音组件回调".into()),
        }
    }
    .await;
    voice_native::finish(generation).await;
    ready
}

pub async fn run(app: &AppHandle, generation: u64) -> Checks {
    let codec = codec();
    let playback = playback().await;
    let webrtc = timeout(Duration::from_secs(6), webrtc())
        .await
        .unwrap_or(false);
    let issue = agora(app, generation).await.err();
    Checks {
        codec,
        playback,
        webrtc,
        agora: issue.is_none(),
        issue,
    }
}
