use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::super::cache::OopzCache;
use super::{OopzApi, OopzFriendItem, OopzInviteGenerated};

type CapturedReq = (String, String, Option<Value>);

async fn read_req(sock: &mut tokio::net::TcpStream) -> CapturedReq {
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
    let req_line = head.lines().next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let path = parts.next().unwrap_or("").to_owned();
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
    let body = if content_len > 0 {
        Some(serde_json::from_slice(&buf[header_end..header_end + content_len]).unwrap())
    } else {
        None
    };
    (method, path, body)
}

async fn spawn_oopz_mock<const N: usize>(
    replies: [String; N],
) -> (
    OopzApi,
    Arc<Mutex<Vec<CapturedReq>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let sink = captured.clone();
    let server = tokio::spawn(async move {
        for body in replies {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_req(&mut sock).await;
            sink.lock().unwrap().push(req);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });
    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-1".into(),
        Some(("me-uid".into(), "sig".into())),
    )
    .unwrap();
    (api, captured, server)
}

#[tokio::test]
async fn oopz_generate_invite_and_friendship_enrichment() {
    let replies = [
        json!({"status": true, "code": "", "data": {"url": "https://oopz.cn/i/ONv4uW"}})
            .to_string(),
        json!({"status": true, "code": "", "data": {"url": "https://oopz.cn/i/QU4dGZ"}})
            .to_string(),
        json!({
            "status": true,
            "code": "200",
            "data": [
                {"uid": "u1", "name": "旧名", "markName": "老铁", "online": true, "isRobot": false, "personType": "NORMAL", "status": "NORMAL"},
                {"uid": "u_bot", "name": "助手", "isRobot": true, "personType": "ROBOT", "status": "NORMAL"},
                {"uid": "u_del", "name": "注销者", "isRobot": false, "personType": "NORMAL", "status": "DELETED"}
            ]
        })
        .to_string(),
        json!({
            "status": true,
            "code": "200",
            "data": [
                {"uid": "u1", "name": "真名", "avatar": "https://cdn.oopz.cn/u1.webp", "pid": "10086", "userCommonId": "c10086", "isRobot": false, "personType": "NORMAL", "status": "NORMAL"},
                {"uid": "u_bot", "name": "助手", "isRobot": true, "personType": "ROBOT", "status": "NORMAL"},
                {"uid": "u_del", "name": "注销者", "isRobot": false, "personType": "NORMAL", "status": "DELETED"}
            ]
        })
        .to_string(),
    ];
    let (api, captured, server) = spawn_oopz_mock(replies).await;
    let cache = OopzCache::default();

    let area_inv = api.generate_invite("area1", None).await.unwrap();
    assert_eq!(
        area_inv,
        OopzInviteGenerated {
            url: "https://oopz.cn/i/ONv4uW".into(),
            code: "ONv4uW".into(),
        }
    );
    let ch_inv = api.generate_invite("area1", Some("ch1")).await.unwrap();
    assert_eq!(ch_inv.code, "QU4dGZ");

    let friends = api.friendship_list(&cache).await.unwrap();
    assert_eq!(
        friends,
        vec![OopzFriendItem {
            id: "u1".into(),
            username: "真名".into(),
            nickname: "老铁".into(),
            identify_num: "10086".into(),
            avatar: "https://cdn.oopz.cn/u1.webp".into(),
            online: true,
        }]
    );
    assert_eq!(cache.person("u1").unwrap().name, "真名");

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    assert_eq!(
        reqs[0].1,
        "/uni/invite/v1/generate?area=area1&channel=&talkRoomId="
    );
    assert_eq!(
        reqs[0].2.as_ref().unwrap(),
        &json!({"area": "area1", "channel": "", "talkRoomId": ""})
    );
    assert_eq!(
        reqs[1].1,
        "/uni/invite/v1/generate?area=area1&channel=ch1&talkRoomId="
    );
    assert_eq!(reqs[2].1, "/client/v1/list/v1/friendship");
    assert_eq!(reqs[3].1, "/client/v1/person/v1/personInfos");
}

#[tokio::test]
async fn oopz_invite_details_valid_and_missing_codes() {
    let replies = [
        json!({
            "status": true,
            "code": "",
            "data": {
                "details": {
                    "QU4dGZ": {
                        "itemType": "TEXT_CHANNEL",
                        "code": "QU4dGZ",
                        "status": "INVITE_NORMAL",
                        "areaId": "area1",
                        "areaName": "来瓦杯",
                        "avatar": "https://areacdn.oopz.cn/a.webp",
                        "channel": "ch1",
                        "channelName": "综合文字",
                        "channelType": "TEXT",
                        "onlineCount": 6,
                        "subScribeNum": 20
                    }
                }
            }
        })
        .to_string(),
        json!({
            "status": true,
            "code": "",
            "data": { "details": {} }
        })
        .to_string(),
    ];
    let (api, captured, server) = spawn_oopz_mock(replies).await;

    let detail = api.invite_detail("QU4dGZ").await.unwrap();
    assert!(detail.valid);
    assert!(!detail.expired);
    assert_eq!(detail.area_id, "area1");
    assert_eq!(detail.channel_id, "ch1");
    assert_eq!(detail.channel_name, "综合文字");
    assert_eq!(detail.online_count, Some(6));
    assert_eq!(detail.member_count, Some(20));

    let missing = api.invite_detail("INVALID0").await.unwrap();
    assert!(!missing.valid);
    assert!(missing.expired);

    assert!(api.invite_detail("bad/code").await.is_err());

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs[0].1, "/uni/invite/v1/details");
    assert_eq!(reqs[0].2.as_ref().unwrap(), &json!({"codes": ["QU4dGZ"]}));
}

#[tokio::test]
async fn oopz_invite_details_supports_article_channel_and_talkroom() {
    let replies = [
        json!({
            "status": true,
            "code": "",
            "data": {
                "details": {
                    "ART001": {
                        "itemType": "ARTICLE_CHANNEL",
                        "code": "ART001",
                        "status": "INVITE_NORMAL",
                        "areaId": "area-art",
                        "areaName": "攻略站",
                        "channel": "ch-art",
                        "channelName": "公告帖"
                    }
                }
            }
        })
        .to_string(),
        json!({
            "status": true,
            "code": "",
            "data": {
                "details": {
                    "TRM001": {
                        "itemType": "TALKROOM",
                        "code": "TRM001",
                        "status": "INVITE_NORMAL",
                        "itemName": "周末语音厅",
                        "avatar": "https://cdn.oopz.cn/tr.webp"
                    }
                }
            }
        })
        .to_string(),
        json!({
            "status": true,
            "code": "",
            "data": {
                "details": {
                    "TRMEXP": {
                        "itemType": "TALKROOM",
                        "code": "TRMEXP",
                        "status": "INVITE_EXPIRE",
                        "itemName": "已关语音厅"
                    }
                }
            }
        })
        .to_string(),
    ];
    let (api, _, server) = spawn_oopz_mock(replies).await;

    let art = api.invite_detail("ART001").await.unwrap();
    assert!(art.valid && !art.expired);
    assert_eq!(art.channel_type, "ARTICLE");
    assert_eq!(art.channel_name, "公告帖");

    let tr = api.invite_detail("TRM001").await.unwrap();
    assert!(tr.valid && !tr.expired);
    assert_eq!(tr.item_type, "TALKROOM");
    assert_eq!(tr.area_name, "周末语音厅");
    assert_eq!(tr.area_id, "");

    let tr_exp = api.invite_detail("TRMEXP").await.unwrap();
    assert!(!tr_exp.valid && tr_exp.expired);

    server.await.unwrap();
}

#[test]
fn extract_oopz_code_list_deduplicates_by_code_preserving_first_kind() {
    let list = super::invite_link::extract_oopz_code_list(
        "先发 https://oopz.cn/s/QU4dGZ 再发 [重名](https://oopz.cn/i/QU4dGZ) 与 (link)oopz://t/QU4dGZ(link)，另有 https://oopz.vip/t/Room09",
    );
    assert_eq!(
        list,
        vec![
            json!({ "code": "QU4dGZ", "type": "s" }),
            json!({ "code": "Room09", "type": "t" }),
        ]
    );
}

#[test]
fn extract_oopz_code_list_stops_at_brackets_backslash_and_balances_parens() {
    use super::invite_link::extract_oopz_code_list;

    for sample in [
        "[点我进域](https://oopz.cn/i/QU4dGZ)",
        "https://oopz.cn/i/QU4dGZ[备注]",
        "https://oopz.cn/i/QU4dGZ\\备注",
        "https://example.com/[https://oopz.cn/i/QU4dGZ]",
        "(https://oopz.cn/i/QU4dGZ?x=(1))",
        "https://oopz.cn/i/QU4dGZ(未闭合备注",
        "(font)https://oopz.cn/i/QU4dGZ(font)[primary]",
        "(spl)https://oopz.cn/i/QU4dGZ(spl)",
    ] {
        assert_eq!(
            extract_oopz_code_list(sample),
            vec![json!({ "code": "QU4dGZ", "type": "i" })],
            "sample failed: {sample}"
        );
    }
    assert_eq!(
        extract_oopz_code_list("(oopz://t/Room1?from=(chat))"),
        vec![json!({ "code": "Room1", "type": "t" })]
    );
}

#[test]
fn extract_oopz_code_list_skips_fences_quotes_inline_code_and_extracts_link_tag() {
    use super::invite_link::extract_oopz_code_list;

    let msg = [
        "顶层前 https://oopz.cn/i/KeepTop1",
        "```https://oopz.cn/i/SkipTopSingle```",
        "```rust",
        "https://oopz.cn/i/SkipTopMulti",
        "```",
        "> 引文可见 oopz://s/KeepQuote1",
        "> ```js",
        "> https://oopz.cn/i/SkipQuoteMulti",
        "> ```",
        "> > > > > > ```https://oopz.cn/i/SkipDepth6Single```",
        "> > > > > > ```",
        "> > > > > > oopz://t/SkipDepth6Multi",
        "> > > > > > ```",
        "> > > > > > > ```",
        "> > > > > > > https://oopz.cn/i/KeepDepth7Multi",
        "> > > > > > > ```",
        "行内代码 `https://oopz.cn/i/SkipInline` 与跨行反引号 `首行",
        "https://oopz.cn/i/KeepMultilineTick`",
        "标签 (link)https://oopz.cn/t/KeepLinkTag(link) 与无效 (link)bad https://oopz.cn/i/SkipBadLinkTag(link)",
    ]
    .join("\r\n");

    assert_eq!(
        extract_oopz_code_list(&msg),
        vec![
            json!({ "code": "KeepTop1", "type": "i" }),
            json!({ "code": "KeepQuote1", "type": "s" }),
            json!({ "code": "KeepDepth7Multi", "type": "i" }),
            json!({ "code": "KeepMultilineTick", "type": "i" }),
            json!({ "code": "KeepLinkTag", "type": "t" }),
        ]
    );
}

#[test]
fn extract_oopz_code_list_handles_leading_slash_parity_and_markdown_links() {
    use super::invite_link::extract_oopz_code_list;

    let empty: Vec<Value> = Vec::new();
    assert_eq!(extract_oopz_code_list("\\https://oopz.cn/i/QU4dGZ"), empty);
    assert_eq!(extract_oopz_code_list("\\oopz://i/QU4dGZ"), empty);
    assert_eq!(
        extract_oopz_code_list("\\\\\\https://oopz.cn/i/QU4dGZ"),
        empty
    );
    assert_eq!(extract_oopz_code_list("\\\\\\oopz://s/QU4dGZ"), empty);

    assert_eq!(
        extract_oopz_code_list("\\\\https://oopz.cn/i/QU4dGZ"),
        vec![json!({ "code": "QU4dGZ", "type": "i" })]
    );
    assert_eq!(
        extract_oopz_code_list("\\\\\\\\oopz://t/Room88"),
        vec![json!({ "code": "Room88", "type": "t" })]
    );
    assert_eq!(
        extract_oopz_code_list(
            "\\`https://oopz.cn/i/EscTick` \\[oopz://s/EscBrk](https://example.com)"
        ),
        vec![
            json!({ "code": "EscTick", "type": "i" }),
            json!({ "code": "EscBrk", "type": "s" }),
        ]
    );

    assert_eq!(
        extract_oopz_code_list("[oopz://i/Fake12](https://example.com)"),
        empty
    );
    assert_eq!(
        extract_oopz_code_list("[https://oopz.cn/s/FakeLabel](https://oopz.cn/i/RealUrl)"),
        vec![json!({ "code": "RealUrl", "type": "i" })]
    );
    assert_eq!(
        extract_oopz_code_list("[转义\\[a\\]](https://oopz.cn/i/Ab\\_9\\-x?from=\\(md\\))"),
        vec![json!({ "code": "Ab_9-x", "type": "i" })]
    );
    assert_eq!(
        extract_oopz_code_list(
            "[前置] [进域](oopz://s/AfterBrk) [[内层](https://oopz.cn/t/Inner01)]"
        ),
        vec![
            json!({ "code": "AfterBrk", "type": "s" }),
            json!({ "code": "Inner01", "type": "t" }),
        ]
    );
}

#[test]
fn extract_oopz_code_list_stops_at_non_ascii_postscript_emoji_pua_quotes_and_cjk_parens() {
    use super::invite_link::{extract_oopz_code_list, extract_oopz_invite_codes};

    for (sample, code, kind) in [
        ("https://oopz.cn/i/QU4dGZ速来", "QU4dGZ", "i"),
        ("oopz://t/Room88速来", "Room88", "t"),
        ("https://oopz.cn/i/QU4dGZ😂", "QU4dGZ", "i"),
        ("https://oopz.cn/i/QU4dGZ\u{10320f}", "QU4dGZ", "i"),
        ("“https://oopz.cn/i/QU4dGZ”", "QU4dGZ", "i"),
        ("‘https://oopz.cn/s/Ab_9’", "Ab_9", "s"),
        ("「https://oopz.cn/i/QU4dGZ」", "QU4dGZ", "i"),
        ("『https://oopz.cn/t/Room88』", "Room88", "t"),
        ("《https://oopz.cn/i/QU4dGZ》", "QU4dGZ", "i"),
        ("〈https://oopz.cn/s/Ab_9〉", "Ab_9", "s"),
        ("https://oopz.cn/i/QU4dGZ—备注", "QU4dGZ", "i"),
        ("https://oopz.cn/i/QU4dGZ…", "QU4dGZ", "i"),
        ("https://oopz.cn/i/QU4dGZ(速来)", "QU4dGZ", "i"),
        ("oopz://t/Room88(速来)", "Room88", "t"),
        ("https://oopz.cn/i/QU4dGZ\x7f后缀", "QU4dGZ", "i"),
        ("(https://oopz.cn/i/QU4dGZ?from=(chat))", "QU4dGZ", "i"),
    ] {
        assert_eq!(
            extract_oopz_code_list(sample),
            vec![json!({ "code": code, "type": kind })],
            "sample failed: {sample}"
        );
        assert!(
            extract_oopz_invite_codes(sample).contains(code),
            "code missing for sample: {sample}"
        );
    }

    let empty: Vec<Value> = Vec::new();
    assert_eq!(
        extract_oopz_code_list("[中文百科](https://zh.wikipedia.org/wiki/中文)"),
        empty
    );
}
