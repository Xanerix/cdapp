//! Private Rust ↔ Activity bridge. RTC credentials never enter WebView IPC.
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Wry,
    ipc::Channel,
    plugin::{PluginHandle, TauriPlugin},
};
use tokio::sync::broadcast;

use crate::error::{AppError, AppResult};

static PLUGIN: OnceLock<PluginHandle<Wry>> = OnceLock::new();
// Tauri retains native channels. Share one across all joins and filter obsolete events by id.
static EVENTS: OnceLock<Channel<Value>> = OnceLock::new();
static RTC: OnceLock<broadcast::Sender<Value>> = OnceLock::new();

pub fn plugin() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("mobile-voice")
        .setup(|_, api| {
            let handle =
                api.register_android_plugin("io.github.mistyry.cdapp.mobile", "VoicePlugin")?;
            PLUGIN.set(handle).map_err(|_| "重复注册语音组件")?;
            Ok(())
        })
        .build()
}

fn rtc() -> &'static broadcast::Sender<Value> {
    RTC.get_or_init(|| broadcast::channel(128).0)
}

pub fn subscribe() -> broadcast::Receiver<Value> {
    rtc().subscribe()
}

#[derive(Deserialize)]
struct ResultCode {
    #[serde(default)]
    code: i32,
}

pub async fn call(method: &str, args: Value) -> AppResult<()> {
    let plugin = PLUGIN
        .get()
        .ok_or_else(|| AppError::Other("手机语音组件未就绪".into()))?;
    let result: ResultCode = plugin
        .run_mobile_plugin_async(method, args)
        .await
        .map_err(|_| AppError::Other("无法调用手机语音组件".into()))?;
    match result.code {
        0 => Ok(()),
        -10001 => Err(AppError::Other(
            "麦克风权限未开启，可在系统设置中允许 cdapp 使用麦克风".into(),
        )),
        -10002 => Err(AppError::Other("请回到语音频道后再开麦".into())),
        -10003 => Err(AppError::Other("其他应用正在使用音频，请稍后再试".into())),
        -10004 => Err(AppError::Other("手机音频组件执行失败".into())),
        -10005 => Err(AppError::Other("声网依赖库加载失败".into())),
        -10006 => Err(AppError::Other("未能读取声网 SDK 版本".into())),
        -10008 => Err(AppError::Other(
            "无法启动语音前台服务，请回到应用重试".into(),
        )),
        code => Err(AppError::Other(format!("语音设备操作失败（{code}）"))),
    }
}

pub async fn prepare(
    app: &AppHandle,
    generation: u64,
    kook: bool,
    probe: bool,
    gain: u16,
) -> AppResult<()> {
    let events = EVENTS.get_or_init(|| {
        let app = app.clone();
        Channel::new(move |body| {
            let msg = body.deserialize::<Value>()?;
            if matches!(msg["type"].as_str(), Some("mute" | "leave")) {
                if let Some(generation) = msg["generation"].as_u64() {
                    crate::voice_commands::control(&app, generation, msg["type"] == "leave");
                }
            } else {
                let _ = rtc().send(msg);
            }
            Ok(())
        })
    });
    call(
        "prepareVoice",
        json!({"events":events, "generation":generation, "kook":kook, "probe":probe, "gain":gain}),
    )
    .await
}

pub async fn finish(generation: u64) {
    let _ = call("releaseVoice", json!({"generation":generation})).await;
}

pub async fn permission(generation: u64, ticket: u64) -> AppResult<()> {
    call(
        "microphone",
        json!({"generation":generation,"ticket":ticket}),
    )
    .await
}

pub async fn status(generation: u64, phase: Option<crate::voice::Phase>, muted: bool, ticket: u64) {
    let _ = call(
        "voiceStatus",
        json!({"generation":generation, "phase":phase, "muted":muted, "ticket":ticket}),
    )
    .await;
}
