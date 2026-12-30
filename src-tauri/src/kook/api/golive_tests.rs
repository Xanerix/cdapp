use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

use super::{Api, tests::read_http_request};
use crate::error::{AppError, AppResult};
use crate::kook::golive::{Tier, Vendor, Watch};

const GRANT: &str = r#"{"code":0,"data":{"vendor":"agora","agora_options":{"enable":true,"appId":"app","channelName":"room","token":"test"}}}"#;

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
