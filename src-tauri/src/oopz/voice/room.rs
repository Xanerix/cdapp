//! OOPZ room membership and identity lookups shared by both RTC backends.
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tokio::sync::mpsc;

use super::OopzVoiceContext;
use super::ctl::{await_with_offline_ctl, exit_room_timeout};
use crate::error::AppError;
use crate::oopz::api::parse_rtc_binding;
use crate::oopz::cache::CachedPerson;
use crate::voice::{Ctl, EndReason, Outcome, Peer, Prefs, Sink, prefs_get};

pub(crate) fn now_ms() -> i64 {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    i64::try_from(ms).unwrap_or(i64::MAX)
}

pub(crate) fn val_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub(crate) async fn resolve_initial_peers(
    ctx: &OopzVoiceContext,
) -> (Vec<Peer>, HashMap<u32, String>, HashMap<String, u32>) {
    let mut peers = Vec::new();
    let mut uid_by_auid = HashMap::new();
    let mut auid_by_uid = HashMap::new();
    let Ok(raw) = ctx
        .api
        .voice_members_by_channels(&ctx.area_id, std::slice::from_ref(&ctx.channel_id))
        .await
    else {
        return (peers, uid_by_auid, auid_by_uid);
    };
    let list = raw
        .get("channelMembers")
        .and_then(|m| m.get(&ctx.channel_id))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let uids: Vec<String> = list
        .iter()
        .filter_map(|m| m.get("uid").and_then(Value::as_str).map(str::to_owned))
        .filter(|u| !u.is_empty())
        .collect();
    if !uids.is_empty()
        && let Ok(Value::Array(arr)) = ctx.api.person_infos(&uids).await
    {
        for p in arr {
            let uid = val_str(p.get("uid"));
            let pid = val_str(p.get("pid"));
            let cid = val_str(p.get("userCommonId"));
            let name = val_str(p.get("name"));
            let avatar = val_str(p.get("avatar"));
            let person_type = val_str(p.get("personType"));
            let bot = p.get("isRobot").and_then(Value::as_bool).unwrap_or(false)
                || person_type.eq_ignore_ascii_case("ROBOT");
            let system = person_type.eq_ignore_ascii_case("SERVICE");
            if !uid.is_empty() {
                ctx.cache.remember_person(CachedPerson {
                    uid,
                    pid,
                    common_id: cid,
                    name,
                    avatar,
                    bot,
                    system,
                });
            }
        }
    }
    for m in list {
        let uid = val_str(m.get("uid"));
        if uid.is_empty() || uid == ctx.self_uid {
            continue;
        }
        let cached = ctx.cache.person(&uid);
        let name = cached
            .as_ref()
            .map(|p| p.name.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| uid.chars().take(8).collect());
        let avatar = cached
            .as_ref()
            .map(|p| p.avatar.clone())
            .unwrap_or_default();
        if let Some(p) = &cached {
            let cid = if p.common_id.is_empty() {
                &p.pid
            } else {
                &p.common_id
            };
            if let Ok(auid) = cid.parse::<u32>() {
                uid_by_auid.insert(auid, uid.clone());
                auid_by_uid.insert(uid.clone(), auid);
            }
        }
        let join_voice = m
            .get("enterTime")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<u64>().ok())
            .or_else(|| m.get("enterTime").and_then(Value::as_u64));
        peers.push(Peer {
            join_voice,
            ..make_remote_peer(uid, name, avatar)
        });
    }
    (peers, uid_by_auid, auid_by_uid)
}

pub(crate) async fn resolve_remote_uid(
    ctx: &OopzVoiceContext,
    auid: u32,
) -> (String, String, String) {
    let key = auid.to_string();
    if let Some(uid) = ctx.cache.uid_for_common(&key)
        && let Some(p) = ctx.cache.person(&uid)
    {
        return (p.uid, p.name, p.avatar);
    }
    if let Ok(Value::Array(arr)) = ctx
        .api
        .person_infos_by_common(std::slice::from_ref(&key))
        .await
    {
        for item in arr {
            let uid = val_str(item.get("uid"));
            let pid = val_str(item.get("pid"));
            let cid = val_str(item.get("userCommonId"));
            let name = val_str(item.get("name"));
            let avatar = val_str(item.get("avatar"));
            let person_type = val_str(item.get("personType"));
            let bot = item
                .get("isRobot")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || person_type.eq_ignore_ascii_case("ROBOT");
            let system = person_type.eq_ignore_ascii_case("SERVICE");
            if !uid.is_empty() {
                let person = CachedPerson {
                    uid: uid.clone(),
                    pid,
                    common_id: cid,
                    name: name.clone(),
                    avatar: avatar.clone(),
                    bot,
                    system,
                };
                ctx.cache.remember_person(person);
                return (uid, name, avatar);
            }
        }
    }
    (key.clone(), key, String::new())
}

pub(crate) fn make_remote_peer(id: String, name: String, avatar: String) -> Peer {
    Peer {
        id,
        name,
        avatar,
        device: "oopz".into(),
        mic_off: false,
        headset_off: false,
        permission_say: true,
        server_mute: false,
        server_deafen: false,
        join_voice: None,
    }
}

pub(crate) async fn exit_room(ctx: &OopzVoiceContext) {
    let _ = exit_room_timeout(ctx.api.remove_from_channel(
        &ctx.area_id,
        &ctx.channel_id,
        &ctx.self_uid,
    ))
    .await;
}

pub(crate) async fn enter_room(
    ctx: &OopzVoiceContext,
    ctl: &mut mpsc::UnboundedReceiver<Ctl>,
    sink: &Sink,
    prefs: &Prefs,
) -> Result<Value, Outcome> {
    let password = prefs_get(prefs).password.unwrap_or_default();
    let Some(enter_res) = await_with_offline_ctl(
        ctx.api.enter_channel(
            "VOICE",
            &ctx.area_id,
            &ctx.channel_id,
            "",
            "",
            &password,
            &ctx.self_pid,
        ),
        ctl,
        sink,
        prefs,
    )
    .await
    else {
        return Err(Outcome::End(EndReason::Left, None));
    };
    let entered = match enter_res {
        Ok(v) => v,
        Err(AppError::Api {
            code: 40310,
            message,
        }) => {
            log::warn!("OOPZ enter_channel 需要或密码错误：{message}");
            return Err(Outcome::End(EndReason::Password, Some(message)));
        }
        Err(AppError::Unauthorized(m)) => {
            log::warn!("OOPZ enter_channel 鉴权失效：{m}");
            return Err(Outcome::End(EndReason::Unauthorized, Some(m)));
        }
        Err(e) => {
            log::warn!("OOPZ enter_channel 失败：{e}");
            return Err(Outcome::End(EndReason::JoinFailed, Some(e.to_string())));
        }
    };
    Ok(entered)
}

pub(crate) fn val_i64(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

pub(crate) fn parse_entered(entered: &Value) -> Result<(String, String, String, bool), Outcome> {
    let room_id = val_str(entered.get("roomId"));
    let token = val_str(entered.get("supplierSign"));
    if room_id.is_empty() || token.is_empty() {
        log::warn!("OOPZ enter_channel 响应缺少 roomId 或 supplierSign");
        return Err(Outcome::End(
            EndReason::JoinFailed,
            Some("语音房间凭据不完整".into()),
        ));
    }
    let app_id = parse_rtc_binding(&token).map(|b| b.app_id).map_err(|e| {
        log::warn!("OOPZ 语音令牌解析失败：{e}");
        Outcome::End(EndReason::JoinFailed, Some(e.to_string()))
    })?;
    let disable_to = val_i64(entered.get("disableVoiceTo"));
    let server_disabled = disable_to > now_ms();
    log::info!(
        "OOPZ enter_channel 成功 room_id={room_id} server_disabled={server_disabled} disable_to={disable_to}"
    );
    Ok((app_id, room_id, token, server_disabled))
}
