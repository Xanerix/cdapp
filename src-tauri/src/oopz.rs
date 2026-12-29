pub(crate) mod api;
pub(crate) mod auth;
pub(crate) mod cache;
#[cfg(desktop)]
pub(crate) mod captcha;
#[cfg(mobile)]
pub(crate) use crate::captcha;
pub(crate) mod crypto;
pub(crate) mod emoji_font;
pub(crate) mod gateway;
pub mod perms;
#[cfg(windows)]
pub(crate) mod share;
pub(crate) mod voice;
