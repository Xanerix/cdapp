use tauri::AppHandle;

use crate::{storage, theme};

pub(crate) fn log_startup_env(app: &AppHandle, cli_data_dir: bool) {
    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    let os_desc = detect_os_summary();
    let cpu_cores = std::thread::available_parallelism().map_or(0, usize::from);
    let log_level = super::resolved_log_level();
    let webview_ver = detect_webview_version();
    let storage_info = storage::info();
    let storage_status = match &storage_info.status {
        storage::Status::Ready => "ready",
        storage::Status::Missing => "missing",
        storage::Status::Locked => "locked",
        storage::Status::Unwritable { .. } => "unwritable",
    };
    let storage_mode = if cli_data_dir {
        "cli_override"
    } else if storage_info.custom {
        "custom_relocated"
    } else {
        "default"
    };
    let (theme_mode, backdrop) = match theme::current(app) {
        Ok(snap) => (
            format!("{:?}", snap.mode).to_ascii_lowercase(),
            snap.backdrop,
        ),
        Err(_) => ("unknown".to_owned(), false),
    };
    let monitor_desc = app.primary_monitor().ok().flatten().map_or_else(
        || "unknown".to_owned(),
        |m| {
            let sz = m.size();
            format!("{}x{}@{:.2}", sz.width, sz.height, m.scale_factor())
        },
    );

    log::info!(
        "启动环境 app=cdapp version={} profile={profile} os=\"{os_desc}\" arch={} family={} cpu_cores={cpu_cores} webview={webview_ver} log_level={log_level} storage_mode={storage_mode} storage_status={storage_status} theme={theme_mode} backdrop={backdrop} primary_display={monitor_desc}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::ARCH,
        std::env::consts::FAMILY,
    );
}

#[cfg(desktop)]
fn detect_webview_version() -> String {
    tauri::webview_version().unwrap_or_else(|_| "unknown".to_owned())
}

#[cfg(not(desktop))]
fn detect_webview_version() -> String {
    "mobile".to_owned()
}

#[cfg(windows)]
pub(super) fn format_windows_os(
    product: Option<&str>,
    display_ver: Option<&str>,
    build: Option<&str>,
    ubr: Option<u32>,
) -> String {
    let build_num = build
        .and_then(|b| b.trim().parse::<u32>().ok())
        .unwrap_or(0);
    let raw_product = product
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Windows");
    let normalized = if build_num >= 22000 && raw_product.starts_with("Windows 10") {
        raw_product.replacen("Windows 10", "Windows 11", 1)
    } else {
        raw_product.to_owned()
    };
    let mut parts = vec![normalized];
    if let Some(dv) = display_ver.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(dv.to_owned());
    }
    if let Some(b) = build.map(str::trim).filter(|s| !s.is_empty()) {
        match ubr {
            Some(u) => parts.push(format!("build {b}.{u}")),
            None => parts.push(format!("build {b}")),
        }
    }
    parts.join(" ")
}

#[cfg(windows)]
fn reg_sz(name: windows::core::PCWSTR) -> Option<String> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
    use windows::core::w;

    let mut buf = [0u16; 128];
    let mut size = u32::try_from(std::mem::size_of_val(&buf)).unwrap_or(256);
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"),
            name,
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast::<c_void>()),
            Some(&raw mut size),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let text = String::from_utf16_lossy(&buf[..len]).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(windows)]
fn reg_dword(name: windows::core::PCWSTR) -> Option<u32> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RegGetValueW};
    use windows::core::w;

    let mut val: u32 = 0;
    let mut size = u32::try_from(std::mem::size_of::<u32>()).unwrap_or(4);
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"),
            name,
            RRF_RT_REG_DWORD,
            None,
            Some((&raw mut val).cast::<c_void>()),
            Some(&raw mut size),
        )
    };
    (status == ERROR_SUCCESS).then_some(val)
}

#[cfg(windows)]
pub(super) fn detect_os_summary() -> String {
    use windows::core::w;
    let product = reg_sz(w!("ProductName"));
    let display_ver = reg_sz(w!("DisplayVersion")).or_else(|| reg_sz(w!("ReleaseId")));
    let build = reg_sz(w!("CurrentBuildNumber")).or_else(|| reg_sz(w!("CurrentBuild")));
    let ubr = reg_dword(w!("UBR"));
    format_windows_os(
        product.as_deref(),
        display_ver.as_deref(),
        build.as_deref(),
        ubr,
    )
}

#[cfg(target_os = "macos")]
fn plist_value(xml: &str, key: &str) -> Option<String> {
    let needle = format!("<key>{key}</key>");
    let rest = xml.get(xml.find(&needle)? + needle.len()..)?;
    let start = rest.find("<string>")? + "<string>".len();
    let tail = rest.get(start..)?;
    let end = tail.find("</string>")?;
    let val = tail.get(..end)?.trim();
    (!val.is_empty()).then(|| val.to_owned())
}

#[cfg(target_os = "macos")]
pub(super) fn detect_os_summary() -> String {
    if let Ok(xml) = std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist") {
        let name = plist_value(&xml, "ProductName").unwrap_or_else(|| "macOS".to_owned());
        let ver = plist_value(&xml, "ProductUserVisibleVersion").unwrap_or_default();
        let build = plist_value(&xml, "ProductBuildVersion").unwrap_or_default();
        let mut parts = vec![name];
        if !ver.is_empty() {
            parts.push(ver);
        }
        if !build.is_empty() {
            parts.push(format!("build {build}"));
        }
        return parts.join(" ");
    }
    "macOS".to_owned()
}

#[cfg(target_os = "linux")]
pub(super) fn detect_os_summary() -> String {
    let distro = std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|line| line.strip_prefix("PRETTY_NAME="))
                .map(|v| v.trim_matches('"').trim().to_owned())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Linux".to_owned());
    let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    match kernel {
        Some(k) => format!("{distro} kernel {k}"),
        None => distro,
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub(super) fn detect_os_summary() -> String {
    std::env::consts::OS.to_owned()
}
