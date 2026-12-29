# cdapp Android

频道优先的移动客户端。Android 使用独立的 Tauri 工程和包名，复用仓库根目录的 SolidJS 会话状态、权限判断、发件箱，以及 Rust 的 KOOK 和 OOPZ 登录、HTTP 和网关实现。桌面工程仍从仓库根目录构建。

## 如何使用

- KOOK 默认打开「验证码登录」。核对区号和手机号，阅读并同意平台协议，点「获取验证码」完成人机验证。输入收到的 6 位验证码即可登录。未注册的手机号可能创建新账号。
- 已设置 KOOK 密码的用户也可以选择「密码登录」。手机端仅提供验证码和密码两种登录方式。
- OOPZ 支持手机号加验证码或密码。请求短信验证码时会打开独立的人机验证窗口，可以用系统返回键取消。
- 登录一个平台后，在「我的」中添加另一个平台。点已登录账号可以手动重连或单独退出。
- 选择服务器或域后，再点频道进入聊天。已读只在应用可见、聊天页未被弹层遮挡且滚动到底部时提交。
- 「私信」可以按平台筛选。频道右上角的成员列表也能发起私信。进入私信不会自动发消息。
- 支持历史分页、实时消息、文字、引用回复和图片。沿用现有附件规则，单个文件最多 5 MB，OOPZ 只允许图片，KOOK 也允许普通附件。遇到发送结果不明时先点「核实结果」，避免重复发送。
- 语音频道右侧的「加入」会打开确认面板。OOPZ 的频道名仍可进入文字聊天，KOOK 加入语音后可按频道权限进入文字聊天。
- 暂无屏幕共享和系统级离线推送。应用长时间留在后台时，Android 可能暂停网络连接，回到前台会尝试重连并同步。

登录会话由 Android Keystore 中的密钥保护。应用不保存登录密码或短信验证码，关闭了系统备份，独立调试版不会读取桌面凭据。退出一个平台会清理该平台的凭据和待发内容。草稿、已加载消息和发件箱只保存在本次进程内。调试 APK 允许调试连接，仅用于可信设备上的开发测试。

## 语音频道

1. 在 KOOK 服务器或 OOPZ 域中选择语音频道，点「加入」再点「静音加入」。加密频道会提示输入频道密码。加入后，其他成员可以看到你在线。
2. 连接成功后可以收听。Android 13 及以上首次加入时可能会请求通知权限。允许后可从通话通知闭麦和退出。点「开麦」时才会申请通话所需的录音权限。拒绝录音权限仍可收听。
3. 返回频道列表、私信或聊天页后，语音控制条仍可静音和挂断。点控制条左侧查看成员与发言状态。切换语音频道会退出原频道，新频道从静音开始。
4. **切到后台或息屏会保留当前开麦状态**。通话期间使用 Android 前台服务。静音加入只申请播放类型，前台主动开麦并授权后才添加麦克风类型。拒绝通知权限可能导致通知栏不显示按钮，这时请回到应用闭麦。实际断线重连或失去发言权限后仍需手动开麦。系统强制停止应用、网络中断或设备省电限制仍可能影响通话。
5. 点语音控制条左侧可以调整麦克风增益并观察发言电平。KOOK 默认 150%，可切换降噪。OOPZ 默认 100%，使用声网的采集增益。两个平台的增益可在 50% 到 200% 之间调整，分别保存在本机，不改动系统音量。

### 排查音量小或断线

- 先离开语音频道，打开「我的 → 语音检测 → 麦克风」。点「测试麦克风」并正常说话。检测使用 KOOK 的本地处理流程，持续最多 8 秒，只计算电平，不录制文件、不上传声音。关闭面板或切到后台会停止检测。
- 两条电平使用相同刻度，分别对应增益前和降噪后的信号。检测结束后显示本轮峰值。采集输入已经很低时，可用相同距离和说话音量换一个输入设备再测。如果主要是处理输出偏低，先关降噪对比，再逐步增加增益。出现破音时调低增益。实际通话效果由另一端确认。
- 「组件检测」会检查静音输出、Opus 编解码与混音、KOOK 本地 WebRTC 初始化、声网 JNI 库及原生回调，无需麦克风权限。语音检测页也会显示本次应用运行期间最近一次重连的时间、平台和故障类别，不记录频道名或音频。

## 开发与构建

仓库根目录执行一次 `bun install --frozen-lockfile`。移动端使用父目录的前端依赖，拥有独立的 Vite 入口、端口 1430、Cargo.lock 和 Android Studio 工程。Gradle 会从声网 Maven 仓库解析 Android 语音基础包，无需桌面 RTC SDK。

```sh
cd mobile
bun run check
bun run test
bun run build
```

普通浏览器打开 `bun run dev` 只会显示设备提示。真实登录需要 Android 上的 Tauri 桥接。构建 ARM64 版本时配置 `ANDROID_HOME`、`NDK_HOME` 和 `JAVA_HOME`，将 `ANDROID_NDK_HOME` 指向同一 NDK 目录供 Opus 构建使用。把 Android SDK 的 platform-tools、CMake 和 Ninja 所在目录加入 PATH。此工程使用 SDK 36、最低 API 26。本机验证使用 JDK 21、NDK 28.2.13676358、CMake 3.22.1 和 Rust 1.97。

```sh
rustup target add aarch64-linux-android
bun run android
```

调试 APK 位于 `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`，显示为「cdapp 调试版」，包名为 `io.github.mistyry.cdapp.mobile.debug`。使用相同签名可以覆盖安装预览版。工程已初始化，原生插件位于 `src-tauri/gen/android/app/src/main/java/io/github/mistyry/cdapp/mobile/`，请保留其中的 Kotlin 源文件。

## 验证

1. `bun run test` 检查双账号路由、权限、收发、去重、草稿和退出隔离。`cargo test --locked --manifest-path src-tauri/Cargo.toml --lib` 可在开发机检查登录表单、响应解析、验证回调和开麦授权时序，不发送短信。
2. `bun run test:ui` 构建正式前端并运行 Python Playwright 测试。需要 Python 的 playwright 包和 Chromium，可通过 `CHROMIUM_EXECUTABLE_PATH` 指定浏览器。测试仅加载本地 dist，在浏览器内注入合成 IPC 数据并阻止外部请求。语音用例覆盖权限拒绝、禁麦、密码、切换平台、延迟事件和取消连接。测试桥位于 tests 目录，不打进 APK。
3. 原生测试位于 `src-tauri/gen/android/app/src/androidTest/`。使用同一个调试签名构建应用和测试 APK。测试槽位与真实账号分开，验证页测试只走取消回调。`VoiceServiceTest` 在已授予通知及录音权限的隔离 Android 测试镜像中检查前台服务、后台通知控制和旧操作失效。用 `-no-audio` 启动模拟器后可加测试参数 `-e virtualInput true`，以虚拟音频源检查切后台 12 秒后是否仍能收帧、是否被系统静音。测试不连接真实语音频道。
4. 实际联调请使用本人授权的账号与专用测试会话。分别登录、重启恢复、在两个平台各发一条频道消息和私信，用另一个客户端检查接收和回复，再断网重连、单独退出一个账号。无需提供登录凭据或聊天内容。

## 代码入口

| 位置 | 职责 |
| --- | --- |
| `src/App.tsx`、`src/Login.tsx` | 移动导航、登录、账号管理 |
| `../src/components/auth/KookLogin.tsx`、`../src-tauri/src/commands/kook_login.rs`、`../src-tauri/src/kook/phone.rs` | 共享 KOOK 手机号表单、短信与密码登录和账号校验，扫码组件仅由桌面端提供 |
| `../src-tauri/src/kook/captcha.rs`、`../src-tauri/src/kook/captcha.js` | 根据平台配置在独立 WebView 中加载易盾或腾讯验证组件 |
| `src/Lists.tsx`、`src/Chat.tsx`、`src/Composer.tsx` | 频道、私信、历史消息、回复和发件箱 |
| `src/Voice.tsx`、`src/Microphone.tsx`、`../src/stores/voice/` | 语音频道面板、通话控制条、增益与电平检测 |
| `src-tauri/src/voice_commands.rs`、`src-tauri/src/voice_gate.rs` | 频道切换、静音入场、麦克风授权与撤销 |
| `../src-tauri/src/kook/voice/`、`../src-tauri/src/audio/` | KOOK 信令、WebRTC、Opus、混音与设备采集播放 |
| `../src-tauri/src/oopz/voice/room.rs`、`src-tauri/src/oopz_voice.rs` | OOPZ 房间与成员协议、Android RTC 会话 |
| `src-tauri/src/voice_native.rs`、`VoicePlugin.kt`、`VoiceService.kt`、`AgoraAudio.kt` | Android 权限、音频焦点、前台服务、通知控制与声网语音 SDK |
| `../src/components/auth/`、`../src/stores/session/` | 两端共用的验证、网关、消息和权限逻辑 |
| `src-tauri/src/lib.rs`、`src-tauri/permissions/chat.json` | Android 命令注册与 WebView 权限 |
| `src-tauri/src/native.rs`、`src-tauri/src/captcha.rs` | Android 会话存储桥、TLS 客户端和人机验证 |
| `../src-tauri/src/commands/`、`../src-tauri/src/platform/` | 两端共用的命令、平台协议和会话生命周期 |

`__CDAPP_MOBILE__` 仅在移动端 Vite 配置中启用。共享 Rust 代码通过目标平台条件编译隔离音频、RTC、系统窗口与凭据存储。移动端主 WebView 通过命令白名单访问聊天、语音和事件监听接口。声网房间凭据只在 Rust 与原生插件之间传递。验证码 WebView 没有 Tauri IPC 桥。
