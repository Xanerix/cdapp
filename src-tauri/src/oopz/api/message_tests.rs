use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::OopzApi;
use crate::error::AppError;

async fn read_req(sock: &mut tokio::net::TcpStream) -> (String, Value) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = sock.read(&mut tmp).await.unwrap();
        if n == 0 {
            break buf.len();
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let path = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .unwrap_or("")
        .to_owned();
    let content_len = head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() < header_end + content_len {
        let n = sock.read(&mut tmp).await.unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body: Value = serde_json::from_slice(&buf[header_end..header_end + content_len]).unwrap();
    (path, body)
}

async fn write_json(sock: &mut tokio::net::TcpStream, body: &Value) {
    let text = serde_json::to_string(body).unwrap();
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    sock.write_all(resp.as_bytes()).await.unwrap();
}

fn build_details_mock_body(items: &[Value]) -> Value {
    if items.len() > 100 {
        return json!({
            "status": false,
            "code": "ERR.000.00005",
            "message": "查询数量超过限制"
        });
    }
    let mut images = Vec::new();
    let mut videos = Vec::new();
    let mut files = Vec::new();
    let mut audios = Vec::new();
    let mut stickers = Vec::new();
    let mut invites = Vec::new();
    for item in items {
        let mid = item["messageId"].as_str().unwrap();
        match item["type"].as_str().unwrap() {
            "IMAGE" => images
                .push(json!({ "messageId": mid, "url": format!("https://cdn.oopz.cn/{mid}.png") })),
            "VIDEO" => videos
                .push(json!({ "messageId": mid, "url": format!("https://cdn.oopz.cn/{mid}.mp4") })),
            "FILE" => files
                .push(json!({ "messageId": mid, "url": format!("https://cdn.oopz.cn/{mid}.bin") })),
            "AUDIO" => audios
                .push(json!({ "messageId": mid, "url": format!("https://cdn.oopz.cn/{mid}.mp3") })),
            "STICKER" => stickers.push(
                json!({ "messageId": mid, "url": format!("https://cdn.oopz.cn/{mid}.webp") }),
            ),
            "INVITE" => invites.push(json!({ "messageId": mid, "code": format!("inv-{mid}") })),
            _ => {}
        }
    }
    json!({
        "status": true,
        "code": "200",
        "data": {
            "images": images,
            "videos": videos,
            "files": files,
            "audios": audios,
            "stickers": stickers,
            "invites": invites,
        }
    })
}

#[tokio::test]
async fn message_details_dedups_pairs_skips_empty_and_chunks_by_100_for_gim_and_im() {
    let dead_api = OopzApi::with_base_url_for_test(
        "http://127.0.0.1:9".into(),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();
    assert_eq!(
        dead_api.message_details(false, &[]).await.unwrap(),
        json!({ "images": [], "videos": [] })
    );
    assert_eq!(
        dead_api
            .message_details(true, &[("", "IMAGE"), ("m1", ""), ("", "")])
            .await
            .unwrap(),
        json!({ "images": [], "videos": [] })
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let batches = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, usize)>::new()));
    let sink = batches.clone();
    let server = tokio::spawn(async move {
        for _ in 0..5 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (path, body) = read_req(&mut sock).await;
            let items = body.as_array().unwrap();
            let resp = build_details_mock_body(items);
            sink.lock().unwrap().push((path, items.len()));
            write_json(&mut sock, &resp).await;
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();

    let kinds = ["IMAGE", "VIDEO", "FILE", "AUDIO", "STICKER", "INVITE"];
    let owned_ids: Vec<String> = (0..234).map(|i| format!("gm-{i:03}")).collect();
    let mut gim_reqs: Vec<(&str, &str)> = vec![("", "IMAGE"), ("gm-000", "")];
    for (idx, id) in owned_ids.iter().enumerate() {
        let kind = kinds[idx % kinds.len()];
        gim_reqs.push((id.as_str(), kind));
        if idx % 7 == 0 {
            gim_reqs.push((id.as_str(), kind));
        }
    }
    gim_reqs.push((owned_ids[0].as_str(), "FILE"));
    gim_reqs.push((owned_ids[0].as_str(), "FILE"));

    let gim_merged = api.message_details(false, &gim_reqs).await.unwrap();
    assert_eq!(gim_merged["images"].as_array().unwrap().len(), 39);
    assert_eq!(gim_merged["videos"].as_array().unwrap().len(), 39);
    assert_eq!(gim_merged["files"].as_array().unwrap().len(), 40);
    assert_eq!(gim_merged["audios"].as_array().unwrap().len(), 39);
    assert_eq!(gim_merged["stickers"].as_array().unwrap().len(), 39);
    assert_eq!(gim_merged["invites"].as_array().unwrap().len(), 39);

    let dm_ids: Vec<String> = (0..105).map(|i| format!("dm-{i:03}")).collect();
    let mut dm_reqs: Vec<(&str, &str)> = Vec::new();
    for id in &dm_ids {
        dm_reqs.push((id.as_str(), "IMAGE"));
        dm_reqs.push((id.as_str(), "IMAGE"));
    }
    let dm_merged = api.message_details(true, &dm_reqs).await.unwrap();
    assert_eq!(dm_merged["images"].as_array().unwrap().len(), 105);
    assert_eq!(dm_merged["images"][0]["messageId"], "dm-000");
    assert_eq!(dm_merged["images"][104]["messageId"], "dm-104");

    server.await.unwrap();
    assert_eq!(
        *batches.lock().unwrap(),
        vec![
            ("/im/session/v1/gimMessageDetails".to_owned(), 100),
            ("/im/session/v1/gimMessageDetails".to_owned(), 100),
            ("/im/session/v1/gimMessageDetails".to_owned(), 35),
            ("/im/session/v1/imMessageDetails".to_owned(), 100),
            ("/im/session/v1/imMessageDetails".to_owned(), 5),
        ]
    );
}

#[tokio::test]
async fn message_details_propagates_limit_error_from_server() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let _ = read_req(&mut sock).await;
        write_json(&mut sock, &build_details_mock_body(&vec![Value::Null; 101])).await;
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();
    let err = api
        .message_details(false, &[("m-1", "IMAGE")])
        .await
        .unwrap_err();
    server.await.unwrap();
    assert!(
        matches!(err, AppError::Api { code: 400, ref message } if message == "查询数量超过限制")
    );
}

#[tokio::test]
async fn message_reactions_filters_non_digits_trims_and_dedups_preserving_order() {
    let dead_api = OopzApi::with_base_url_for_test(
        "http://127.0.0.1:9".into(),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();
    assert_eq!(
        dead_api
            .message_reactions(false, &["", "   ", "local-123", "-5", "99a", "12.3"])
            .await
            .unwrap(),
        json!([])
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let sink = received.clone();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_req(&mut sock).await;
            sink.lock().unwrap().push(req);
            write_json(
                &mut sock,
                &json!({ "status": true, "code": "200", "data": [] }),
            )
            .await;
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();

    let mixed = ["", " 1002 ", "local-99", "1001", "1002", " 1001", "abc"];
    let _ = api.message_reactions(false, &mixed).await.unwrap();
    let _ = api.message_reactions(true, &mixed).await.unwrap();
    server.await.unwrap();

    let captured = received.lock().unwrap();
    assert_eq!(captured.len(), 2);
    assert_eq!(captured[0].0, "/im/session/v1/gimReactions");
    assert_eq!(
        captured[0].1,
        json!([{ "messageId": "1002" }, { "messageId": "1001" }])
    );
    assert_eq!(captured[1].0, "/im/session/v1/imReactions");
    assert_eq!(
        captured[1].1,
        json!([{ "messageId": "1002" }, { "messageId": "1001" }])
    );
}

#[tokio::test]
async fn send_gim_and_im_message_attach_code_list_for_oopz_invites() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let sink = received.clone();
    let server = tokio::spawn(async move {
        for idx in 0..3 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_req(&mut sock).await;
            sink.lock().unwrap().push(req);
            write_json(
                &mut sock,
                &json!({
                    "status": true,
                    "code": "200",
                    "data": { "messageId": format!("{}", 1000 + idx), "timestamp": "1700000000000000" }
                }),
            )
            .await;
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();

    let _ = api
        .send_gim_message(
            "a1",
            "c1",
            false,
            "来玩 https://oopz.cn/i/QU4dGZ，还有 https://www.oopz.vip/s/Ab_9! 重复 https://oopz.cn/i/QU4dGZ",
            None,
            &[],
        )
        .await
        .unwrap();
    let _ = api
        .send_im_message("dm-1", "u2", "oopz://t/Room01", None, &[])
        .await
        .unwrap();
    let _ = api
        .send_im_message("dm-1", "u2", "普通聊天无链接", None, &[])
        .await
        .unwrap();
    server.await.unwrap();

    let captured = received.lock().unwrap();
    assert_eq!(
        captured[0].1["codeList"],
        json!([
            { "code": "QU4dGZ", "type": "i" },
            { "code": "Ab_9", "type": "s" }
        ])
    );
    assert_eq!(
        captured[1].1["codeList"],
        json!([{ "code": "Room01", "type": "t" }])
    );
    assert!(captured[2].1.get("codeList").is_none());
}
