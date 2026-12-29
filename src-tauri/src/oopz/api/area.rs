use std::collections::HashSet;

use reqwest::Method;
use serde_json::{Map, Value, json};

use super::OopzApi;
use crate::error::{AppError, AppResult};

const MAX_UNREAD_AREAS_BATCH: usize = 10;
const MAX_VOICE_CHANNELS_BATCH: usize = 50;
const MAX_PERSON_INFOS_BATCH: usize = 200;
const MAX_AREA_NICKNAMES_BATCH: usize = 200;

fn dedup_non_empty(items: &[String]) -> Vec<&str> {
    let mut seen = HashSet::with_capacity(items.len());
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let s = item.as_str();
        if !s.is_empty() && seen.insert(s) {
            out.push(s);
        }
    }
    out
}

fn wrap_object_field(field: &str, merged: Map<String, Value>) -> Value {
    let mut root = Map::with_capacity(1);
    root.insert(field.to_owned(), Value::Object(merged));
    Value::Object(root)
}

fn extend_object_field(merged: &mut Map<String, Value>, val: &Value, field: &str) {
    if let Some(obj) = val.get(field).and_then(Value::as_object) {
        for (k, v) in obj {
            merged.insert(k.clone(), v.clone());
        }
    }
}

impl OopzApi {
    pub(crate) async fn subscribed_areas(&self) -> AppResult<Value> {
        self.send_json(Method::GET, "/trs/subscribe/v1/list", None)
            .await
    }

    pub(crate) async fn change_subscribed_areas(
        &self,
        sub_list: &[Value],
        create_group: &[String],
        delete_group: &[String],
    ) -> AppResult<Value> {
        let body = serde_json::to_string(&json!({
            "subList": sub_list,
            "createGroup": create_group,
            "deleteGroup": delete_group,
        }))?;
        self.send_json(Method::POST, "/trs/subscribe/v1/change", Some(&body))
            .await
    }

    pub(crate) async fn edit_group_name(&self, group_id: &str, name: &str) -> AppResult<Value> {
        let body = serde_json::to_string(&json!({
            "name": name,
            "groupID": group_id,
        }))?;
        self.send_json(
            Method::POST,
            "/userSubscribeArea/v1/editGroupName",
            Some(&body),
        )
        .await
    }

    pub(crate) async fn area_info(&self, area_id: &str) -> AppResult<Value> {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("area", area_id)
            .finish();
        let target = format!("/area/v3/info?{query}");
        self.send_json(Method::GET, &target, None).await
    }

    pub(crate) async fn area_channels(&self, area_id: &str) -> AppResult<Value> {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("area", area_id)
            .finish();
        let target = format!("/client/v1/area/v1/detail/v1/channels?{query}");
        self.send_json(Method::GET, &target, None).await
    }

    pub(crate) async fn voice_members_by_channels(
        &self,
        area_id: &str,
        channels: &[String],
    ) -> AppResult<Value> {
        let unique = dedup_non_empty(channels);
        if unique.is_empty() {
            return Ok(wrap_object_field("channelMembers", Map::new()));
        }
        let mut merged = Map::new();
        for chunk in unique.chunks(MAX_VOICE_CHANNELS_BATCH) {
            let body = serde_json::to_string(&json!({
                "area": area_id,
                "channels": chunk,
            }))?;
            let val = self
                .send_json(
                    Method::POST,
                    "/area/v3/channel/membersByChannels",
                    Some(&body),
                )
                .await?;
            extend_object_field(&mut merged, &val, "channelMembers");
        }
        Ok(wrap_object_field("channelMembers", merged))
    }

    pub(crate) async fn person_infos(&self, uids: &[String]) -> AppResult<Value> {
        self.batched_person_infos(uids, false).await
    }

    pub(crate) async fn user_area_nicknames(
        &self,
        area_id: &str,
        uids: &[String],
    ) -> AppResult<Value> {
        let unique = dedup_non_empty(uids);
        if unique.is_empty() {
            return Ok(wrap_object_field("nicknames", Map::new()));
        }
        let mut merged = Map::new();
        for chunk in unique.chunks(MAX_AREA_NICKNAMES_BATCH) {
            let body = serde_json::to_string(&json!({
                "area": area_id,
                "uids": chunk,
            }))?;
            let val = self
                .send_json(Method::POST, "/area/v2/getUserAreaNicknames", Some(&body))
                .await?;
            extend_object_field(&mut merged, &val, "nicknames");
        }
        Ok(wrap_object_field("nicknames", merged))
    }

    pub(crate) async fn enter_area(&self, area_id: &str) -> AppResult<Value> {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("area", area_id)
            .append_pair("recover", "false")
            .finish();
        let target = format!("/client/v1/area/v1/enter?{query}");
        let body = serde_json::to_string(&json!({
            "area": area_id,
            "recover": false,
        }))?;
        self.send_json(Method::POST, &target, Some(&body)).await
    }

    pub(crate) async fn area_members(
        &self,
        area_id: &str,
        offset_start: u64,
        offset_end: u64,
    ) -> AppResult<Value> {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("area", area_id)
            .append_pair("offsetStart", &offset_start.to_string())
            .append_pair("offsetEnd", &offset_end.to_string())
            .finish();
        let target = format!("/area/v3/members?{query}");
        self.send_json(Method::GET, &target, None).await
    }

    #[cfg(any(windows, target_os = "android"))]
    pub(crate) async fn person_infos_by_common(&self, common_ids: &[String]) -> AppResult<Value> {
        self.batched_person_infos(common_ids, true).await
    }

    async fn batched_person_infos(&self, ids: &[String], by_common: bool) -> AppResult<Value> {
        let unique = dedup_non_empty(ids);
        if unique.is_empty() {
            return Ok(Value::Array(Vec::new()));
        }
        let single_batch = unique.len() <= MAX_PERSON_INFOS_BATCH;
        let mut merged = Vec::new();
        for chunk in unique.chunks(MAX_PERSON_INFOS_BATCH) {
            let body = if by_common {
                serde_json::to_string(&json!({
                    "persons": [],
                    "commonIds": chunk,
                }))?
            } else {
                serde_json::to_string(&json!({
                    "persons": chunk,
                    "commonIds": [],
                }))?
            };
            let val = self
                .send_json(
                    Method::POST,
                    "/client/v1/person/v1/personInfos",
                    Some(&body),
                )
                .await?;
            match val {
                Value::Array(arr) => merged.extend(arr),
                Value::Null => {}
                other if single_batch => return Ok(other),
                _ => {}
            }
        }
        Ok(Value::Array(merged))
    }

    pub(crate) async fn areas_unread(&self, areas: &[String]) -> AppResult<Value> {
        self.batched_areas_unread("/im/session/v1/areasUnread", "unReads", areas)
            .await
    }

    pub(crate) async fn areas_mention_unread(&self, areas: &[String]) -> AppResult<Value> {
        self.batched_areas_unread("/im/session/v1/areasMentionUnread", "mentionUnReads", areas)
            .await
    }

    async fn batched_areas_unread(
        &self,
        target: &str,
        field: &str,
        areas: &[String],
    ) -> AppResult<Value> {
        let unique = dedup_non_empty(areas);
        if unique.is_empty() {
            return Ok(wrap_object_field(field, Map::new()));
        }
        let mut merged = Map::new();
        for chunk in unique.chunks(MAX_UNREAD_AREAS_BATCH) {
            let body = serde_json::to_string(&json!({ "areas": chunk }))?;
            let val = self.send_json(Method::POST, target, Some(&body)).await?;
            extend_object_field(&mut merged, &val, field);
        }
        Ok(wrap_object_field(field, merged))
    }

    pub(crate) async fn general_settings(&self) -> AppResult<Value> {
        let target = format!(
            "/general/v3/settings?oopzChannel=Web&versionNo={}",
            super::APP_VERSION_NUMBER
        );
        self.send_json(Method::GET, &target, None).await
    }

    pub(crate) async fn public_cdn_json(&self, raw_url: &str) -> AppResult<Value> {
        let parsed = validate_public_cdn_url(raw_url).inspect_err(|e| {
            log::warn!(
                "OOPZ CDN 地址校验拒绝 url={}：{e}",
                crate::diag::redact_url(raw_url)
            );
        })?;
        let (resp, method, clean_url, started) =
            crate::diag::execute_logged("oopz-cdn", self.http.get(parsed)).await?;
        let status = resp.status().as_u16();
        let resp =
            crate::diag::check_status_logged("oopz-cdn", &method, &clean_url, started, resp)?;
        let bytes = resp.bytes().await?;
        serde_json::from_slice(&bytes).map_err(|e| {
            crate::diag::log_http_anomaly(
                log::Level::Warn,
                "oopz-cdn",
                &method,
                &clean_url,
                status,
                started.elapsed().as_millis(),
                &format!("kind=json msg={e}"),
            );
            AppError::Json(e)
        })
    }

    pub(crate) async fn save_playing_state(
        &self,
        playing_state: &str,
        game_id: Option<i64>,
        music_state: &str,
        song_state: &str,
        display: &str,
    ) -> AppResult<()> {
        let truncated_song: String = song_state.chars().take(30).collect();
        let body = serde_json::to_string(&json!({
            "playingState": playing_state,
            "selectorId": Value::Null,
            "gameId": game_id,
            "musicState": music_state,
            "songState": truncated_song,
            "display": display,
        }))?;
        self.send_json(Method::POST, "/person/v1/playingState/save", Some(&body))
            .await
            .map(drop)
    }
}

pub(super) fn validate_public_cdn_url(raw_url: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(raw_url)
        .map_err(|_| crate::error::AppError::Format("配置链接无效".into()))?;
    let host = parsed.host_str().unwrap_or_default();
    if parsed.scheme() != "https" || (host != "oopz.cn" && !host.ends_with(".oopz.cn")) {
        return Err(crate::error::AppError::Other("不支持的配置域名".into()));
    }
    Ok(parsed)
}
