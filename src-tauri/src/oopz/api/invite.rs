use std::collections::{HashMap, HashSet};

use reqwest::Method;
use serde::Serialize;
use serde_json::{Value, json};

use super::super::cache::{CachedPerson, OopzCache};
use super::{OopzApi, value_string};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OopzInviteGenerated {
    pub url: String,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OopzFriendItem {
    pub id: String,
    pub username: String,
    pub nickname: String,
    pub identify_num: String,
    pub avatar: String,
    pub online: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OopzInvitePreview {
    pub valid: bool,
    pub expired: bool,
    pub code: String,
    pub item_type: String,
    pub area_id: String,
    pub area_name: String,
    pub area_avatar: String,
    pub banner: String,
    pub desc: String,
    pub channel_id: String,
    pub channel_name: String,
    pub channel_type: String,
    pub online_count: Option<u64>,
    pub member_count: Option<u64>,
}

pub(crate) fn valid_invite_code(code: &str) -> AppResult<&str> {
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

fn str_first(v: Option<&Value>, keys: &[&str]) -> String {
    let Some(obj) = v else {
        return String::new();
    };
    for k in keys {
        let s = value_string(obj.get(*k));
        let trimmed = s.trim();
        if !trimmed.is_empty() && trimmed != "null" {
            return trimmed.to_owned();
        }
    }
    String::new()
}

fn pick_str(primary: Option<&Value>, fallback: &Value, keys: &[&str]) -> String {
    let p = str_first(primary, keys);
    if p.is_empty() {
        str_first(Some(fallback), keys)
    } else {
        p
    }
}

fn bool_opt(v: Option<&Value>, key: &str) -> Option<bool> {
    v.and_then(|o| o.get(key)).and_then(Value::as_bool)
}

fn u64_opt(v: &Value, keys: &[&str]) -> Option<u64> {
    for k in keys {
        match v.get(*k) {
            Some(Value::Number(n)) => {
                if let Some(u) = n.as_u64() {
                    return Some(u);
                }
            }
            Some(Value::String(s)) => {
                if let Ok(u) = s.trim().parse::<u64>() {
                    return Some(u);
                }
            }
            _ => {}
        }
    }
    None
}

fn extract_code_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    trimmed
        .rsplit('/')
        .next()
        .filter(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        .unwrap_or("")
        .to_owned()
}

fn parse_oopz_detail_item(code: &str, item: &Value) -> OopzInvitePreview {
    let item_type = str_first(Some(item), &["itemType", "type"]);
    let is_area = item_type.eq_ignore_ascii_case("AREA");
    let is_talkroom = item_type.eq_ignore_ascii_case("TALKROOM");
    let status = str_first(Some(item), &["status"]);
    let expired = status.eq_ignore_ascii_case("INVITE_EXPIRE");
    let area_id = {
        let a = str_first(Some(item), &["areaId", "area"]);
        if a.is_empty() && is_area {
            str_first(Some(item), &["itemId"])
        } else {
            a
        }
    };
    let area_name = str_first(Some(item), &["areaName", "itemName", "name", "title"]);
    let area_avatar = str_first(Some(item), &["avatar", "areaAvatar", "cover"]);
    let banner = str_first(Some(item), &["banner", "areaBanner"]);
    let desc = str_first(Some(item), &["desc"]);
    let channel_id = if is_area || is_talkroom {
        String::new()
    } else {
        str_first(Some(item), &["channel", "itemId"])
    };
    let channel_name = if is_area || is_talkroom {
        String::new()
    } else {
        str_first(Some(item), &["channelName", "itemName"])
    };
    let channel_type = {
        let ct = str_first(Some(item), &["channelType"]);
        if !ct.is_empty() {
            ct
        } else if item_type.eq_ignore_ascii_case("VOICE_CHANNEL") {
            "VOICE".into()
        } else if item_type.eq_ignore_ascii_case("ARTICLE_CHANNEL") {
            "ARTICLE".into()
        } else if item_type.eq_ignore_ascii_case("TEXT_CHANNEL") {
            "TEXT".into()
        } else {
            String::new()
        }
    };
    let (valid, final_expired) = if !expired && is_talkroom {
        (true, false)
    } else {
        (
            !expired && !area_id.is_empty(),
            expired || area_id.is_empty(),
        )
    };
    OopzInvitePreview {
        valid,
        expired: final_expired,
        code: code.to_owned(),
        item_type,
        area_id,
        area_name,
        area_avatar,
        banner,
        desc,
        channel_id,
        channel_name,
        channel_type,
        online_count: u64_opt(item, &["onlineCount"]),
        member_count: u64_opt(item, &["subScribeNum", "memberCount"]),
    }
}

impl OopzApi {
    pub(crate) async fn generate_invite(
        &self,
        area: &str,
        channel: Option<&str>,
    ) -> AppResult<OopzInviteGenerated> {
        let area = area.trim();
        if area.is_empty() {
            return Err(AppError::Format("域 ID 无效".into()));
        }
        let ch = channel.map_or("", str::trim);
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("area", area)
            .append_pair("channel", ch)
            .append_pair("talkRoomId", "")
            .finish();
        let target = format!("/uni/invite/v1/generate?{query}");
        let body = serde_json::to_string(&json!({
            "area": area,
            "channel": ch,
            "talkRoomId": "",
        }))?;
        let val = self.send_json(Method::POST, &target, Some(&body)).await?;
        let url = match &val {
            Value::String(s) => s.trim().to_owned(),
            _ => str_first(Some(&val), &["url"]),
        };
        if url.is_empty() {
            return Err(AppError::Other("响应缺少邀请链接".into()));
        }
        let code = extract_code_from_url(&url);
        Ok(OopzInviteGenerated { url, code })
    }

    pub(crate) async fn friendship_list(
        &self,
        cache: &OopzCache,
    ) -> AppResult<Vec<OopzFriendItem>> {
        let val = self
            .send_json(Method::GET, "/client/v1/list/v1/friendship", None)
            .await?;
        let Some(raw_items) = val
            .as_array()
            .or_else(|| val.get("list").and_then(Value::as_array))
            .or_else(|| val.get("items").and_then(Value::as_array))
        else {
            return Ok(Vec::new());
        };
        let mut seen = HashSet::with_capacity(raw_items.len());
        let mut uids = Vec::with_capacity(raw_items.len());
        for item in raw_items {
            let uid = str_first(Some(item), &["uid", "person", "id"]);
            if !uid.is_empty() && seen.insert(uid.clone()) {
                uids.push(uid);
            }
        }
        let infos_val = if uids.is_empty() {
            Value::Null
        } else {
            self.person_infos(&uids).await.unwrap_or(Value::Null)
        };
        let mut info_by_uid: HashMap<String, &Value> = HashMap::new();
        if let Some(arr) = infos_val.as_array() {
            for info in arr {
                let uid = str_first(Some(info), &["uid", "person", "id"]);
                if !uid.is_empty() {
                    info_by_uid.insert(uid, info);
                }
            }
        }
        let mut out = Vec::with_capacity(raw_items.len());
        let mut emitted = HashSet::with_capacity(raw_items.len());
        for item in raw_items {
            let uid = str_first(Some(item), &["uid", "person", "id"]);
            if uid.is_empty() || !emitted.insert(uid.clone()) {
                continue;
            }
            let info = info_by_uid.get(&uid).copied();
            let name = pick_str(info, item, &["name"]);
            let mark_name = str_first(Some(item), &["markName"]);
            let avatar = pick_str(info, item, &["avatar"]);
            let pid = pick_str(info, item, &["pid"]);
            let common_id = pick_str(info, item, &["userCommonId", "commonId"]);
            let person_type = pick_str(info, item, &["personType"]);
            let status = pick_str(info, item, &["status"]);
            let is_robot = bool_opt(info, "isRobot")
                .or_else(|| bool_opt(Some(item), "isRobot"))
                .unwrap_or(false)
                || person_type.eq_ignore_ascii_case("ROBOT");
            let is_system = person_type.eq_ignore_ascii_case("SERVICE");
            let is_deleted =
                status.eq_ignore_ascii_case("DELETED") || status.eq_ignore_ascii_case("DISABLED");
            cache.remember_person(CachedPerson {
                uid: uid.clone(),
                pid: pid.clone(),
                common_id: common_id.clone(),
                name: name.clone(),
                avatar: avatar.clone(),
                bot: is_robot,
                system: is_system,
            });
            if is_robot || is_system || is_deleted {
                continue;
            }
            let online = bool_opt(info, "online")
                .or_else(|| bool_opt(Some(item), "online"))
                .unwrap_or(false);
            let display_nick = if mark_name.is_empty() {
                name.clone()
            } else {
                mark_name
            };
            let identify_num = if pid.is_empty() { common_id } else { pid };
            out.push(OopzFriendItem {
                id: uid,
                username: name,
                nickname: display_nick,
                identify_num,
                avatar,
                online,
            });
        }
        Ok(out)
    }

    pub(crate) async fn invite_detail(&self, code: &str) -> AppResult<OopzInvitePreview> {
        let clean = valid_invite_code(code)?;
        let body = serde_json::to_string(&json!({ "codes": [clean] }))?;
        let val = self
            .send_json(Method::POST, "/uni/invite/v1/details", Some(&body))
            .await?;
        let found = val
            .get("details")
            .and_then(|d| d.get(clean))
            .or_else(|| val.get(clean))
            .filter(|v| v.is_object());
        let Some(item) = found else {
            return Ok(OopzInvitePreview {
                valid: false,
                expired: true,
                code: clean.to_owned(),
                ..OopzInvitePreview::default()
            });
        };
        Ok(parse_oopz_detail_item(clean, item))
    }
}
