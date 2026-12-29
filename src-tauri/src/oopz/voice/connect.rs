use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;

use super::OopzVoiceContext;
use super::ctl::{JoinWait, await_with_offline_ctl, wait_for_join};
use super::lane::{VOICE_RETIRE_TIMEOUT, VoiceNativeLane};
use super::pcm::normalize_downlink_pcm;
use super::room::{enter_room, exit_room, parse_entered, resolve_initial_peers};
use super::session::{ConnectedInit, run_connected};
use crate::audio::mixer::Mixer;
use crate::share::bridge::agora::{Voice as AgoraVoice, VoiceEvent as AgoraEvent, VoiceSink};
use crate::voice::{Ctl, EndReason, Lost, MicPrefs, Outcome, Prefs, Sink, prefs_get, supervise};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) type UidByAuid = Arc<Mutex<HashMap<u32, String>>>;

pub(super) async fn drive(
    ctx: OopzVoiceContext,
    ctl: mpsc::UnboundedReceiver<Ctl>,
    sink: Sink,
    prefs: Prefs,
) {
    let (s, p) = (sink.clone(), prefs.clone());
    let step = move |mut ctl: mpsc::UnboundedReceiver<Ctl>| {
        let (ctx, sink, prefs) = (ctx.clone(), s.clone(), p.clone());
        async move {
            let outcome = Box::pin(attempt(&ctx, &mut ctl, &sink, &prefs)).await;
            (outcome, ctl)
        }
    };
    supervise(ctl, &sink, &prefs, step).await;
}

static VOICE_NATIVE: OnceLock<VoiceNativeLane> = OnceLock::new();

pub(super) fn voice_native() -> &'static VoiceNativeLane {
    VOICE_NATIVE.get_or_init(VoiceNativeLane::new)
}

pub(super) fn sync_mixer_prefs(mixer: &Mutex<Mixer>, p: &MicPrefs) {
    if let Ok(mut m) = mixer.lock() {
        m.set_volumes(&p.volumes);
        m.set_denoised(&p.denoised);
        m.set_master(p.master);
    }
}

pub(super) fn classify_join_event(ev: &AgoraEvent) -> Option<JoinWait> {
    match ev {
        AgoraEvent::Joined(_) => Some(JoinWait::Ready),
        AgoraEvent::Error(code) => Some(JoinWait::Failed(format!("Agora 错误 {code}"))),
        AgoraEvent::ConnectionState { state: 5, reason } => {
            Some(JoinWait::Lost(format!("Agora 连接失败：{reason}")))
        }
        _ => None,
    }
}

async fn fail_before_voice(ctx: &OopzVoiceContext, outcome: Outcome) -> Outcome {
    exit_room(ctx).await;
    outcome
}

fn create_mixer(
    prefs: &Prefs,
    initial_uid_map: HashMap<u32, String>,
) -> (Arc<Mutex<Mixer>>, UidByAuid) {
    let mixer = Arc::new(Mutex::new(Mixer::with_decoder(|| None)));
    let p = prefs_get(prefs);
    if let Ok(mut m) = mixer.lock() {
        m.set_denoise_base(p.denoise.clone());
        for (auid, uid) in &initial_uid_map {
            m.ensure_pcm_track(*auid, uid);
        }
    }
    sync_mixer_prefs(&mixer, &p);
    (mixer, Arc::new(Mutex::new(initial_uid_map)))
}

fn make_voice_sink(
    events: mpsc::UnboundedSender<AgoraEvent>,
    mixer: &Arc<Mutex<Mixer>>,
    uid_by_auid: &UidByAuid,
) -> VoiceSink {
    let mixer_cb = mixer.clone();
    let uid_map_cb = uid_by_auid.clone();
    VoiceSink {
        events,
        pcm: Box::new(move |auid, samples, rate, channels| {
            let peer_uid = uid_map_cb
                .lock()
                .ok()
                .and_then(|g| g.get(&auid).cloned())
                .unwrap_or_else(|| auid.to_string());
            let pcm = normalize_downlink_pcm(samples, rate, channels);
            if let Ok(mut m) = mixer_cb.lock() {
                m.ensure_pcm_track(auid, &peer_uid);
                m.push_pcm_i16(auid, &pcm);
            }
        }),
    }
}

async fn attempt(
    ctx: &OopzVoiceContext,
    ctl: &mut mpsc::UnboundedReceiver<Ctl>,
    sink: &Sink,
    prefs: &Prefs,
) -> Outcome {
    log::info!(
        "OOPZ 语音加入开始 area={} channel={}",
        ctx.area_id,
        ctx.channel_id
    );
    let Some(ready) =
        await_with_offline_ctl(crate::share::agora_sdk::ensure_ready(), ctl, sink, prefs).await
    else {
        return Outcome::End(EndReason::Left, None);
    };
    if let Err(e) = ready {
        log::warn!("OOPZ 语音 Agora SDK 未就绪：{e}");
        return Outcome::End(EndReason::JoinFailed, Some(e.to_string()));
    }
    let entered = match enter_room(ctx, ctl, sink, prefs).await {
        Ok(entered) => entered,
        Err(outcome) => return outcome,
    };
    attempt_entered(ctx, &entered, ctl, sink, prefs).await
}

fn join_wait_outcome(wait: JoinWait) -> Option<Outcome> {
    match wait {
        JoinWait::Ready => None,
        JoinWait::Left => Some(Outcome::End(EndReason::Left, None)),
        JoinWait::Lost(message) => Some(Outcome::Lost(Lost {
            message,
            urgent: false,
            stable: false,
        })),
        JoinWait::Failed(message) => Some(Outcome::End(EndReason::JoinFailed, Some(message))),
    }
}

async fn attempt_entered(
    ctx: &OopzVoiceContext,
    entered: &Value,
    ctl: &mut mpsc::UnboundedReceiver<Ctl>,
    sink: &Sink,
    prefs: &Prefs,
) -> Outcome {
    let (app_id, room_id, token, server_disabled) = match parse_entered(entered) {
        Ok(v) => v,
        Err(outcome) => return fail_before_voice(ctx, outcome).await,
    };

    let Some((initial_peers, initial_uid_map, _initial_auid_map)) =
        await_with_offline_ctl(resolve_initial_peers(ctx), ctl, sink, prefs).await
    else {
        return fail_before_voice(ctx, Outcome::End(EndReason::Left, None)).await;
    };

    let (mixer, uid_by_auid) = create_mixer(prefs, initial_uid_map);
    let (agora_tx, mut agora_rx) = mpsc::unbounded_channel();
    let sink_join = make_voice_sink(agora_tx, &mixer, &uid_by_auid);

    let (app_c, room_c, pid_c, tok_c) = (app_id, room_id, ctx.self_pid.clone(), token);
    let Some(joined_res) = await_with_offline_ctl(
        voice_native().start(move || AgoraVoice::join(&app_c, &room_c, &pid_c, &tok_c, sink_join)),
        ctl,
        sink,
        prefs,
    )
    .await
    else {
        return fail_before_voice(ctx, Outcome::End(EndReason::Left, None)).await;
    };
    let voice = match joined_res {
        Some(Ok(v)) => v,
        Some(Err(e)) => {
            log::warn!("OOPZ AgoraVoice::join 失败：{e}");
            return fail_before_voice(
                ctx,
                Outcome::End(EndReason::JoinFailed, Some(e.to_string())),
            )
            .await;
        }
        None => {
            log::warn!("OOPZ 语音原生线程启动任务失败");
            return fail_before_voice(
                ctx,
                Outcome::End(EndReason::JoinFailed, Some("语音启动任务失败".into())),
            )
            .await;
        }
    };

    let bus_rx = ctx.cache.subscribe_voice_bus();
    let fail_outcome = join_wait_outcome(
        wait_for_join(&mut agora_rx, CONNECT_TIMEOUT, ctl, sink, prefs, |ev| {
            classify_join_event(&ev)
        })
        .await,
    );
    if let Some(outcome) = fail_outcome {
        if !matches!(outcome, Outcome::End(EndReason::Left, _)) {
            log::warn!("OOPZ 语音等待房间就绪异常：{outcome:?}");
        }
        let _ = tokio::join!(
            voice_native().retire_wait(voice, VOICE_RETIRE_TIMEOUT),
            exit_room(ctx),
        );
        return outcome;
    }

    let init = ConnectedInit {
        voice,
        mixer,
        uid_by_auid,
        initial_peers,
        server_disabled,
        agora_rx,
        bus_rx,
    };
    run_connected(ctx, init, ctl, sink, prefs).await
}
