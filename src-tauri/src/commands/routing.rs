use std::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::platform::{MessageContext, Platform};

use super::{AppState, lock};

fn is_digits(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
}

fn is_alnum_non_digit(id: &str) -> bool {
    !id.is_empty()
        && id.bytes().all(|b| b.is_ascii_alphanumeric())
        && !id.bytes().all(|b| b.is_ascii_digit())
}

fn is_lower_hex32(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_oopz_ulid(id: &str) -> bool {
    id.len() == 26
        && id
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && !id.bytes().all(|b| b.is_ascii_digit())
}

fn is_hyphenated_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn hint_for_guild(s: &AppState, guild_id: &str) -> Option<Platform> {
    if !guild_id.is_empty()
        && (s.oopz_cache.areas().iter().any(|a| a == guild_id) || is_alnum_non_digit(guild_id))
    {
        Some(Platform::Oopz)
    } else if is_digits(guild_id) {
        Some(Platform::Kook)
    } else {
        None
    }
}

fn hint_for_channel(s: &AppState, channel_id: &str) -> Option<Platform> {
    if !channel_id.is_empty() && s.oopz_cache.area_of_channel(channel_id).is_some() {
        Some(Platform::Oopz)
    } else if !channel_id.is_empty() && s.gate.guild_of(channel_id).is_some() {
        Some(Platform::Kook)
    } else if is_alnum_non_digit(channel_id) {
        Some(Platform::Oopz)
    } else if is_digits(channel_id) {
        Some(Platform::Kook)
    } else {
        None
    }
}

fn select_logged_in(
    s: &AppState,
    explicit: Option<Platform>,
    hint: Option<Platform>,
) -> AppResult<Platform> {
    if let Some(p) = explicit {
        return Ok(p);
    }
    match (s.token.is_some(), s.oopz.is_some()) {
        (true, false) => Ok(Platform::Kook),
        (false, true) => Ok(Platform::Oopz),
        (false, false) => Err(AppError::NotLoggedIn),
        (true, true) => Ok(hint.or(s.active_platform).unwrap_or(Platform::Kook)),
    }
}

pub(crate) fn resolve_platform(
    state: &Mutex<AppState>,
    explicit: Option<Platform>,
) -> AppResult<Platform> {
    let s = lock(state)?;
    select_logged_in(&s, explicit, None)
}

pub(crate) fn resolve_platform_for_guild(
    state: &Mutex<AppState>,
    guild_id: &str,
    explicit: Option<Platform>,
) -> AppResult<Platform> {
    let s = lock(state)?;
    let hint = hint_for_guild(&s, guild_id);
    select_logged_in(&s, explicit, hint)
}

pub(crate) fn resolve_platform_for_channel(
    state: &Mutex<AppState>,
    channel_id: &str,
    explicit: Option<Platform>,
) -> AppResult<Platform> {
    let s = lock(state)?;
    let hint = hint_for_channel(&s, channel_id);
    select_logged_in(&s, explicit, hint)
}

pub(crate) fn resolve_platform_for_message(
    state: &Mutex<AppState>,
    msg_id: &str,
    ctx: &MessageContext,
    explicit: Option<Platform>,
) -> AppResult<Platform> {
    let s = lock(state)?;
    let hint = if s.oopz_cache.message_meta(msg_id).is_some() || ctx.raw_timestamp.is_some() {
        Some(Platform::Oopz)
    } else {
        ctx.channel_id
            .as_deref()
            .and_then(|c| hint_for_channel(&s, c))
            .or_else(|| ctx.guild_id.as_deref().and_then(|g| hint_for_guild(&s, g)))
            .or_else(|| {
                if is_hyphenated_uuid(msg_id) {
                    Some(Platform::Kook)
                } else if is_digits(msg_id) {
                    Some(Platform::Oopz)
                } else {
                    None
                }
            })
    };
    select_logged_in(&s, explicit, hint)
}

pub(crate) fn resolve_platform_for_dm(
    state: &Mutex<AppState>,
    chat_code: Option<&str>,
    msg_id: Option<&str>,
    user_id: Option<&str>,
    explicit: Option<Platform>,
) -> AppResult<Platform> {
    let s = lock(state)?;
    let hint = if chat_code.is_some_and(|c| s.oopz_cache.owns_dm(c))
        || msg_id.is_some_and(|m| s.oopz_cache.message_meta(m).is_some_and(|x| x.is_dm))
        || user_id.is_some_and(|u| s.oopz_cache.person(u).is_some())
        || chat_code.is_some_and(is_oopz_ulid)
    {
        Some(Platform::Oopz)
    } else if chat_code.is_some_and(is_lower_hex32) {
        Some(Platform::Kook)
    } else if user_id.is_some_and(is_alnum_non_digit) {
        Some(Platform::Oopz)
    } else if user_id.is_some_and(is_digits) || msg_id.is_some_and(is_hyphenated_uuid) {
        Some(Platform::Kook)
    } else if msg_id.is_some_and(is_digits) {
        Some(Platform::Oopz)
    } else {
        None
    };
    select_logged_in(&s, explicit, hint)
}

pub(crate) fn resolve_platform_for_user(
    state: &Mutex<AppState>,
    user_id: &str,
    guild_id: Option<&str>,
    explicit: Option<Platform>,
) -> AppResult<Platform> {
    let s = lock(state)?;
    let user_id = user_id.trim();
    let guild_id = guild_id.map(str::trim).filter(|g| !g.is_empty());
    let hint = if let Some(gid) = guild_id {
        hint_for_guild(&s, gid)
    } else if !user_id.is_empty()
        && (s.oopz_cache.person(user_id).is_some() || is_alnum_non_digit(user_id))
    {
        Some(Platform::Oopz)
    } else if is_digits(user_id) {
        Some(Platform::Kook)
    } else {
        None
    };
    select_logged_in(&s, explicit, hint)
}
