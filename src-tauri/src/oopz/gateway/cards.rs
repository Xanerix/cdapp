use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::super::api::extract_oopz_invite_codes;
use super::markers::valid_marker_id;
use super::protocol::str_any;

fn extract_card_body_text(raw: &Value) -> Option<&str> {
    raw.get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            raw.get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
}

fn build_card_embed(card: &Value, item_type: String, code: String, is_area: bool) -> Value {
    let is_talkroom = item_type.eq_ignore_ascii_case("TALKROOM");
    let name = str_any(card, &["areaName", "itemName"]);
    let status = str_any(card, &["status"]);
    let avatar = str_any(card, &["avatar", "areaAvatar"]);
    let area_id = {
        let a = str_any(card, &["areaId", "area"]);
        if a.is_empty() && is_area {
            str_any(card, &["itemId"])
        } else {
            a
        }
    };
    let channel_id = if is_area || is_talkroom {
        String::new()
    } else {
        str_any(card, &["channel", "itemId"])
    };
    let channel_name = if is_area || is_talkroom {
        String::new()
    } else {
        str_any(card, &["channelName", "itemName"])
    };
    let channel_type = {
        let ct = str_any(card, &["channelType"]);
        if !ct.is_empty() && !is_talkroom {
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
    let url = if valid_marker_id(&code) {
        if is_talkroom {
            format!("https://oopz.cn/t/{code}")
        } else {
            format!("https://oopz.cn/i/{code}")
        }
    } else {
        String::new()
    };
    let mut obj = Map::new();
    obj.insert("type".into(), Value::String("oopz-invite".into()));
    obj.insert("name".into(), Value::String(name));
    obj.insert("code".into(), Value::String(code));
    obj.insert("status".into(), Value::String(status));
    obj.insert("avatar".into(), Value::String(avatar));
    obj.insert("url".into(), Value::String(url));
    if !item_type.is_empty() {
        obj.insert("itemType".into(), Value::String(item_type));
    }
    if !area_id.is_empty() {
        obj.insert("areaId".into(), Value::String(area_id));
    }
    if !channel_id.is_empty() {
        obj.insert("channelId".into(), Value::String(channel_id));
    }
    if !channel_name.is_empty() {
        obj.insert("channelName".into(), Value::String(channel_name));
    }
    if !channel_type.is_empty() {
        obj.insert("channelType".into(), Value::String(channel_type));
    }
    if let Some(online) = card.get("onlineCount").and_then(Value::as_u64) {
        obj.insert("onlineCount".into(), json!(online));
    }
    if let Some(members) = card
        .get("subScribeNum")
        .or_else(|| card.get("memberCount"))
        .and_then(Value::as_u64)
    {
        obj.insert("memberCount".into(), json!(members));
    }
    Value::Object(obj)
}

pub(crate) fn normalize_oopz_cards(raw: &Value) -> Vec<Value> {
    let Some(cards) = raw.get("cards").and_then(Value::as_array) else {
        return Vec::new();
    };
    if cards.is_empty() {
        return Vec::new();
    }
    let raw_text = extract_card_body_text(raw);
    let mut allowed_codes: Option<HashSet<String>> = None;
    let mut out = Vec::new();
    let mut seen_codes: HashSet<String> = HashSet::new();
    for card in cards {
        if !card.is_object() {
            continue;
        }
        let item_type = str_any(card, &["itemType", "type"]);
        let is_area = item_type.eq_ignore_ascii_case("AREA");
        let code = str_any(card, &["code"]);
        if !is_area && code.is_empty() {
            continue;
        }
        if !code.is_empty() {
            if let Some(body_text) = raw_text {
                let codes =
                    allowed_codes.get_or_insert_with(|| extract_oopz_invite_codes(body_text));
                if !codes.contains(&code) {
                    continue;
                }
            }
            if !seen_codes.insert(code.clone()) {
                continue;
            }
        }
        out.push(build_card_embed(card, item_type, code, is_area));
    }
    out
}
