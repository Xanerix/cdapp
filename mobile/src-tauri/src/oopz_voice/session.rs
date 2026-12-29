use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant, SystemTime};

use futures_util::{FutureExt, StreamExt, future::BoxFuture, stream::FuturesUnordered};
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use super::{Bus, Controls, Events, JoinedRoom, OopzVoiceBusEvent as BusEvent, left, update};
use crate::audio::mic::MicStatus;
use crate::error::{AppError, AppResult};
use crate::oopz::voice::{
    check_voice_health, encode_data_stream_msg, on_agora_connection_state, on_wake,
    parse_data_stream_msg, room,
};
use crate::voice::{
    Ctl, EndReason, Outcome, Peer, PeerPatch, Phase, VoiceEvent, health::Health, lost, mute_prefs,
    offline_ctl, output_event,
};

struct Session<'a> {
    room: &'a JoinedRoom<'a>,
    disabled_until: i64,
    muted: bool,
    peers: HashSet<String>,
    ids: HashMap<u32, String>,
    speaking: HashMap<String, Instant>,
    last_speaking: Vec<String>,
    health: Health,
    connected: Instant,
    starting: Option<Instant>,
}

impl Session<'_> {
    fn emit(&self, event: VoiceEvent) {
        (self.room.sink)(event);
    }

    fn mic(&self, status: MicStatus, message: Option<String>) {
        self.emit(VoiceEvent::Mic {
            status,
            muted: self.muted,
            device: None,
            message,
        });
    }

    async fn signal(&self) {
        let data = encode_data_stream_msg(
            &self.room.ctx.self_uid,
            u64::from(self.room.uid),
            self.muted,
            false,
        );
        if let Ok(data) = String::from_utf8(data) {
            let _ = update(self.room.id, json!({"op":"signal", "data":data})).await;
        }
    }

    async fn mute(&mut self, muted: bool) -> AppResult<()> {
        if !muted && self.disabled_until > room::now_ms() {
            return Err(AppError::Other("管理员已禁麦".into()));
        }
        if !muted && !crate::voice::prefs_get(self.room.prefs).talk.open() {
            return Err(AppError::Cancelled);
        }
        let result = update(self.room.id, json!({"op":"publish", "on":!muted})).await;
        self.muted = muted || result.is_err();
        mute_prefs(self.room.prefs, self.muted);
        self.starting = (!self.muted).then(Instant::now);
        if self.muted {
            self.speaking.remove(&self.room.ctx.self_uid);
            self.emit(VoiceEvent::MicLevel { level: 0 });
        }
        match &result {
            Err(e) => self.mic(MicStatus::Error, Some(e.to_string())),
            Ok(()) if self.muted => self.mic(MicStatus::Muted, None),
            Ok(()) => self.mic(MicStatus::Starting, None),
        }
        self.signal().await;
        result
    }

    async fn disabled(&mut self, until: i64) -> Result<(), Outcome> {
        let denied = until > room::now_ms();
        self.disabled_until = if denied { until } else { 0 };
        if denied && !self.muted {
            self.mute(true).await.map_err(|e| lost(e.to_string()))?;
        }
        self.emit(VoiceEvent::PeerChanged {
            patch: PeerPatch {
                id: self.room.ctx.self_uid.clone(),
                permission_say: Some(!denied),
                server_mute: Some(denied),
                mic_off: Some(self.muted),
                ..PeerPatch::default()
            },
        });
        Ok(())
    }

    fn add(&mut self, uid: String, name: String, avatar: String) {
        if uid != self.room.ctx.self_uid && self.peers.insert(uid.clone()) {
            self.emit(VoiceEvent::PeerJoined {
                peer: room::make_remote_peer(uid, name, avatar),
            });
        }
    }

    fn remove(&mut self, uid: String) {
        self.ids.retain(|_, v| *v != uid);
        self.speaking.remove(&uid);
        if self.peers.remove(&uid) {
            self.emit(VoiceEvent::PeerLeft { id: uid });
        }
    }

    async fn bus(&mut self, event: BusEvent) -> Result<(), Outcome> {
        let ctx = self.room.ctx;
        match event {
            BusEvent::VoiceDisabled { area, disable_to } if area == ctx.area_id => {
                self.disabled(disable_to).await?;
            }
            BusEvent::Kicked { area, channel }
                if channel == ctx.channel_id && (area.is_empty() || area == ctx.area_id) =>
            {
                return Err(Outcome::End(
                    EndReason::Kicked,
                    Some("已被移出语音频道".into()),
                ));
            }
            BusEvent::Moved { area, to } if area == ctx.area_id && to != ctx.channel_id => {
                return Err(Outcome::End(EndReason::Replaced, None));
            }
            BusEvent::PeerState {
                area,
                channel,
                uid,
                joined,
            } if area == ctx.area_id && channel == ctx.channel_id && uid != ctx.self_uid => {
                if !joined {
                    self.remove(uid);
                } else if let Some(p) = ctx.cache.person(&uid) {
                    if let Ok(auid) = p.common_id.parse().or_else(|_| p.pid.parse()) {
                        self.ids.insert(auid, uid.clone());
                    }
                    self.add(uid, p.name, p.avatar);
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn data(&self, auid: u32, data: &str) {
        // Bind mute indications to the RTC sender, never to a claimed third party.
        let Some(uid) = self.ids.get(&auid) else {
            return;
        };
        let Some(msg) = parse_data_stream_msg(data.as_bytes()) else {
            return;
        };
        if !msg.uid.is_empty() && &msg.uid != uid {
            return;
        }
        self.emit(VoiceEvent::PeerChanged {
            patch: PeerPatch {
                id: uid.clone(),
                mic_off: msg.m.map(|v| v != 0),
                headset_off: msg.hm.map(|v| v != 0),
                ..PeerPatch::default()
            },
        });
    }

    fn levels(&mut self, event: &Value) {
        let until = Instant::now() + Duration::from_millis(550);
        if let Some(level) = event["local"].as_u64().filter(|_| !self.muted) {
            self.emit(VoiceEvent::MicLevel {
                level: (level.min(255) * 100 / 255) as u8,
            });
            if level >= 12 {
                self.speaking.insert(self.room.ctx.self_uid.clone(), until);
            }
        }
        for peer in event["peers"].as_array().into_iter().flatten() {
            if let Some(id) = peer.as_u64().and_then(|n| u32::try_from(n).ok())
                && let Some(uid) = self.ids.get(&id)
            {
                self.speaking.insert(uid.clone(), until);
            }
        }
    }

    async fn tick(&mut self) -> Result<(), Outcome> {
        let now = Instant::now();
        if let Some(l) =
            check_voice_health(&mut self.health, self.connected, now, SystemTime::now())
        {
            return Err(Outcome::Lost(l));
        }
        if self.disabled_until > 0 && self.disabled_until <= room::now_ms() {
            self.disabled(0).await?;
        }
        if self
            .starting
            .is_some_and(|t| t.elapsed() > Duration::from_secs(6))
        {
            self.mute(true).await.map_err(|e| lost(e.to_string()))?;
            self.mic(
                MicStatus::Error,
                Some("麦克风启动超时，请检查权限和设备占用".into()),
            );
        }
        self.speaking.retain(|_, until| *until > now);
        let mut ids: Vec<_> = self.speaking.keys().cloned().collect();
        ids.sort();
        if self.last_speaking != ids {
            self.last_speaking.clone_from(&ids);
            self.emit(VoiceEvent::Speaking { ids });
        }
        Ok(())
    }
}

pub(super) async fn run(
    room: &JoinedRoom<'_>,
    ctl: &mut Controls,
    mut bus: Bus,
    mut events: Events,
    disabled_until: i64,
    peers: Vec<Peer>,
    ids: HashMap<u32, String>,
) -> Outcome {
    let ctx = room.ctx;
    let connected = Instant::now();
    let mut state = Session {
        room,
        muted: true,
        disabled_until,
        ids,
        peers: peers.iter().map(|p| p.id.clone()).collect(),
        speaking: HashMap::new(),
        last_speaking: Vec::new(),
        starting: None,
        health: Health::default(),
        connected,
    };
    state.health.check(connected, SystemTime::now());
    let disabled = disabled_until > room::now_ms();
    let me = Peer {
        permission_say: !disabled,
        server_mute: disabled,
        mic_off: true,
        ..room::make_remote_peer(
            ctx.self_uid.clone(),
            ctx.self_name.clone(),
            ctx.self_avatar.clone(),
        )
    };
    // A rebuild always starts listen-only. Disable stale publishing intent.
    mute_prefs(room.prefs, true);
    state.emit(VoiceEvent::state(Phase::Connected, None, None));
    state.emit(VoiceEvent::Joined { me, peers });
    state.emit(output_event(false, true, None, None));
    state.mic(MicStatus::Muted, None);
    state.signal().await;

    let mut tick = tokio::time::interval(Duration::from_millis(200));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    type Resolved = (u32, (String, String, String));
    let mut resolving = FuturesUnordered::<BoxFuture<'_, Resolved>>::new();
    let mut pending = HashSet::new();
    let mut renewal = FuturesUnordered::<BoxFuture<'_, AppResult<Value>>>::new();
    loop {
        tokio::select! {
            cmd = ctl.recv() => match cmd {
                None | Some(Ctl::Leave) => return left(),
                Some(Ctl::Wake) => {
                    if let Some(l) = on_wake(&mut state.health, connected, Instant::now(), SystemTime::now()) {
                        return Outcome::Lost(l);
                    }
                }
                Some(Ctl::Mute(on, tx)) => {
                    let result = state.mute(on).await;
                    let stop = on && result.is_err();
                    let _ = tx.send(result);
                    if stop { return lost("语音设备已关闭"); }
                }
                Some(other) => offline_ctl(other, room.sink, room.prefs),
            },
            event = bus.recv() => match event {
                Ok(e) => if let Err(out) = state.bus(e).await { return out },
                Err(RecvError::Lagged(_)) => return lost("频道状态更新中断"),
                Err(RecvError::Closed) => return left(),
            },
            Some((id,(uid,name,avatar))) = resolving.next(), if !resolving.is_empty() => {
                if pending.remove(&id) {
                    state.ids.insert(id,uid.clone());
                    state.add(uid,name,avatar);
                }
            },
            Some(result) = renewal.next(), if !renewal.is_empty() => match result {
                Ok(v) => if let Err(out) = state.disabled(room::val_i64(v.get("disableVoiceTo"))).await {
                    return out;
                },
                Err(AppError::Unauthorized(m)) => return Outcome::End(EndReason::Unauthorized,Some(m)),
                Err(_) => return lost("语音凭据续期失败"),
            },
            event = events.recv() => {
                let Ok(event) = event else { return lost("语音回调已中断") };
                if event["id"].as_u64() != Some(room.id) { continue; }
                let id = event["uid"].as_u64().and_then(|n|u32::try_from(n).ok()).unwrap_or(0);
                match event["type"].as_str() {
                    Some("peer") if !state.ids.contains_key(&id) && pending.insert(id) => {
                        resolving.push(room::resolve_remote_uid(ctx,id).map(move |person| (id,person)).boxed());
                    }
                    Some("left") => {
                        pending.remove(&id);
                        if let Some(uid) = state.ids.remove(&id) { state.remove(uid); }
                    }
                    Some("data") => state.data(id,event["data"].as_str().unwrap_or("")),
                    Some("levels") => state.levels(&event),
                    Some("micActive") if !state.muted => {
                        state.starting = None;
                        state.mic(MicStatus::Active,None);
                    }
                    Some("micFailed") if !state.muted => {
                        if state.mute(true).await.is_err() { return lost("麦克风异常，语音设备已关闭") }
                        state.mic(MicStatus::Error,Some(format!("无法采集声音（{}）",event["code"])));
                    }
                    Some("renew") if renewal.is_empty() => renewal.push(room.renew().boxed()),
                    Some("connection") => {
                        let status = event["state"].as_i64().unwrap_or_default() as i32;
                        let reason = event["reason"].as_i64().unwrap_or_default() as i32;
                        if let Some(l) = on_agora_connection_state(&mut state.health,status,reason,connected,Instant::now()) {
                            return Outcome::Lost(l);
                        }
                        if status == 4 {
                            state.emit(VoiceEvent::state(Phase::Reconnecting, None, None));
                        } else if status == 3 {
                            state.emit(VoiceEvent::state(Phase::Connected, None, None));
                            state.emit(output_event(false, true, None, None));
                            if state.muted {
                                state.mic(MicStatus::Muted, None);
                            }
                        }
                    }
                    Some("rejoined") => state.signal().await,
                    Some("error") => return lost(format!("声网连接异常（{}）",event["code"])),
                    _ => {}
                }
            },
            _ = tick.tick() => if let Err(out) = state.tick().await { return out; }
        }
    }
}
