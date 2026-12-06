use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::Api;
use crate::error::{AppError, AppResult};

const DEFAULT_DURATION: i64 = 604_800;
const DEFAULT_SETTING_TIMES: i64 = -1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteDefaults {
    pub duration: i64,
    pub setting_times: i64,
    pub save_as_default: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteCreateReq {
    pub guild_id: String,
    #[serde(default)]
    pub channel_id: Option<String>,
    pub duration: i64,
    pub setting_times: i64,
    #[serde(default)]
    pub save_as_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteCreated {
    pub url: String,
    pub url_code: String,
    pub remain_exp_time: i64,
    pub remain_times: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteGuildItem {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub default_channel_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteSendReq {
    pub guild_id: String,
    pub target_id: String,
    #[serde(default)]
    pub invite_code: Option<String>,
    #[serde(default)]
    pub context_guild_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInvitePreview {
    pub valid: bool,
    pub expired: bool,
    pub message: String,
    pub code: String,
    pub target_type: String,
    pub guild_id: String,
    pub guild_name: String,
    pub guild_icon: String,
    pub default_channel_id: String,
    pub channel_id: String,
    pub channel_name: String,
    pub channel_type: Option<i64>,
    pub online_count: Option<u64>,
    pub member_count: Option<u64>,
    pub joined: bool,
    pub inviter_name: String,
    pub inviter_avatar: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteAccepted {
    pub guild_id: String,
    pub guild_name: String,
    pub joined: bool,
    pub result: String,
}

pub(super) fn valid_invite_code(code: &str) -> AppResult<&str> {
    let trimmed = code.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AppError::Format("邀请码格式无效".into()));
    }
    Ok(trimmed)
}

pub(super) fn opt_str(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.trim().to_owned(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub(super) fn opt_i64(v: &Value, key: &str, default: i64) -> i64 {
    match v.get(key) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(default),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

pub(super) fn opt_u64(v: &Value, key: &str) -> Option<u64> {
    match v.get(key) {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

pub(super) fn opt_u32(v: &Value, key: &str, default: u32) -> u32 {
    opt_u64(v, key)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(default)
}

fn parse_preview_ok(code: &str, body: &Value) -> KookInvitePreview {
    let guild = body.get("guild").unwrap_or(&Value::Null);
    let channel = body.get("channel").unwrap_or(&Value::Null);
    let inviter = body.get("inviter").unwrap_or(&Value::Null);
    let target_type = {
        let t = opt_str(body, "target_type");
        if t.is_empty() {
            opt_str(body, "type")
        } else {
            t
        }
    };
    let mut online_count = opt_u64(guild, "online_count");
    let mut member_count = opt_u64(guild, "members_count");
    if target_type == "voice" && online_count == Some(0) && member_count == Some(0) {
        online_count = None;
        member_count = None;
    }
    let inviter_name = {
        let nick = opt_str(inviter, "nickname");
        if nick.is_empty() {
            opt_str(inviter, "username")
        } else {
            nick
        }
    };
    let channel_type = body
        .get("channel_type")
        .and_then(Value::as_i64)
        .or_else(|| channel.get("type").and_then(Value::as_i64));
    let guild_id = opt_str(guild, "id");
    KookInvitePreview {
        valid: !guild_id.is_empty(),
        expired: guild_id.is_empty(),
        message: String::new(),
        code: code.to_owned(),
        target_type,
        guild_id,
        guild_name: opt_str(guild, "name"),
        guild_icon: opt_str(guild, "icon"),
        default_channel_id: opt_str(guild, "default_channel_id"),
        channel_id: opt_str(channel, "id"),
        channel_name: opt_str(channel, "name"),
        channel_type,
        online_count,
        member_count,
        joined: body.get("joined").and_then(Value::as_bool).unwrap_or(false),
        inviter_name,
        inviter_avatar: opt_str(inviter, "avatar"),
    }
}

#[allow(clippy::missing_errors_doc)]
impl Api {
    pub async fn invite_defaults(&self) -> AppResult<KookInviteDefaults> {
        let data = self.get("/api/v3/invite/get-invite-default", &()).await?;
        Ok(KookInviteDefaults {
            duration: opt_i64(&data, "duration", DEFAULT_DURATION),
            setting_times: opt_i64(&data, "setting_times", DEFAULT_SETTING_TIMES),
            save_as_default: data
                .get("save_as_default")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    pub async fn create_invite(&self, req: &KookInviteCreateReq) -> AppResult<KookInviteCreated> {
        let guild_id = req.guild_id.trim();
        if guild_id.is_empty() {
            return Err(AppError::Format("服务器 ID 无效".into()));
        }
        let mut body = Map::new();
        body.insert("guild_id".into(), Value::String(guild_id.to_owned()));
        if let Some(cid) = req
            .channel_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body.insert("channel_id".into(), Value::String(cid.to_owned()));
        }
        body.insert("duration".into(), json!(req.duration));
        body.insert("setting_times".into(), json!(req.setting_times));
        body.insert("save_as_default".into(), Value::Bool(req.save_as_default));
        let data = self
            .post("/api/v3/invite/create", &Value::Object(body))
            .await?;
        let url_code = opt_str(&data, "url_code");
        let url = {
            let raw = opt_str(&data, "url");
            if raw.is_empty() && !url_code.is_empty() {
                format!("https://kook.vip/{url_code}")
            } else {
                raw
            }
        };
        if url.is_empty() {
            return Err(AppError::Other("响应缺少邀请链接".into()));
        }
        Ok(KookInviteCreated {
            url,
            url_code,
            remain_exp_time: opt_i64(&data, "remain_exp_time", req.duration),
            remain_times: opt_i64(&data, "remain_times", req.setting_times),
        })
    }

    pub async fn invitable_guilds(&self) -> AppResult<Vec<KookInviteGuildItem>> {
        let data = self.get("/api/v3/guild/get-invite-list", &()).await?;
        let arr = data
            .get("items")
            .and_then(Value::as_array)
            .or_else(|| data.as_array());
        let Some(items) = arr else {
            return Ok(Vec::new());
        };
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            let id = opt_str(item, "id");
            if id.is_empty() {
                continue;
            }
            out.push(KookInviteGuildItem {
                id,
                name: opt_str(item, "name"),
                icon: opt_str(item, "icon"),
                default_channel_id: opt_str(item, "default_channel_id"),
            });
        }
        Ok(out)
    }

    pub async fn send_invite(&self, req: &KookInviteSendReq) -> AppResult<()> {
        let guild_id = req.guild_id.trim();
        let target_id = req.target_id.trim();
        if guild_id.is_empty() || target_id.is_empty() {
            return Err(AppError::Format("邀请参数无效".into()));
        }
        let mut body = Map::new();
        body.insert("guild_id".into(), Value::String(guild_id.to_owned()));
        body.insert("target_id".into(), Value::String(target_id.to_owned()));
        if let Some(code) = req
            .invite_code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body.insert("invite_code".into(), Value::String(code.to_owned()));
        }
        if let Some(ctx) = req
            .context_guild_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body.insert("context_guild_id".into(), Value::String(ctx.to_owned()));
        }
        let data = self
            .post("/api/v3/invite/send", &Value::Object(body))
            .await?;
        if let Some(errs) = data.get("err_list").and_then(Value::as_array)
            && !errs.is_empty()
        {
            let first = errs
                .first()
                .and_then(|e| {
                    e.get("msg")
                        .or_else(|| e.get("message"))
                        .and_then(Value::as_str)
                        .or_else(|| e.as_str())
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("发送邀请失败");
            return Err(AppError::Other(first.to_owned()));
        }
        Ok(())
    }

    pub async fn preview_invite(&self, code: &str) -> AppResult<KookInvitePreview> {
        let clean = valid_invite_code(code)?;
        let path = format!("/api/v2/invites/{clean}");
        match self.get_v2(&path, &()).await {
            Ok(body) => Ok(parse_preview_ok(clean, &body)),
            Err(AppError::Api {
                code: 40000 | 404,
                message,
            }) => Ok(KookInvitePreview {
                valid: false,
                expired: true,
                message,
                code: clean.to_owned(),
                ..KookInvitePreview::default()
            }),
            Err(e) => Err(e),
        }
    }

    pub async fn accept_invite(&self, code: &str) -> AppResult<KookInviteAccepted> {
        let clean = valid_invite_code(code)?;
        let body = json!({
            "invite_code": clean,
            "source": "client_invite",
        });
        let data = self.post("/api/v3/invite/accept", &body).await?;
        let guild = data.get("guild").unwrap_or(&Value::Null);
        Ok(KookInviteAccepted {
            guild_id: opt_str(guild, "id"),
            guild_name: opt_str(guild, "name"),
            joined: data.get("joined").and_then(Value::as_bool).unwrap_or(true),
            result: opt_str(&data, "result"),
        })
    }
}
