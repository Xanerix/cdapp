use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

use super::tests::read_http_request;
use super::*;

type RawReq = (String, String, Vec<(String, String)>, Vec<u8>);

async fn spawn_mock_server<const N: usize>(
    replies: [(&'static str, String); N],
) -> (String, Arc<Mutex<Vec<RawReq>>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let sink = captured.clone();
    let handle = tokio::spawn(async move {
        for (status, body) in replies {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_http_request(&mut sock).await;
            sink.lock().unwrap().push(req);
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });
    (format!("http://{addr}"), captured, handle)
}

#[tokio::test]
async fn kook_invite_defaults_and_create_guild_and_channel_links() {
    let replies = [
        (
            "200 OK",
            json!({"code": 0, "message": "ok", "data": {}}).to_string(),
        ),
        (
            "200 OK",
            json!({
                "code": 0,
                "message": "ok",
                "data": {
                    "url": "https://kook.vip/bdX0e8",
                    "url_code": "bdX0e8",
                    "remain_exp_time": 1800,
                    "remain_times": 1
                }
            })
            .to_string(),
        ),
        (
            "200 OK",
            json!({
                "code": 0,
                "message": "ok",
                "data": {
                    "url": "https://kook.vip/6iH7o0",
                    "url_code": "6iH7o0",
                    "remain_exp_time": 604_800,
                    "remain_times": -1
                }
            })
            .to_string(),
        ),
    ];
    let (base, captured, server) = spawn_mock_server(replies).await;
    let api = Api::with_base_url_for_test(base, Some("Bot tok".into())).unwrap();

    let defs = api.invite_defaults().await.unwrap();
    assert_eq!(
        defs,
        KookInviteDefaults {
            duration: 604_800,
            setting_times: -1,
            save_as_default: false,
        }
    );

    let g_inv = api
        .create_invite(&KookInviteCreateReq {
            guild_id: "g1".into(),
            channel_id: None,
            duration: 1800,
            setting_times: 1,
            save_as_default: false,
        })
        .await
        .unwrap();
    assert_eq!(g_inv.url_code, "bdX0e8");
    assert_eq!(g_inv.remain_exp_time, 1800);
    assert_eq!(g_inv.remain_times, 1);

    let c_inv = api
        .create_invite(&KookInviteCreateReq {
            guild_id: "g1".into(),
            channel_id: Some("c1".into()),
            duration: 604_800,
            setting_times: -1,
            save_as_default: true,
        })
        .await
        .unwrap();
    assert_eq!(c_inv.url, "https://kook.vip/6iH7o0");

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    let body_guild: Value = serde_json::from_slice(&reqs[1].3).unwrap();
    assert_eq!(
        body_guild,
        json!({"guild_id": "g1", "duration": 1800, "setting_times": 1, "save_as_default": false})
    );
    let body_chan: Value = serde_json::from_slice(&reqs[2].3).unwrap();
    assert_eq!(
        body_chan,
        json!({"guild_id": "g1", "channel_id": "c1", "duration": 604_800, "setting_times": -1, "save_as_default": true})
    );
}

#[tokio::test]
async fn kook_invitable_guilds_and_direct_send_modes() {
    let replies = [
        (
            "200 OK",
            json!({
                "code": 0,
                "message": "ok",
                "data": {
                    "items": [
                        {"id": "g1", "name": "测试服", "icon": "https://img.kookapp.cn/a.png", "default_channel_id": "c1"}
                    ]
                }
            })
            .to_string(),
        ),
        (
            "200 OK",
            json!({"code": 0, "message": "ok", "data": {"err_list": []}}).to_string(),
        ),
        (
            "200 OK",
            json!({"code": 0, "message": "ok", "data": {"err_list": []}}).to_string(),
        ),
        (
            "200 OK",
            json!({"code": 0, "message": "ok", "data": {"err_list": [{"msg": "对方拒绝接收"}]}})
                .to_string(),
        ),
    ];
    let (base, captured, server) = spawn_mock_server(replies).await;
    let api = Api::with_base_url_for_test(base, Some("Bot tok".into())).unwrap();

    let guilds = api.invitable_guilds().await.unwrap();
    assert_eq!(guilds.len(), 1);
    assert_eq!(guilds[0].id, "g1");
    assert_eq!(guilds[0].name, "测试服");

    api.send_invite(&KookInviteSendReq {
        guild_id: "g1".into(),
        target_id: "u2".into(),
        invite_code: Some("https://kook.vip/6iH7o0".into()),
        context_guild_id: None,
    })
    .await
    .unwrap();

    api.send_invite(&KookInviteSendReq {
        guild_id: "g1".into(),
        target_id: "u2".into(),
        invite_code: None,
        context_guild_id: Some("gctx".into()),
    })
    .await
    .unwrap();

    let send_err = api
        .send_invite(&KookInviteSendReq {
            guild_id: "g1".into(),
            target_id: "u3".into(),
            invite_code: None,
            context_guild_id: None,
        })
        .await
        .unwrap_err();
    assert!(send_err.to_string().contains("对方拒绝接收"));

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    let body_send_code: Value = serde_json::from_slice(&reqs[1].3).unwrap();
    assert_eq!(
        body_send_code,
        json!({"guild_id": "g1", "target_id": "u2", "invite_code": "https://kook.vip/6iH7o0"})
    );
    let body_send_menu: Value = serde_json::from_slice(&reqs[2].3).unwrap();
    assert_eq!(
        body_send_menu,
        json!({"guild_id": "g1", "target_id": "u2", "context_guild_id": "gctx"})
    );
}

#[tokio::test]
async fn kook_invite_manage_list_invitees_and_delete() {
    let replies = [
        (
            "200 OK",
            json!({
                "code": 0,
                "message": "ok",
                "data": {
                    "items": [{
                        "url_code": "6iH7o0",
                        "url": "https://kook.vip/6iH7o0",
                        "guild_id": "g1",
                        "guild_name": "测试服",
                        "channel_id": "c1",
                        "channel_name": "大厅",
                        "type": 1,
                        "status": 0,
                        "expire_time": 1_797_074_642_000_i64,
                        "remaining_times": 4,
                        "using_times": 5,
                        "duration": 604_800,
                        "invitees_count": 1,
                        "created_at": 1_796_469_842_000_i64,
                        "user": {"id": "u1", "username": "Alice", "nickname": "阿丽", "identify_num": "1234", "avatar": "https://a", "bot": false}
                    }],
                    "meta": {"page": 1, "page_total": 1, "page_size": 50, "total": 1},
                    "invitees_start_time": 1_706_691_600_000_i64
                }
            })
            .to_string(),
        ),
        (
            "200 OK",
            json!({
                "code": 0,
                "message": "ok",
                "data": {
                    "items": [{"show_name": "Bob#0001", "status": 0, "joined_time": 1_796_470_000_000_i64, "active_time": 0}],
                    "meta": {"page": 1, "page_total": 1, "page_size": 20, "total": 1},
                    "count": 1,
                    "keep_count": 1,
                    "loss_count": 0
                }
            })
            .to_string(),
        ),
        (
            "200 OK",
            json!({"code": 0, "message": "ok", "data": {}}).to_string(),
        ),
        (
            "200 OK",
            json!({"code": 0, "message": "ok", "data": {}}).to_string(),
        ),
    ];
    let (base, captured, server) = spawn_mock_server(replies).await;
    let api = Api::with_base_url_for_test(base, Some("Bot tok".into())).unwrap();

    let page = api.invite_list("g1", 1).await.unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].url_code, "6iH7o0");
    assert_eq!(page.items[0].user.nickname, "阿丽");

    let invitees = api
        .invite_invitees("6iH7o0", "g1", 1, Some(0))
        .await
        .unwrap();
    assert_eq!(invitees.count, 1);
    assert_eq!(invitees.keep_count, 1);
    assert_eq!(invitees.items[0].show_name, "Bob#0001");

    api.delete_invite("bdX0e8", "g1", None).await.unwrap();
    api.delete_invite("6iH7o0", "g1", Some("c1")).await.unwrap();

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    let del_guild: Value = serde_json::from_slice(&reqs[2].3).unwrap();
    assert_eq!(del_guild, json!({"url_code": "bdX0e8", "guild_id": "g1"}));
    let del_chan: Value = serde_json::from_slice(&reqs[3].3).unwrap();
    assert_eq!(
        del_chan,
        json!({"url_code": "6iH7o0", "guild_id": "g1", "channel_id": "c1"})
    );
}

#[tokio::test]
async fn kook_v2_bare_preview_400_expired_and_accept() {
    let replies = [
        (
            "200 OK",
            json!({
                "inviter": {"id": "u1", "username": "Alice", "nickname": "阿丽", "avatar": "https://av"},
                "type": "guild",
                "target_type": "text",
                "guild": {"id": "g1", "name": "测试服", "default_channel_id": "c1", "members_count": "12", "online_count": "5", "icon": "https://ic"},
                "joined": false,
                "channel_type": 1,
                "channel": {"id": "c1", "name": "大厅", "type": 1}
            })
            .to_string(),
        ),
        (
            "400 Bad Request",
            json!({"code": 40000, "message": "邀请码已过期或不存在", "error": ""}).to_string(),
        ),
        (
            "200 OK",
            json!({
                "code": 0,
                "message": "ok",
                "data": {"result": "joined", "joined": true, "guild": {"id": "g1", "name": "测试服"}}
            })
            .to_string(),
        ),
    ];
    let (base, captured, server) = spawn_mock_server(replies).await;
    let api = Api::with_base_url_for_test(base, Some("Bot tok".into())).unwrap();

    let preview = api.preview_invite("6iH7o0").await.unwrap();
    assert!(preview.valid);
    assert!(!preview.expired);
    assert_eq!(preview.guild_id, "g1");
    assert_eq!(preview.channel_id, "c1");
    assert_eq!(preview.member_count, Some(12));
    assert_eq!(preview.online_count, Some(5));
    assert_eq!(preview.inviter_name, "阿丽");

    let expired = api.preview_invite("revoked1").await.unwrap();
    assert!(!expired.valid);
    assert!(expired.expired);
    assert_eq!(expired.message, "邀请码已过期或不存在");

    assert!(api.preview_invite("../bad").await.is_err());

    let accepted = api.accept_invite("6iH7o0").await.unwrap();
    assert!(accepted.joined);
    assert_eq!(accepted.guild_id, "g1");

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs[0].1, "/api/v2/invites/6iH7o0");
    let accept_body: Value = serde_json::from_slice(&reqs[2].3).unwrap();
    assert_eq!(
        accept_body,
        json!({"invite_code": "6iH7o0", "source": "client_invite"})
    );
}
