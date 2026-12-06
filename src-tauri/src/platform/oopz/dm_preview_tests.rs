use serde_json::json;

use super::dm::format_dm_preview;
use crate::oopz::cache::{CachedPerson, OopzCache};

#[test]
fn dm_preview_renders_image_label_for_text_type_image_messages() {
    let cache = OopzCache::default();
    cache.remember_person(CachedPerson {
        uid: "u1".into(),
        pid: "1".into(),
        common_id: "1".into(),
        name: "小千".into(),
        ..CachedPerson::default()
    });
    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "![IMAGEw16h16](file-key-1)"
            }),
            &cache
        ),
        "[图片]"
    );
    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "caption",
                "attachments": [{ "attachmentType": "IMAGE", "url": "https://cdn.oopz.cn/a.png" }]
            }),
            &cache
        ),
        "[图片] caption"
    );
    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "![IMAGEw16h16](k1)\n看这里 ![STICKER]('024') (met)u1(met) (met)all(met) (met)here(met)"
            }),
            &cache
        ),
        "[图片] 看这里 [贴纸] @小千 @全体成员 @在线成员"
    );
    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "",
                "attachments": [{ "attachmentType": "STICKER", "url": "https://stickercdn.oopz.cn/s.webp" }]
            }),
            &cache
        ),
        "[贴纸]"
    );
    assert_eq!(
        format_dm_preview(
            &json!({ "type": "text", "text": "![STICKER]('024')" }),
            &cache
        ),
        "[贴纸]"
    );
    assert_eq!(
        format_dm_preview(&json!({ "type": "IMAGE", "content": "" }), &cache),
        "[图片]"
    );
    assert_eq!(
        format_dm_preview(&json!({ "type": "TEXT", "content": "plain hello" }), &cache),
        "plain hello"
    );
    assert_eq!(
        format_dm_preview(&json!({ "type": "video", "content": "" }), &cache),
        "[视频]"
    );
    assert_eq!(
        format_dm_preview(&json!({ "type": "audio", "content": "" }), &cache),
        "[语音]"
    );
    assert_eq!(
        format_dm_preview(&json!({ "type": "file", "content": "" }), &cache),
        "[文件]"
    );
    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "哈\u{103200}\u{103201}\u{103202}\u{103203}\u{103204}\u{103205}\u{103206}\u{103207}\u{103208}\u{103209}\u{10320a}\u{10320b}\u{10320c}\u{10320d}\u{10320e}\u{10320f}\u{e001}\u{f0000}\u{10fffd}"
            }),
            &cache
        ),
        "哈[无语][皱眉看手机][黑人问号][爱心脸][捂嘴哭][捂脸哭][苦笑][笑喷][捂嘴笑][表情][叹气][无语流汗][疑问][暗中观察][捂脸][狗头][表情][表情][表情]"
    );
    assert_eq!(
        format_dm_preview(&json!({ "type": "TEXT", "content": "\u{10320f}" }), &cache),
        "[狗头]"
    );
}

#[test]
fn format_dm_preview_masks_oopz_invite_cards_and_bare_links() {
    let cache = OopzCache::default();

    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "https://oopz.cn/i/QU4dGZ",
                "cards": [{
                    "itemType": "AREA",
                    "code": "QU4dGZ",
                    "status": "INVITE_NORMAL",
                    "areaName": "来瓦杯",
                    "itemId": "area-1"
                }]
            }),
            &cache
        ),
        "[域邀请] 来瓦杯"
    );

    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "https://oopz.cn/i/QU4dGZ"
            }),
            &cache
        ),
        "[域邀请]"
    );

    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "  https://www.oopz.vip/s/Ab_9/  "
            }),
            &cache
        ),
        "[域邀请]"
    );

    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "oopz://i/ONv4uW"
            }),
            &cache
        ),
        "[域邀请]"
    );

    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "TEXT",
                "content": "https://example.com/i/ONv4uW"
            }),
            &cache
        ),
        "https://example.com/i/ONv4uW"
    );
}

#[test]
fn format_dm_preview_ignores_bogus_cards_on_escaped_code_spoofed_or_edited_messages() {
    let cache = OopzCache::default();
    let bogus_card = json!({
        "itemType": "AREA",
        "code": "QU4dGZ",
        "status": "INVITE_NORMAL",
        "areaName": "来瓦杯",
        "itemId": "area-1"
    });

    for (content, expected) in [
        ("\\https://oopz.cn/i/QU4dGZ", "\\https://oopz.cn/i/QU4dGZ"),
        ("`https://oopz.cn/i/QU4dGZ`", "`https://oopz.cn/i/QU4dGZ`"),
        (
            "> ```\n> https://oopz.cn/i/QU4dGZ\n> ```",
            "> ``` > https://oopz.cn/i/QU4dGZ > ```",
        ),
        (
            "[https://oopz.cn/i/QU4dGZ](https://example.com)",
            "[https://oopz.cn/i/QU4dGZ](https://example.com)",
        ),
        ("编辑后删掉链接", "编辑后删掉链接"),
    ] {
        assert_eq!(
            format_dm_preview(
                &json!({
                    "type": "TEXT",
                    "content": content,
                    "cards": [bogus_card.clone()]
                }),
                &cache
            ),
            expected,
            "bogus card leaked into dm preview for: {content}"
        );
    }

    for valid_content in [
        "https://oopz.cn/i/QU4dGZ速来",
        "「https://oopz.cn/i/QU4dGZ」\u{10320f}",
        "[点此加入](https://oopz.cn/i/QU4dGZ)",
    ] {
        assert_eq!(
            format_dm_preview(
                &json!({
                    "type": "TEXT",
                    "content": valid_content,
                    "cards": [bogus_card.clone()]
                }),
                &cache
            ),
            "[域邀请] 来瓦杯",
            "valid card should mask dm preview for: {valid_content}"
        );
    }

    assert_eq!(
        format_dm_preview(
            &json!({
                "type": "INVITE",
                "content": "",
                "cards": [bogus_card]
            }),
            &cache
        ),
        "[域邀请] 来瓦杯"
    );
}
