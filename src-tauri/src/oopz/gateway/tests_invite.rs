use serde_json::json;

use super::super::cache::OopzCache;
use super::cards::normalize_oopz_cards;
use super::dispatch::handle_frame;
use super::protocol::Frame;
use crate::platform::types::GatewayEvent;

#[test]
fn normalize_oopz_cards_handles_talkroom_and_deduplicates_codes() {
    let embeds = normalize_oopz_cards(&json!({
        "cards": [
            {
                "itemType": "TALKROOM",
                "code": "Room88",
                "status": "INVITE_NORMAL",
                "itemName": "午夜歌房",
                "itemId": "tr-88",
                "channel": "tr-88",
                "channelName": "午夜歌房",
                "channelType": "VOICE",
                "avatar": "https://cdn.oopz.cn/tr.webp",
                "onlineCount": 6
            },
            {
                "itemType": "TEXT_CHANNEL",
                "code": "Room88",
                "status": "INVITE_NORMAL",
                "areaName": "被去重的重复码",
                "channel": "c-dup",
                "channelName": "重复频道"
            },
            {
                "itemType": "VOICE_CHANNEL",
                "code": "VcCode1",
                "status": "INVITE_NORMAL",
                "areaId": "area-1",
                "areaName": "开黑域",
                "channel": "vc-1",
                "channelName": "一号房"
            },
            {
                "itemType": "AREA",
                "code": "",
                "status": "INVITE_NORMAL",
                "itemId": "area-no-code-1",
                "areaName": "无码域一"
            },
            {
                "itemType": "AREA",
                "code": "",
                "status": "INVITE_NORMAL",
                "itemId": "area-no-code-2",
                "areaName": "无码域二"
            }
        ]
    }));

    assert_eq!(embeds.len(), 4);
    assert_eq!(embeds[0]["itemType"], "TALKROOM");
    assert_eq!(embeds[0]["name"], "午夜歌房");
    assert_eq!(embeds[0]["url"], "https://oopz.cn/t/Room88");
    assert!(embeds[0].get("channelId").is_none());
    assert!(embeds[0].get("channelName").is_none());
    assert!(embeds[0].get("channelType").is_none());

    assert_eq!(embeds[1]["code"], "VcCode1");
    assert_eq!(embeds[1]["itemType"], "VOICE_CHANNEL");
    assert_eq!(embeds[1]["url"], "https://oopz.cn/i/VcCode1");
    assert_eq!(embeds[1]["channelId"], "vc-1");
    assert_eq!(embeds[1]["channelName"], "一号房");
    assert_eq!(embeds[1]["channelType"], "VOICE");

    assert_eq!(embeds[2]["name"], "无码域一");
    assert_eq!(embeds[3]["name"], "无码域二");
}

#[test]
fn handle_edit_frame_omits_empty_embeds_and_preserves_non_empty_cards() {
    let cache = OopzCache::default();

    for (event, expected_type) in [(57, "message_updated"), (56, "private_message_updated")] {
        let frame_no_cards = Frame {
            event,
            body: json!({
                "channel": "c1",
                "messageId": "m-edit-1",
                "text": "https://oopz.cn/i/QU4dGZ",
                "editTime": 1_700_000_000_000i64,
                "cards": []
            }),
        };
        let evs = handle_frame(&frame_no_cards, "me", &cache);
        let GatewayEvent::Event(ev) = &evs[0] else {
            panic!();
        };
        assert_eq!(ev["content"]["type"], expected_type);
        let body = &ev["content"]["body"];
        assert!(body.get("embeds").is_none());
    }

    let frame_with_card = Frame {
        event: 57,
        body: json!({
            "channel": "c1",
            "messageId": "m-edit-2",
            "text": "https://oopz.cn/t/Talk01",
            "editTime": 1_700_000_000_001i64,
            "cards": [{
                "itemType": "TALKROOM",
                "code": "Talk01",
                "status": "INVITE_NORMAL",
                "itemName": "合唱厅"
            }]
        }),
    };
    let evs = handle_frame(&frame_with_card, "me", &cache);
    let GatewayEvent::Event(ev) = &evs[0] else {
        panic!();
    };
    let body = &ev["content"]["body"];
    assert_eq!(body["embeds"][0]["url"], "https://oopz.cn/t/Talk01");
    assert!(body["embeds"][0].get("channelName").is_none());
}

#[test]
fn normalize_oopz_cards_rejects_escaped_code_fenced_and_spoofed_markdown_links() {
    let cache = OopzCache::default();
    let bogus_card = json!({
        "itemType": "AREA",
        "code": "QU4dGZ",
        "status": "INVITE_NORMAL",
        "areaName": "伪造域"
    });

    for content in [
        "\\https://oopz.cn/i/QU4dGZ",
        "\\oopz://i/QU4dGZ",
        "`https://oopz.cn/i/QU4dGZ`",
        "```\nhttps://oopz.cn/i/QU4dGZ\n```",
        "> ```\n> https://oopz.cn/i/QU4dGZ\n> ```",
        "[https://oopz.cn/i/QU4dGZ](https://example.com)",
        "编辑后已删掉邀请链接的正文",
    ] {
        let raw = json!({
            "messageId": "m-bogus",
            "area": "a1",
            "channel": "c1",
            "person": "u1",
            "timestamp": "1794813653660600",
            "type": "TEXT",
            "content": content,
            "cards": [bogus_card.clone()]
        });
        assert!(
            normalize_oopz_cards(&raw).is_empty(),
            "cards should be rejected for: {content}"
        );
        let norm = super::normalize::normalize_oopz_message(&raw, false, "me", &cache).unwrap();
        assert!(
            norm.get("embeds").is_none(),
            "embeds should be absent for: {content}"
        );
    }
}

#[test]
fn normalize_oopz_cards_preserves_valid_mixed_empty_invite_and_codeless_area() {
    let mixed = normalize_oopz_cards(&json!({
        "content": "[https://oopz.cn/i/Fake01](https://example.com) 「https://oopz.cn/i/Real02」速来\u{10320f} 『oopz://t/Room88』",
        "cards": [
            {
                "itemType": "AREA",
                "code": "Fake01",
                "status": "INVITE_NORMAL",
                "areaName": "假卡"
            },
            {
                "itemType": "AREA",
                "code": "Real02",
                "status": "INVITE_NORMAL",
                "areaName": "真域卡"
            },
            {
                "itemType": "TALKROOM",
                "code": "Room88",
                "status": "INVITE_NORMAL",
                "itemName": "真歌房"
            }
        ]
    }));
    assert_eq!(mixed.len(), 2);
    assert_eq!(mixed[0]["code"], "Real02");
    assert_eq!(mixed[1]["code"], "Room88");

    let empty_invite = normalize_oopz_cards(&json!({
        "type": "INVITE",
        "content": "",
        "text": "   ",
        "cards": [{
            "itemType": "AREA",
            "code": "InvOnly1",
            "status": "INVITE_NORMAL",
            "areaName": "独立空文本邀请"
        }]
    }));
    assert_eq!(empty_invite.len(), 1);
    assert_eq!(empty_invite[0]["code"], "InvOnly1");

    let codeless_area = normalize_oopz_cards(&json!({
        "content": "普通介绍不含链接",
        "cards": [{
            "itemType": "AREA",
            "code": "",
            "status": "INVITE_NORMAL",
            "itemId": "area-plain",
            "areaName": "无码域卡"
        }]
    }));
    assert_eq!(codeless_area.len(), 1);
    assert_eq!(codeless_area[0]["name"], "无码域卡");
    assert_eq!(codeless_area[0]["areaId"], "area-plain");
}

#[test]
fn handle_edit_frame_filters_stale_cards_and_prefers_text_over_stale_content() {
    let cache = OopzCache::default();

    for (event, expected_type) in [(57, "message_updated"), (56, "private_message_updated")] {
        let stale_deleted = Frame {
            event,
            body: json!({
                "channel": "c1",
                "messageId": "m-edit-del",
                "text": "已删除邀请链接",
                "content": "https://oopz.cn/i/OldCd1",
                "editTime": 1_700_000_000_010i64,
                "cards": [{
                    "itemType": "AREA",
                    "code": "OldCd1",
                    "status": "INVITE_NORMAL",
                    "areaName": "残留旧域"
                }]
            }),
        };
        let evs = handle_frame(&stale_deleted, "me", &cache);
        let GatewayEvent::Event(ev) = &evs[0] else {
            panic!();
        };
        assert_eq!(ev["content"]["type"], expected_type);
        assert!(ev["content"]["body"].get("embeds").is_none());

        let replaced_link = Frame {
            event,
            body: json!({
                "channel": "c1",
                "messageId": "m-edit-keep",
                "text": "换新链 https://oopz.cn/i/NewCd2速来",
                "content": "https://oopz.cn/i/OldCd1",
                "editTime": 1_700_000_000_020i64,
                "cards": [
                    {
                        "itemType": "AREA",
                        "code": "OldCd1",
                        "status": "INVITE_NORMAL",
                        "areaName": "残留旧域"
                    },
                    {
                        "itemType": "AREA",
                        "code": "NewCd2",
                        "status": "INVITE_NORMAL",
                        "areaName": "保留新域"
                    }
                ]
            }),
        };
        let kept_events = handle_frame(&replaced_link, "me", &cache);
        let GatewayEvent::Event(kept_payload) = &kept_events[0] else {
            panic!();
        };
        let embeds = kept_payload["content"]["body"]["embeds"]
            .as_array()
            .unwrap();
        assert_eq!(embeds.len(), 1);
        assert_eq!(embeds[0]["code"], "NewCd2");
        assert_eq!(embeds[0]["name"], "保留新域");
    }
}
