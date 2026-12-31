//! Desktop window for the KOOK challenge.
//! The SDK sees only the provider's public instance ID. Credentials and API
//! requests remain in the main window and the Rust login command.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tauri::http::Response;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;
use url::Url;

use super::captcha::{CALLBACK, Challenge};
use crate::error::{AppError, AppResult};

const SCHEME: &str = "kook-captcha";
const TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Default)]
struct Page(Mutex<Option<(String, Value)>>);

impl Page {
    fn serve(&self, label: &str, path: &str) -> Response<Vec<u8>> {
        let missing = || {
            Response::builder()
                .status(404)
                .body(Vec::new())
                .unwrap_or_default()
        };
        let Ok(current) = self.0.lock() else {
            return missing();
        };
        let Some((_, assets)) = current.as_ref().filter(|(key, _)| key == label) else {
            return missing();
        };
        let (key, mime) = match path {
            "/" | "" => ("html", "text/html; charset=utf-8"),
            "/captcha.js" => ("js", "application/javascript; charset=utf-8"),
            "/captcha.css" => ("css", "text/css; charset=utf-8"),
            _ => return missing(),
        };
        let mut response = Response::builder()
            .header("Content-Type", mime)
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header("Referrer-Policy", "no-referrer");
        if key == "html" {
            response = response.header(
                "Content-Security-Policy",
                assets["policy"].as_str().unwrap_or("default-src 'none'"),
            );
        }
        response
            .body(assets[key].as_str().unwrap_or_default().as_bytes().to_vec())
            .unwrap_or_default()
    }
}

pub(crate) fn protocol(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .manage(Page::default())
        .register_uri_scheme_protocol(SCHEME, |ctx, request| {
            ctx.app_handle()
                .state::<Page>()
                .serve(ctx.webview_label(), request.uri().path())
        })
}

fn allowed(url: &Url, hosts: &[&str]) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    (url.scheme() == SCHEME && host == "localhost")
        || (url.scheme() == "https"
            && (host == "kook-captcha.localhost" || (!host.contains('*') && hosts.contains(&host))))
}

struct WindowGuard {
    app: AppHandle,
    label: String,
}

impl Drop for WindowGuard {
    fn drop(&mut self) {
        let page = self.app.state::<Page>();
        if let Ok(mut current) = page.0.lock()
            && current.as_ref().is_some_and(|(key, _)| key == &self.label)
        {
            *current = None;
        }
        if let Some(window) = self.app.get_webview_window(&self.label) {
            let _ = window.destroy();
        }
    }
}

pub(crate) async fn show(app: &AppHandle, challenge: &Challenge) -> AppResult<Url> {
    let label = format!("kook-captcha-{}", rand::random::<u64>());
    let url = Url::parse("kook-captcha://localhost/")
        .map_err(|_| AppError::Other("验证页地址无效".into()))?;
    let hosts = challenge.hosts();
    let (tx, rx) = oneshot::channel();
    let reply = Arc::new(Mutex::new(Some(tx)));
    let nav = reply.clone();
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::CustomProtocol(url))
        .title("KOOK 安全验证")
        .inner_size(420.0, 420.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focused(true)
        .incognito(true)
        .use_https_scheme(true)
        .disable_drag_drop_handler()
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_navigation(move |target| {
            if target.scheme() == "https" && target.host_str() == Some(CALLBACK) {
                if let Ok(mut pending) = nav.lock()
                    && let Some(tx) = pending.take()
                {
                    let _ = tx.send(target.clone());
                }
                return false;
            }
            allowed(target, hosts)
        });
    if let Some((x, y)) = crate::oopz::captcha::centered_position(app) {
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    if let Some(main) = app.get_webview_window("main") {
        builder = builder
            .parent(&main)
            .map_err(|_| AppError::Other("无法打开 KOOK 验证窗口".into()))?
            .skip_taskbar(true);
    }
    *app.state::<Page>()
        .0
        .lock()
        .map_err(|_| AppError::Cancelled)? = Some((label.clone(), challenge.resources()));
    let _guard = WindowGuard {
        app: app.clone(),
        label,
    };
    let window = builder
        .build()
        .map_err(|_| AppError::Other("无法打开 KOOK 验证窗口".into()))?;
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed)
            && let Ok(mut pending) = reply.lock()
        {
            pending.take();
        }
    });
    tokio::time::timeout(TIMEOUT, rx)
        .await
        .map_err(|_| AppError::Other("KOOK 验证超时，请重新获取验证码".into()))?
        .map_err(|_| AppError::Cancelled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Explicit, isolated Windows integration check. Never calls a phone endpoint
    // or provides a solution. The only action is our own page's Cancel button.
    #[cfg(windows)]
    #[test]
    #[ignore = "needs an interactive WebView2 desktop and the public verification SDK"]
    fn windows_challenge_can_load_cancel_and_reopen() {
        let (tx, rx) = std::sync::mpsc::channel();
        let mut context = tauri::generate_context!();
        context.config_mut().app.windows.clear();
        let app = protocol(tauri::Builder::default().any_thread())
            .setup(move |app| {
                WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::External(Url::parse("about:blank")?),
                )
                .visible(false)
                .build()?;
                let app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let result =
                        tokio::time::timeout(Duration::from_secs(90), check_cancel(&app)).await;
                    let _ = tx.send(result);
                    app.exit(0);
                });
                Ok(())
            })
            .build(context)
            .unwrap();
        app.run_return(|_, _| {});
        rx.recv().unwrap().unwrap().unwrap();
    }

    #[cfg(windows)]
    async fn check_cancel(app: &AppHandle) -> Result<(), String> {
        let api = crate::kook::api::Api::new(None).map_err(|_| "HTTP initialization failed")?;
        let settings = api
            .get("/api/v3/user/settings", &[] as &[(&str, &str)])
            .await
            .map_err(|_| "Could not load public verification settings")?;
        let challenge = Challenge::from_settings(&settings)?;
        for _ in 0..2 {
            let cancel = async {
                loop {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    for (label, w) in app.webview_windows() {
                        if label.starts_with("kook-captcha-") {
                            let _ = w.eval("if (document.querySelector('[role=status]')?.textContent === '请完成下方验证') document.getElementById('cancel')?.click()");
                        }
                    }
                }
            };
            let url = tokio::select! {
                result = show(app,&challenge) => result.map_err(|err|err.to_string())?,
                () = cancel => unreachable!(),
            };
            if challenge.result(&url)?.is_some() {
                return Err("Expected cancellation".to_owned());
            }
            if app.state::<Page>().0.lock().unwrap().is_some() {
                return Err("Verification resources were not released".to_owned());
            }
        }
        Ok(())
    }

    #[test]
    fn challenge_assets_are_scoped_to_one_window() {
        let challenge = Challenge::from_settings(&json!({"captcha_instance":12})).unwrap();
        let page = Page(Mutex::new(Some((
            "active".to_owned(),
            challenge.resources(),
        ))));
        for path in ["/", "/captcha.js", "/captcha.css"] {
            let response = page.serve("active", path);
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers()["cache-control"], "no-store");
            assert_eq!(page.serve("main", path).status(), 404);
            assert_eq!(page.serve("previous", path).status(), 404);
        }
        assert_eq!(page.serve("active", "/settings").status(), 404);
        let page = page.serve("active", "/");
        let policy = page.headers()["content-security-policy"].to_str().unwrap();
        assert!(policy.contains("default-src 'none'"));
        assert!(!policy.contains("ipc:"));
        assert!(!policy.contains("unsafe-eval"));
    }

    #[test]
    fn yidun_dns_probe_is_never_a_navigation_target() {
        let challenge = Challenge::from_settings(&json!({
            "sms_captcha":{"provider":"yidun","params":{"instance":"abc"}}
        }))
        .unwrap();
        for host in ["*.nstool.netease.com", "probe.nstool.netease.com"] {
            let url = Url::parse(&format!("https://{host}/ip.js")).unwrap();
            assert!(!allowed(&url, challenge.hosts()));
        }
    }

    #[test]
    fn verification_navigation_only_allows_local_and_matching_provider() {
        let challenge = Challenge::from_settings(&json!({"captcha_instance":12})).unwrap();
        let ok = |url: &str| allowed(&Url::parse(url).unwrap(), challenge.hosts());
        assert!(ok("kook-captcha://localhost/"));
        assert!(ok("https://kook-captcha.localhost/"));
        assert!(ok("https://turing.captcha.qcloud.com/TCaptcha.js"));
        for url in [
            "http://turing.captcha.qcloud.com/",
            "https://cstaticdun.126.net/",
            "https://kook-captcha.localhost.example.org/",
            "kook-captcha://other/",
            "https://turing.captcha.qcloud.com:8888/",
            "https://a@turing.captcha.qcloud.com/",
            "https://kook-verify.localhost/",
            "https://tauri.localhost/",
            "file:///tmp/login",
        ] {
            assert!(!ok(url));
        }
    }
}
