use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::hydrate::hydrate_message_rows;
use crate::oopz::api::OopzApi;
use crate::oopz::cache::OopzCache;

async fn read_req(sock: &mut tokio::net::TcpStream) -> (String, String) {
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
    let body = String::from_utf8_lossy(&buf[header_end..header_end + content_len]).to_string();
    (path, body)
}

fn mock_resp(path: &str) -> String {
    if path.contains("personInfos") || path.contains("person/infos") || path.contains("person") {
        json!({
            "status": true,
            "code": "200",
            "data": [
                { "uid": "u-author", "name": "作者", "avatar": "" },
                { "uid": "u-mention", "name": "被提及人", "avatar": "" },
                { "uid": "u-ref", "name": "引用作者", "avatar": "" }
            ]
        })
        .to_string()
    } else if path.contains("getUserAreaNicknames") {
        json!({
            "status": true,
            "code": "200",
            "data": {
                "nicknames": {
                    "u-mention": "域内昵称"
                }
            }
        })
        .to_string()
    } else if path.contains("officialSticker") {
        json!({
            "status": true,
            "code": "200",
            "data": {
                "list": [{
                    "id": "p1",
                    "sticker": [{
                        "id": "024",
                        "name": "布",
                        "width": 100,
                        "height": 100,
                        "sourceUrl": "https://resourcecdn.oopz.cn/official_sticker/paper.webp",
                        "previewUrl": "https://resourcecdn.oopz.cn/official_sticker/paper_p.webp"
                    }]
                }]
            }
        })
        .to_string()
    } else if path.contains("gimMessageDetails") {
        json!({
            "status": true,
            "code": "200",
            "data": {
                "stickers": [{
                    "messageId": "1001",
                    "fileKey": "/im/s.webp",
                    "url": "https://stickercdn.oopz.cn/im/s.webp",
                    "animated": false
                }],
                "images": [
                    {
                        "messageId": "1003",
                        "rawImage": {
                            "fileKey": "/im/k1.webp",
                            "url": "https://imimagecdn.oopz.cn/im/k1.webp",
                            "attachmentType": "IMAGE"
                        }
                    },
                    {
                        "messageId": "1003",
                        "rawImage": {
                            "fileKey": "/im/k2.webp",
                            "url": "https://imimagecdn.oopz.cn/im/k2.webp",
                            "attachmentType": "IMAGE"
                        }
                    }
                ]
            }
        })
        .to_string()
    } else {
        r#"{"status":true,"code":"200","data":[]}"#.to_owned()
    }
}

fn sample_hydrate_payload() -> Value {
    json!({
        "messages": [
            {
                "messageId": "1001",
                "area": "a1",
                "channel": "c1",
                "person": "u-author",
                "timestamp": "1794813653660001",
                "type": "STICKER",
                "content": "",
                "attachments": []
            },
            {
                "messageId": "1002",
                "area": "a1",
                "channel": "c1",
                "person": "u-author",
                "timestamp": "1794813653660002",
                "type": "TEXT",
                "content": "![STICKER]('024')"
            },
            {
                "messageId": "1003",
                "area": "a1",
                "channel": "c1",
                "person": "u-author",
                "timestamp": "1794813653660003",
                "type": "TEXT",
                "content": "(met)u-mention(met) ![IMAGEw10h10](/im/k1.webp)\n![IMAGEw10h10](/im/k2.webp)",
                "referenceMessageId": "1000",
                "attachments": [{
                    "fileKey": "/im/k1.webp",
                    "url": "https://imimagecdn.oopz.cn/im/k1.webp",
                    "attachmentType": "IMAGE"
                }]
            }
        ],
        "referenceMessages": [{
            "messageId": "1000",
            "area": "a1",
            "channel": "c1",
            "person": "u-ref",
            "timestamp": "1794813653660000",
            "type": "TEXT",
            "content": "原消息"
        }]
    })
}

#[tokio::test]
async fn hydrates_stickers_official_stickers_mixed_images_and_mentions() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let reqs = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
    let sink = reqs.clone();
    let server = tokio::spawn(async move {
        for _ in 0..5 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (path, body) = read_req(&mut sock).await;
            sink.lock().unwrap().push((path.clone(), body));
            let resp_json = mock_resp(&path);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_json.len(),
                resp_json
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("me-uid".into(), "sig-1".into())),
    )
    .unwrap();
    let cache = OopzCache::default();
    let data = sample_hydrate_payload();

    let items = hydrate_message_rows(&api, &cache, "a1", "c1", false, "me-uid", &data).await;
    server.await.unwrap();

    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["type"], 2);
    assert_eq!(items[0]["sticker"], true);
    assert_eq!(items[0]["content"], "https://stickercdn.oopz.cn/im/s.webp");
    assert_eq!(items[1]["type"], 2);
    assert_eq!(items[1]["sticker"], true);
    assert_eq!(
        items[1]["content"],
        "https://resourcecdn.oopz.cn/official_sticker/paper.webp"
    );
    assert!(cache.official_stickers_loaded());
    assert_eq!(items[2]["type"], 1);
    assert_eq!(items[2]["oopzAttachments"].as_array().unwrap().len(), 2);
    assert_eq!(items[2]["kmarkdown"]["mention_part"][0]["id"], "u-mention");
    assert_eq!(
        items[2]["kmarkdown"]["mention_part"][0]["username"],
        "域内昵称"
    );
    assert_eq!(items[2]["quote"]["author"]["username"], "引用作者");

    let recorded = reqs.lock().unwrap();
    let detail_req = recorded
        .iter()
        .find(|(p, _)| p.contains("gimMessageDetails"))
        .unwrap();
    let detail_body: Value = serde_json::from_str(&detail_req.1).unwrap();
    let detail_arr = detail_body.as_array().unwrap();
    assert!(
        detail_arr
            .iter()
            .any(|x| x["messageId"] == "1001" && x["type"] == "STICKER")
    );
    assert!(
        detail_arr
            .iter()
            .any(|x| x["messageId"] == "1003" && x["type"] == "IMAGE")
    );
    assert!(recorded.iter().any(|(p, _)| p.contains("officialSticker")));
}

#[tokio::test]
async fn hydrates_empty_url_attachments_and_audio_details() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let reqs = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
    let sink = reqs.clone();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (path, body) = read_req(&mut sock).await;
            sink.lock().unwrap().push((path.clone(), body));
            let resp_json = if path.contains("gimMessageDetails") {
                json!({
                    "status": true,
                    "code": "200",
                    "data": {
                        "audios": [{
                            "messageId": "2001",
                            "rawAudio": {
                                "url": "https://imaudiocdn.oopz.cn/a.mp3",
                                "duration": 9,
                                "displayName": "voice.mp3"
                            }
                        }],
                        "videos": [{
                            "messageId": "2002",
                            "rawVideo": {
                                "url": "https://imvideocdn.oopz.cn/clip.mp4",
                                "duration": 15,
                                "displayName": "clip.mp4"
                            }
                        }]
                    }
                })
                .to_string()
            } else {
                r#"{"status":true,"code":"200","data":[]}"#.to_owned()
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_json.len(),
                resp_json
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("me-uid".into(), "sig-1".into())),
    )
    .unwrap();
    let cache = OopzCache::default();
    cache.remember_person(crate::oopz::cache::CachedPerson {
        uid: "u1".into(),
        pid: "1".into(),
        common_id: "1".into(),
        name: "甲".into(),
        avatar: String::new(),
        bot: false,
        system: false,
    });
    let data = json!({
        "messages": [
            {
                "messageId": "2001",
                "area": "a1",
                "channel": "c1",
                "person": "u1",
                "timestamp": "1794813653660100",
                "type": "AUDIO",
                "content": "",
                "attachments": []
            },
            {
                "messageId": "2002",
                "area": "a1",
                "channel": "c1",
                "person": "u1",
                "timestamp": "1794813653660101",
                "type": "TEXT",
                "content": "",
                "attachments": [{
                    "attachmentType": "VIDEO",
                    "url": ""
                }]
            }
        ]
    });

    let items = hydrate_message_rows(&api, &cache, "a1", "c1", false, "me-uid", &data).await;
    server.await.unwrap();

    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["type"], 8);
    assert_eq!(
        items[0]["attachments"]["url"],
        "https://imaudiocdn.oopz.cn/a.mp3"
    );
    assert_eq!(items[1]["type"], 3);
    assert_eq!(
        items[1]["attachments"]["url"],
        "https://imvideocdn.oopz.cn/clip.mp4"
    );
}

#[tokio::test]
async fn hydrates_over_100_media_messages_by_batching_message_details() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let detail_sizes = std::sync::Arc::new(std::sync::Mutex::new(Vec::<usize>::new()));
    let sink = detail_sizes.clone();
    let server = tokio::spawn(async move {
        for _ in 0..3 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (path, body) = read_req(&mut sock).await;
            let resp_json = if path.contains("gimMessageDetails") {
                let arr: Value = serde_json::from_str(&body).unwrap();
                let items = arr.as_array().unwrap();
                sink.lock().unwrap().push(items.len());
                if items.len() > 100 {
                    json!({
                        "status": false,
                        "code": "ERR.000.00005",
                        "message": "查询数量超过限制"
                    })
                    .to_string()
                } else {
                    let images: Vec<Value> = items
                        .iter()
                        .map(|it| {
                            let mid = it["messageId"].as_str().unwrap();
                            json!({
                                "messageId": mid,
                                "rawImage": {
                                    "url": format!("https://imimagecdn.oopz.cn/{mid}.webp"),
                                    "attachmentType": "IMAGE"
                                }
                            })
                        })
                        .collect();
                    json!({
                        "status": true,
                        "code": "200",
                        "data": { "images": images }
                    })
                    .to_string()
                }
            } else {
                r#"{"status":true,"code":"200","data":[]}"#.to_owned()
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_json.len(),
                resp_json
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("me-uid".into(), "sig-1".into())),
    )
    .unwrap();
    let cache = OopzCache::default();
    cache.remember_person(crate::oopz::cache::CachedPerson {
        uid: "u1".into(),
        pid: "1".into(),
        common_id: "1".into(),
        name: "甲".into(),
        avatar: String::new(),
        bot: false,
        system: false,
    });
    let messages: Vec<Value> = (0..105)
        .map(|i| {
            json!({
                "messageId": format!("{}", 3000 + i),
                "area": "a1",
                "channel": "c1",
                "person": "u1",
                "timestamp": format!("{}", 1_794_813_653_660_000_i64 + i),
                "type": "IMAGE",
                "content": "",
                "attachments": []
            })
        })
        .collect();
    let data = json!({ "messages": messages });
    let items = hydrate_message_rows(&api, &cache, "a1", "c1", false, "me-uid", &data).await;
    server.await.unwrap();

    assert_eq!(items.len(), 105);
    assert_eq!(items[0]["content"], "https://imimagecdn.oopz.cn/3000.webp");
    assert_eq!(
        items[104]["content"],
        "https://imimagecdn.oopz.cn/3104.webp"
    );
    assert_eq!(*detail_sizes.lock().unwrap(), vec![100, 5]);
}
