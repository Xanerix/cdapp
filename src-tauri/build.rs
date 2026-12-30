fn main() {
    println!("cargo:rerun-if-changed=permissions");
    println!("cargo:rustc-check-cfg=cfg(volc_web)");
    let player = std::path::Path::new("../node_modules/@volcengine/rtc");
    println!("cargo:rerun-if-changed={}", player.display());
    if player.join("index.min.js").is_file() && player.join("LICENSE").is_file() {
        println!("cargo:rustc-cfg=volc_web");
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().permissions_path_pattern("./permissions/*.json"),
    ))
    .expect("应用构建配置无效");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg=/DELAYLOAD:VolcEngineRTC.dll");
        println!(
            "cargo:rustc-link-arg-tests=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
}
