use serde::Serialize;
use serde_json::{Map, Value};

use super::Api;
use super::invite::{opt_i64, opt_str, opt_u32, opt_u64, valid_invite_code};
use crate::error::{AppError, AppResult};

const INVITE_LIST_PAGE_SIZE: u32 = 50;
const INVITEES_PAGE_SIZE: u32 = 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteUserDto {
    pub id: String,
    pub username: String,
    pub nickname: String,
    pub identify_num: String,
    pub avatar: String,
    pub bot: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteItem {
    pub url_code: String,
    pub url: String,
    pub guild_id: String,
    pub guild_name: String,
    pub channel_id: String,
    pub channel_name: String,
    pub invite_type: i64,
    pub status: i64,
    pub expire_time: i64,
    pub remaining_times: i64,
    pub using_times: i64,
    pub duration: i64,
    pub invitees_count: u64,
    pub created_at: i64,
    pub user: KookInviteUserDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteListPage {
    pub items: Vec<KookInviteItem>,
    pub page: u32,
    pub page_total: u32,
    pub page_size: u32,
    pub total: u32,
    pub invitees_start_time: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteeItem {
    pub show_name: String,
    pub status: i64,
    pub joined_time: i64,
    pub active_time: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KookInviteesPage {
    pub items: Vec<KookInviteeItem>,
    pub page: u32,
    pub page_total: u32,
    pub page_size: u32,
    pub total: u32,
    pub count: u64,
    pub keep_count: u64,
    pub loss_count: u64,
}

fn parse_invite_user(v: Option<&Value>) -> KookInviteUserDto {
    let Some(u) = v.filter(|x| x.is_object()) else {
        return KookInviteUserDto {
            id: String::new(),
            username: String::new(),
            nickname: String::new(),
            identify_num: String::new(),
            avatar: String::new(),
            bot: false,
        };
    };
    KookInviteUserDto {
        id: opt_str(u, "id"),
        username: opt_str(u, "username"),
        nickname: opt_str(u, "nickname"),
        identify_num: opt_str(u, "identify_num"),
        avatar: opt_str(u, "avatar"),
        bot: u.get("bot").and_then(Value::as_bool).unwrap_or(false),
    }
}

fn parse_invite_item(v: &Value) -> Option<KookInviteItem> {
    let url_code = opt_str(v, "url_code");
    if url_code.is_empty() {
        return None;
    }
    let url = {
        let raw = opt_str(v, "url");
        if raw.is_empty() {
            format!("https://kook.vip/{url_code}")
        } else {
            raw
        }
    };
    Some(KookInviteItem {
        url_code,
        url,
        guild_id: opt_str(v, "guild_id"),
        guild_name: opt_str(v, "guild_name"),
        channel_id: opt_str(v, "channel_id"),
        channel_name: opt_str(v, "channel_name"),
        invite_type: opt_i64(v, "type", 0),
        status: opt_i64(v, "status", 0),
        expire_time: opt_i64(v, "expire_time", 0),
        remaining_times: opt_i64(v, "remaining_times", -1),
        using_times: opt_i64(v, "using_times", -1),
        duration: opt_i64(v, "duration", 0),
        invitees_count: opt_u64(v, "invitees_count").unwrap_or(0),
        created_at: opt_i64(v, "created_at", 0),
        user: parse_invite_user(v.get("user")),
    })
}

#[allow(clippy::missing_errors_doc)]
impl Api {
    pub async fn invite_list(&self, guild_id: &str, page: u32) -> AppResult<KookInviteListPage> {
        let gid = guild_id.trim();
        if gid.is_empty() {
            return Err(AppError::Format("服务器 ID 无效".into()));
        }
        let p = page.max(1);
        let query = [
            ("guild_id", gid.to_owned()),
            ("page", p.to_string()),
            ("page_size", INVITE_LIST_PAGE_SIZE.to_string()),
        ];
        let data = self.get("/api/v3/invite/list", &query).await?;
        let items = data
            .get("items")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(parse_invite_item).collect())
            .unwrap_or_default();
        let meta = data.get("meta").unwrap_or(&Value::Null);
        Ok(KookInviteListPage {
            items,
            page: opt_u32(meta, "page", p),
            page_total: opt_u32(meta, "page_total", 1),
            page_size: opt_u32(meta, "page_size", INVITE_LIST_PAGE_SIZE),
            total: opt_u32(meta, "total", 0),
            invitees_start_time: opt_i64(&data, "invitees_start_time", 0),
        })
    }

    pub async fn invite_invitees(
        &self,
        url_code: &str,
        guild_id: &str,
        page: u32,
        status: Option<i64>,
    ) -> AppResult<KookInviteesPage> {
        let code = valid_invite_code(url_code)?;
        let gid = guild_id.trim();
        if gid.is_empty() {
            return Err(AppError::Format("服务器 ID 无效".into()));
        }
        let p = page.max(1);
        let mut query = vec![
            ("id", code.to_owned()),
            ("guild_id", gid.to_owned()),
            ("page", p.to_string()),
            ("page_size", INVITEES_PAGE_SIZE.to_string()),
        ];
        if let Some(st) = status {
            query.push(("status", st.to_string()));
        }
        let data = self.get("/api/v3/invite/invitees", &query).await?;
        let items = data
            .get("items")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .map(|v| KookInviteeItem {
                        show_name: opt_str(v, "show_name"),
                        status: opt_i64(v, "status", 0),
                        joined_time: opt_i64(v, "joined_time", 0),
                        active_time: opt_i64(v, "active_time", 0),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let meta = data.get("meta").unwrap_or(&Value::Null);
        Ok(KookInviteesPage {
            items,
            page: opt_u32(meta, "page", p),
            page_total: opt_u32(meta, "page_total", 0),
            page_size: opt_u32(meta, "page_size", INVITEES_PAGE_SIZE),
            total: opt_u32(meta, "total", 0),
            count: opt_u64(&data, "count").unwrap_or(0),
            keep_count: opt_u64(&data, "keep_count").unwrap_or(0),
            loss_count: opt_u64(&data, "loss_count").unwrap_or(0),
        })
    }

    pub async fn delete_invite(
        &self,
        url_code: &str,
        guild_id: &str,
        channel_id: Option<&str>,
    ) -> AppResult<()> {
        let code = valid_invite_code(url_code)?;
        let gid = guild_id.trim();
        if gid.is_empty() {
            return Err(AppError::Format("服务器 ID 无效".into()));
        }
        let mut body = Map::new();
        body.insert("url_code".into(), Value::String(code.to_owned()));
        body.insert("guild_id".into(), Value::String(gid.to_owned()));
        if let Some(cid) = channel_id.map(str::trim).filter(|s| !s.is_empty()) {
            body.insert("channel_id".into(), Value::String(cid.to_owned()));
        }
        self.post("/api/v3/invite/delete", &Value::Object(body))
            .await
            .map(drop)
    }
}
