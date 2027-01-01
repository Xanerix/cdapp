use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

use super::{Api, tests::read_http_request};
use crate::error::{AppError, AppResult};
use crate::kook::golive::{Tier, Vendor, Watch};
use crate::share::signaling::{LiveEncoding, ShareSignaling, Simulcast};

const GRANT: &str = r#"{"code":0,"data":{"vendor":"agora","agora_options":{"enable":true,"appId":"app","channelName":"room","token":"test"}}}"#;

#[tokio::test]
async fn live_and_tier_changes_replace_the_secondary_stream() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api =
        Api::with_base_url_for_test(format!("http://{}", listener.local_addr().unwrap()), None)
            .unwrap();
    let tier = Tier {
        resolution: 1080,
        frame_rate: 60,
        mode: 0,
    };
    let serve = async {
        for (path, resolution, fps, bitrate, layer) in [
            ("go-live", 1080, 60, 5_950_000, Some(4_250_000)),
            ("go-live-update", 1080, 30, 4_250_000, Some(2_850_000)),
            ("go-live-update", 720, 30, 2_850_000, None),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (method, url, _, data) = read_http_request(&mut socket).await;
            assert_eq!(method, "POST");
            assert_eq!(url, format!("/api/v3/gateway/{path}"));
            let body = serde_json::from_slice::<Value>(&data).unwrap();
            assert_eq!(body["resolution"], resolution);
            assert_eq!(body["frame_rate"], fps);
            let mut reply = if path == "go-live" {
                serde_json::from_str::<Value>(GRANT).unwrap()
            } else {
                serde_json::json!({"code":0,"data":{}})
            };
            reply["data"]["max_bitrate"] = bitrate.into();
            if resolution == 1080 {
                reply["data"]["max_bitrate_h265"] = (bitrate * 4 / 5).into();
            }
            reply["data"]["medium_layer_options"] = layer.map_or(
                Value::Null,
                |bps| serde_json::json!({"resolution":720,"frame_rate":fps,"bitrate":bps}),
            );
            let payload = reply.to_string();
            let http = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            socket.write_all(http.as_bytes()).await.unwrap();
        }
    };
    let request = async {
        let grant = api
            .start_live("room", "user", tier, Vendor::Agora)
            .await
            .unwrap();
        assert_eq!(
            grant.encoding,
            LiveEncoding {
                max_bitrate: 5_950_000,
                max_bitrate_h265: Some(4_760_000),
                simulcast: Simulcast::Auto {
                    resolution: 720,
                    frame_rate: 60,
                    bitrate: 4_250_000
                }
            }
        );
        let tier = Tier {
            frame_rate: 30,
            ..tier
        };
        let changed = api.update_live("room", "user", tier).await.unwrap();
        assert_eq!(
            changed,
            LiveEncoding {
                max_bitrate: 4_250_000,
                max_bitrate_h265: Some(3_400_000),
                simulcast: Simulcast::Auto {
                    resolution: 720,
                    frame_rate: 30,
                    bitrate: 2_850_000
                }
            }
        );
        let tier = Tier {
            resolution: 720,
            ..tier
        };
        let changed = api.update_live("room", "user", tier).await.unwrap();
        assert_eq!(changed.simulcast, Simulcast::Disabled);
        assert_eq!(changed.max_bitrate_h265, None);
    };
    tokio::join!(serve, request);
}

async fn run(responses: &[Option<(u16, &str)>], live: bool) -> AppResult<Option<Watch>> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let api = Api::with_base_url_for_test(base, None).unwrap();
    let mut count = 0;
    let mut first = None;
    let serve = async {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (method, path, _, data) = read_http_request(&mut socket).await;
            assert_eq!(method, "POST");
            assert_eq!(path, "/api/v3/gateway/go-live");
            let body = serde_json::from_slice::<Value>(&data).unwrap();
            assert_eq!(body["role"], if live { "live" } else { "audience" });
            assert_eq!(first.get_or_insert_with(|| body.clone()), &body);
            let answer = responses[count];
            count += 1;
            if let Some((status, payload)) = answer {
                let reply = format!(
                    "HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        }
    };
    let request = async {
        if live {
            let tier = Tier {
                resolution: 720,
                frame_rate: 30,
                mode: 0,
            };
            api.go_live("room", "user", tier, Vendor::Agora)
                .await
                .map(|_| None)
        } else {
            api.go_live_watch("room", "user").await.map(Some)
        }
    };
    let result = tokio::select! {
        () = serve => unreachable!(),
        result = request => result,
    };
    assert_eq!(count, responses.len());
    result
}

#[tokio::test]
async fn audience_recovers_from_one_interrupted_request() {
    let watch = run(&[None, Some((200, GRANT))], false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(watch.vendor, Vendor::Agora);
    assert_eq!(watch.options.channel_name, "room");
    assert!(matches!(
        run(&[None, None], false).await,
        Err(AppError::Http(_))
    ));
}

#[tokio::test]
async fn audience_does_not_retry_http_rejections_or_invalid_responses() {
    for response in [
        (401, "{}"),
        (403, "{}"),
        (429, "{}"),
        (503, "{}"),
        (200, r#"{"code":40000,"message":"no voice"}"#),
        (200, "invalid"),
        (200, r#"{"code":0,"data":{}}"#),
    ] {
        assert!(run(&[Some(response)], false).await.is_err());
    }
}

#[tokio::test]
async fn interrupted_publisher_request_is_not_repeated() {
    assert!(matches!(run(&[None], true).await, Err(AppError::Http(_))));
}
