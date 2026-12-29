fn main() {
    // Recognize the desktop project's conditional test helpers without shipping them.
    println!("cargo:rustc-check-cfg=cfg(feature, values(\"test-media\"))");
    // Tauri's custom permission glob needs an explicit Cargo dependency for incremental builds.
    println!("cargo:rerun-if-changed=permissions");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().permissions_path_pattern("./permissions/*.json"),
    ))
    .expect("无效的移动端权限配置");
}
