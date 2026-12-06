use std::sync::Mutex;

use tauri::State;

use super::{AppState, with_api_mutex, with_oopz};
use crate::error::{AppError, AppResult};
use crate::kook::api::{
    KookInviteAccepted, KookInviteCreateReq, KookInviteCreated, KookInviteDefaults,
    KookInviteGuildItem, KookInviteListPage, KookInvitePreview, KookInviteSendReq,
    KookInviteesPage,
};
use crate::oopz::api::{OopzFriendItem, OopzInviteGenerated, OopzInvitePreview};

#[tauri::command]
pub async fn kook_invite_defaults(
    state: State<'_, Mutex<AppState>>,
) -> AppResult<KookInviteDefaults> {
    with_api_mutex(&state, |a| async move { a.invite_defaults().await }).await
}

#[tauri::command]
pub async fn kook_invite_create(
    req: KookInviteCreateReq,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<KookInviteCreated> {
    with_api_mutex(&state, move |a| async move { a.create_invite(&req).await }).await
}

#[tauri::command]
pub async fn kook_invitable_guilds(
    state: State<'_, Mutex<AppState>>,
) -> AppResult<Vec<KookInviteGuildItem>> {
    with_api_mutex(&state, |a| async move { a.invitable_guilds().await }).await
}

#[tauri::command]
pub async fn kook_invite_send(
    req: KookInviteSendReq,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<()> {
    with_api_mutex(&state, move |a| async move { a.send_invite(&req).await }).await
}

#[tauri::command]
pub async fn kook_invite_list(
    guild_id: String,
    page: Option<u32>,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<KookInviteListPage> {
    let p = page.unwrap_or(1);
    with_api_mutex(
        &state,
        move |a| async move { a.invite_list(&guild_id, p).await },
    )
    .await
}

#[tauri::command]
pub async fn kook_invite_invitees(
    url_code: String,
    guild_id: String,
    page: Option<u32>,
    status: Option<i64>,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<KookInviteesPage> {
    let p = page.unwrap_or(1);
    with_api_mutex(&state, move |a| async move {
        a.invite_invitees(&url_code, &guild_id, p, status).await
    })
    .await
}

#[tauri::command]
pub async fn kook_invite_delete(
    url_code: String,
    guild_id: String,
    channel_id: Option<String>,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<()> {
    with_api_mutex(&state, move |a| async move {
        a.delete_invite(&url_code, &guild_id, channel_id.as_deref())
            .await
    })
    .await
}

#[tauri::command]
pub async fn kook_invite_preview(
    code: String,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<KookInvitePreview> {
    with_api_mutex(
        &state,
        move |a| async move { a.preview_invite(&code).await },
    )
    .await
}

#[tauri::command]
pub async fn kook_invite_accept(
    code: String,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<KookInviteAccepted> {
    with_api_mutex(&state, move |a| async move { a.accept_invite(&code).await }).await
}

#[tauri::command]
pub async fn oopz_invite_generate(
    area: String,
    channel: Option<String>,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<OopzInviteGenerated> {
    with_oopz(&state, move |api, _, _| async move {
        api.generate_invite(&area, channel.as_deref()).await
    })
    .await
}

#[tauri::command]
pub async fn oopz_friends(state: State<'_, Mutex<AppState>>) -> AppResult<Vec<OopzFriendItem>> {
    with_oopz(&state, move |api, cache, _| async move {
        api.friendship_list(&cache).await
    })
    .await
}

#[tauri::command]
pub async fn oopz_invite_detail(
    code: String,
    state: State<'_, Mutex<AppState>>,
) -> AppResult<OopzInvitePreview> {
    with_oopz(&state, move |api, _, _| async move {
        api.invite_detail(&code).await
    })
    .await
}

#[tauri::command]
pub async fn oopz_invite_accept(area: String, state: State<'_, Mutex<AppState>>) -> AppResult<()> {
    with_oopz(&state, move |api, cache, _| async move {
        let trimmed = area.trim();
        if trimmed.is_empty() {
            return Err(AppError::Format("域 ID 无效".into()));
        }
        api.enter_area(trimmed).await?;
        let mut areas = cache.areas();
        if !areas.iter().any(|a| a == trimmed) {
            areas.push(trimmed.to_owned());
            cache.set_areas(areas);
        }
        Ok(())
    })
    .await
}
