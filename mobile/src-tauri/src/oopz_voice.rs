//! OOPZ room and reconnect logic is shared with Windows. Only the RTC engine
//! and the device-side mute control differ on Android.
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use tokio::time::timeout;

use crate::error::{AppError, AppResult};
use crate::oopz::cache::OopzVoiceBusEvent;
use crate::oopz::voice::{OopzVoiceContext, await_with_offline_ctl, room, should_exit_room};
use crate::voice::{Ctl, EndReason, Outcome, Prefs, Sink, lost, prefs_get, supervise};
use crate::voice_native;

mod session;

static NEXT_ENGINE: AtomicU64 = AtomicU64::new(1);
type Controls = mpsc::UnboundedReceiver<Ctl>;
type Bus = broadcast::Receiver<OopzVoiceBusEvent>;
type Events = broadcast::Receiver<Value>;

pub(crate) async fn drive(
    ctx: OopzVoiceContext,
    generation: u64,
    ctl: Controls,
    sink: Sink,
    prefs: Prefs,
) {
    let (s, p) = (sink.clone(), prefs.clone());
    supervise(ctl, &sink, &prefs, move |mut ctl| {
        let (ctx, sink, prefs) = (ctx.clone(), s.clone(), p.clone());
        async move {
            let result = attempt(&ctx, generation, &mut ctl, &sink, &prefs).await;
            (result, ctl)
        }
    })
    .await;
}

fn left() -> Outcome {
    Outcome::End(EndReason::Left, None)
}

fn failed(message: impl Into<String>) -> Outcome {
    Outcome::End(EndReason::JoinFailed, Some(message.into()))
}

async fn update(id: u64, mut args: Value) -> AppResult<()> {
    args["id"] = id.into();
    voice_native::call("rtcUpdate", args).await
}

async fn attempt(
    ctx: &OopzVoiceContext,
    generation: u64,
    ctl: &mut Controls,
    sink: &Sink,
    prefs: &Prefs,
) -> Outcome {
    let uid = match ctx.self_pid.parse::<u32>() {
        Ok(v) if v != 0 => v,
        _ => return failed("账号缺少有效的 OOPZ 语音 ID"),
    };
    let bus = ctx.cache.subscribe_voice_bus();
    let entered = match room::enter_room(ctx, ctl, sink, prefs).await {
        Ok(v) => v,
        Err(out) => return out,
    };
    let id = NEXT_ENGINE.fetch_add(1, Ordering::Relaxed);
    let room = JoinedRoom {
        ctx,
        uid,
        generation,
        id,
        prefs,
        sink,
    };
    let result = room.run(entered, ctl, bus).await;
    // Keep native teardown independent of a slow HTTP exit. Never remove a
    // replacement session if the server already moved or kicked this user.
    let cleanup = async {
        if should_exit_room(&result) {
            room::exit_room(ctx).await;
        }
    };
    let _ = tokio::join!(update(id, json!({"op":"leave"})), cleanup);
    result
}

struct JoinedRoom<'a> {
    ctx: &'a OopzVoiceContext,
    uid: u32,
    generation: u64,
    id: u64,
    prefs: &'a Prefs,
    sink: &'a Sink,
}

impl JoinedRoom<'_> {
    async fn run(&self, entered: Value, ctl: &mut Controls, bus: Bus) -> Outcome {
        let (app, room_id, token, _) = match room::parse_entered(&entered) {
            Ok(parts) => parts,
            Err(out) => return out,
        };
        let disabled_until = room::val_i64(entered.get("disableVoiceTo"));
        let mut events = voice_native::subscribe();
        let args = json!({
            "generation": self.generation, "id": self.id, "appId": app,
            "room": room_id, "token": token, "uid": self.uid
        });
        let wait = async {
            voice_native::call("rtcJoin", args)
                .await
                .map_err(|e| failed(e.to_string()))?;
            loop {
                let event = events.recv().await.map_err(|_| lost("语音回调已中断"))?;
                if event["id"].as_u64() != Some(self.id) {
                    continue;
                }
                match event["type"].as_str() {
                    Some("joined") => return Ok(()),
                    Some("error") => {
                        return Err(failed(format!("声网连接失败（{}）", event["code"])));
                    }
                    Some("connection") if event["state"] == 5 => {
                        return Err(lost(format!("语音连接失败（{}）", event["reason"])));
                    }
                    _ => {}
                }
            }
        };
        match await_with_offline_ctl(
            timeout(Duration::from_secs(15), wait),
            ctl,
            self.sink,
            self.prefs,
        )
        .await
        {
            None => return left(),
            Some(Err(_)) => return lost("等待语音连接超时"),
            Some(Ok(Err(out))) => return out,
            Some(Ok(Ok(()))) => {}
        }
        // A slow roster request must not hold up listening, muting or leaving.
        let roster = timeout(
            Duration::from_secs(2),
            room::resolve_initial_peers(self.ctx),
        );
        let Some(initial) = await_with_offline_ctl(roster, ctl, self.sink, self.prefs).await else {
            return left();
        };
        let (peers, ids, _) = initial.unwrap_or_default();
        session::run(self, ctl, bus, events, disabled_until, peers, ids).await
    }

    async fn renew(&self) -> AppResult<Value> {
        let c = self.ctx;
        let password = prefs_get(self.prefs).password.unwrap_or_default();
        let v = c
            .api
            .enter_channel(
                "VOICE",
                &c.area_id,
                &c.channel_id,
                "",
                "",
                &password,
                &c.self_pid,
            )
            .await?;
        let token = room::val_str(v.get("supplierSign"));
        if token.is_empty() {
            return Err(AppError::Format("语音续期凭据为空".into()));
        }
        update(self.id, json!({"op":"renew", "token":token})).await?;
        Ok(v)
    }
}
