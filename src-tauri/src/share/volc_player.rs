use tauri::http::{Method, Request, Response, StatusCode};

const CSP: &str = "default-src 'none'; script-src 'self'; worker-src blob:; media-src blob:; \
    style-src 'unsafe-inline'; connect-src https://*.rtc.volcvideo.com wss://*.rtc.volcvideo.com \
    https://*.volcvideos.com wss://*.volcvideos.com; frame-ancestors http://tauri.localhost http://localhost:1420; \
    form-action 'none'; base-uri 'none'";

pub(crate) fn protocol(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.register_uri_scheme_protocol("rtc.tauri", |ctx, req| serve(ctx.webview_label(), &req))
}

fn serve(label: &str, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri = req.uri();
    let asset = if label == "main"
        && req.method() == Method::GET
        && uri.authority().is_some_and(|a| a.as_str() == "localhost")
        && uri.query().is_none()
    {
        asset(uri.path())
    } else {
        None
    };
    let Some((mime, body)) = asset else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap_or_default();
    };
    Response::builder()
        .header("Content-Type", mime)
        .header("Content-Security-Policy", CSP)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header(
            "Permissions-Policy",
            "camera=(), microphone=(), display-capture=()",
        )
        .body(body.to_vec())
        .unwrap_or_default()
}

fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    const JS: &str = "application/javascript; charset=utf-8";
    match path {
        "/" => Some(("text/html; charset=utf-8", br#"<!doctype html><html><head><meta charset="utf-8"></head><body><script src="/receiver.js"></script><script src="/rtc.js"></script></body></html>"#)),
        "/receiver.js" => Some((JS, include_bytes!("../../../src/webviews/volcReceiver.js"))),
        #[cfg(volc_web)]
        "/rtc.js" => Some((JS, include_bytes!("../../../node_modules/@volcengine/rtc/index.min.js"))),
        #[cfg(volc_web)]
        "/license" => Some(("text/plain; charset=utf-8", include_bytes!("../../../node_modules/@volcengine/rtc/LICENSE"))),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_viewer_is_limited_to_main_and_static_assets() {
        let get = |label, path| {
            let req = Request::get(format!("rtc.tauri://localhost{path}"))
                .body(Vec::new())
                .unwrap();
            serve(label, &req)
        };
        for (label, path) in [
            ("pip", "/"),
            ("main", "/unknown"),
            ("main", "/rtc.js?token"),
            ("other", "/receiver.js"),
        ] {
            assert_eq!(get(label, path).status(), StatusCode::NOT_FOUND);
        }
        let res = get("main", "/");
        assert_eq!(res.status(), StatusCode::OK);
        let policy = res.headers()["Content-Security-Policy"].to_str().unwrap();
        assert!(policy.contains("default-src 'none'"));
        assert!(!policy.contains("unsafe-eval"));
        assert!(!policy.contains("ipc"));
        assert!(!res.headers()["Permissions-Policy"].is_empty());
        assert_eq!(
            get("main", "/receiver.js").body().as_slice(),
            include_bytes!("../../../src/webviews/volcReceiver.js")
        );
    }
}
