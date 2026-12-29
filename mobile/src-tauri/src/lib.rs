// Share transport, session, voice and storage code. Desktop SDKs stay out of Android.
#[cfg(target_os = "android")]
#[allow(dead_code, unused_imports)]
#[path = "../../../src-tauri/src"]
mod shared {
    pub mod audio {
        pub use crate::mobile_denoise as denoise;
        pub mod capture;
        pub mod dsp;
        pub mod jitter;
        pub mod mic;
        pub mod mixer;
        pub mod output;
    }
    pub mod commands;
    pub mod diag;
    pub mod error;
    pub mod kook;
    pub mod oopz;
    pub mod platform;
    pub mod storage;
    pub mod voice;
}

#[cfg(target_os = "android")]
use shared::*;
#[cfg(target_os = "android")]
pub(crate) mod captcha;
#[cfg(all(test, not(target_os = "android")))]
#[path = "../../../src-tauri/src/kook/captcha.rs"]
mod kook_captcha;
#[cfg(target_os = "android")]
pub mod mobile_denoise;
#[cfg(target_os = "android")]
mod native;
#[cfg(target_os = "android")]
mod oopz_voice;
#[cfg(all(test, not(target_os = "android")))]
#[path = "../../../src-tauri/src/kook/phone.rs"]
mod phone;
#[cfg(target_os = "android")]
mod voice_commands;
#[cfg(any(target_os = "android", test))]
mod voice_gate;
#[cfg(target_os = "android")]
mod voice_native;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(native::plugin())
        .plugin(voice_native::plugin())
        .manage(voice_commands::MobileVoice::default())
        .setup(|app| {
            use tauri::Manager;
            let data = app.path().app_data_dir()?;
            storage::init(&app.path().app_config_dir()?, &data, &data);
            Ok(())
        })
        .manage(std::sync::Mutex::new(commands::AppState::default()))
        .manage(captcha::OopzCaptchaState::default())
        .manage(commands::PhoneLogin::default())
        .invoke_handler(tauri::generate_handler![
            commands::restore_session,
            commands::kook_send_sms,
            commands::kook_login_sms,
            commands::kook_login_password,
            commands::kook_open_policy,
            commands::logout,
            commands::oopz_restore_session,
            commands::oopz_send_sms,
            commands::oopz_login_sms,
            commands::oopz_login_password,
            commands::oopz_logout,
            commands::set_active_platform,
            commands::me,
            commands::guilds,
            commands::guild_folders,
            commands::channels,
            commands::activate_guild,
            commands::guild_access,
            commands::channel_guild,
            commands::members,
            commands::user_profile,
            commands::subscribe_members,
            commands::messages,
            commands::messages_after,
            commands::locate_message,
            commands::send_message,
            commands::mark_read,
            commands::unread,
            commands::conversations,
            commands::dm_chats,
            commands::open_dm,
            commands::dm_messages,
            commands::mark_dm_read,
            commands::send_direct,
            commands::upload,
            commands::upload_cancel,
            commands::gateway_start,
            commands::gateway_reconnect,
            commands::gateway_stop,
            voice_commands::voice_join,
            voice_commands::voice_leave,
            voice_commands::voice_wake,
            voice_commands::voice_set_mic,
            voice_commands::voice_check,
            voice_commands::voice_input,
            voice_commands::voice_mic_test,
            voice_commands::voice_mic_test_stop,
            commands::kook_invite_preview,
            commands::oopz_invite_detail,
            commands::account_state,
            commands::set_account_state,
            commands::rail_order,
            commands::set_rail_order,
            commands::client_log,
        ]);
    builder
        .run(tauri::generate_context!())
        .expect("无法启动 cdapp 移动端");
}
