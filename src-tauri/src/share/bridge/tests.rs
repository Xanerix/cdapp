use cdapp_rtc_bridge::{NAME_LEN, RawSource};

use super::live::event;
use super::types::{ERR_JOIN, ERR_LOAD, ERR_NOT_STARTED, ERR_SUBSCRIBE, OK, check};
use super::watch::watch_event;
use super::{BridgeError, Event, Source, SourceKind, WatchEvent, parse_id};

#[test]
fn simulcast_respects_source_size_fps_and_bitrate_limits() {
    use super::live::secondary_layer;
    use crate::share::signaling::{LiveEncoding, Simulcast};
    use cdapp_rtc_bridge::agora::ffi::RawVideoLayer;

    let mut encoding = LiveEncoding {
        max_bitrate: 5_950_000,
        max_bitrate_h265: Some(4_760_000),
        simulcast: Simulcast::Auto {
            resolution: 720,
            frame_rate: 60,
            bitrate: 4_250_000,
        },
    };
    let layer = RawVideoLayer {
        width: 1280,
        height: 720,
        frame_rate: 60,
        kbps: 4250,
    };
    assert_eq!(secondary_layer((1920, 1080), 60, encoding), Some(layer));
    assert_eq!(
        secondary_layer((1728, 1080), 60, encoding),
        Some(RawVideoLayer {
            width: 1152,
            ..layer
        })
    );
    encoding.max_bitrate = 2_850_000;
    assert_eq!(
        secondary_layer((960, 540), 30, encoding),
        Some(RawVideoLayer {
            width: 960,
            height: 540,
            frame_rate: 30,
            kbps: 2850,
        })
    );
    encoding.simulcast = Simulcast::Disabled;
    assert_eq!(
        secondary_layer((1280, 720), 30, encoding),
        Some(RawVideoLayer::default())
    );
    encoding.simulcast = Simulcast::SdkDefault;
    assert_eq!(secondary_layer((1280, 720), 30, encoding), None);
}

#[test]
fn maps_return_codes() {
    assert_eq!(check(OK, 0), Ok(()));
    assert_eq!(check(ERR_NOT_STARTED, 0), Err(BridgeError::NotStarted));
    assert_eq!(check(ERR_LOAD, 126), Err(BridgeError::Load(126)));
    assert_eq!(check(ERR_JOIN, -1000), Err(BridgeError::Join(-1000)));
    assert_eq!(check(-99, 0), Err(BridgeError::Unknown(-99)));
    assert_eq!(check(-19, 0), Err(BridgeError::CaptureTimeout));
}

#[test]
fn maps_events() {
    assert_eq!(
        event(11, 1, 5, 58, 56),
        Some(Event::Encoder(super::EncoderStats {
            hevc: Some(true),
            loss_percent: 5,
            encoded_fps: 58,
            sent_fps: 56
        }))
    );
    assert_eq!(
        event(11, -1, 3, 0, 0),
        Some(Event::Encoder(super::EncoderStats {
            hevc: None,
            loss_percent: 3,
            encoded_fps: 0,
            sent_fps: 0
        }))
    );
    assert_eq!(event(1, 0, 0, 0, 0), Some(Event::RoomState(0)));
    assert_eq!(
        event(2, 1920, 1080, 0, 0),
        Some(Event::FirstFrame {
            width: 1920,
            height: 1080
        })
    );
    assert_eq!(event(4, 0, 0, 0, 0), Some(Event::TokenWillExpire));
    assert_eq!(event(8, 0, 0, 0, 0), Some(Event::SourceGone));
    assert_eq!(event(9, 1, 0, 0, 0), Some(Event::Paused(true)));
    assert_eq!(event(9, 0, 0, 0, 0), Some(Event::Paused(false)));
    assert_eq!(event(10, 0, 0, 0, 0), None);
    assert_eq!(event(10, 1, 0, 0, 0), None);
    for kind in 12..=16 {
        assert_eq!(event(kind, 1, 0, 0, 0), None);
    }
    assert_eq!(event(16, 0, 30, 0, 30), None);
    assert_eq!(event(99, 0, 0, 0, 0), None);
}

#[test]
fn capture_logs_keep_the_first_sample_rate_changes_long_gaps_and_recovery() {
    use super::live::capture_level;
    use log::Level::{Debug, Info};
    let base = std::sync::atomic::AtomicI32::new(-1);
    assert_eq!(capture_level(&base, 60, 20), Info);
    assert_eq!(capture_level(&base, 59, 23), Debug);
    assert_eq!(capture_level(&base, 50, 38), Info);
    assert_eq!(capture_level(&base, 50, 100), Info);
    assert_eq!(capture_level(&base, 50, 30), Info);
    assert_eq!(capture_level(&base, 50, 29), Debug);
    assert_eq!(capture_level(&base, 0, 25), Info);
    assert_eq!(capture_level(&base, 0, 27), Debug);
}

#[test]
fn maps_watch_events() {
    assert_eq!(watch_event(1, 0, 0, 0, 0), Some(WatchEvent::RoomState(0)));
    assert_eq!(watch_event(1, 0, 1, 0, 0), Some(WatchEvent::RoomState(0)));
    assert_eq!(
        watch_event(1, -1000, 1, 0, 0),
        Some(WatchEvent::RoomState(-1000))
    );
    assert_eq!(watch_event(2, 1, 0, 0, 0), Some(WatchEvent::Published));
    assert_eq!(watch_event(2, 0, 3, 0, 0), Some(WatchEvent::Unpublished(3)));
    assert_eq!(
        watch_event(3, 0, 0, 0, 0),
        Some(WatchEvent::TokenWillExpire)
    );
    assert_eq!(
        watch_event(4, 2000, 1920, 1080, 1),
        Some(WatchEvent::Stats {
            kbps: 2000,
            width: 1920,
            height: 1080,
            stalls: 1
        })
    );
    assert_eq!(watch_event(6, 0, 0, 0, 0), Some(WatchEvent::Ended));
    assert_eq!(watch_event(7, 1, 0, 0, 0), Some(WatchEvent::Paused(true)));
    assert_eq!(watch_event(7, 0, 0, 0, 0), Some(WatchEvent::Paused(false)));
    assert_eq!(watch_event(8, 0, 0, 0, 0), Some(WatchEvent::PeersReset));
    assert_eq!(watch_event(9, 0, 0, 0, 0), Some(WatchEvent::Reconnecting));
    assert_eq!(watch_event(10, 0, 0, 0, 0), None);
    assert_eq!(check(ERR_SUBSCRIBE, -2), Err(BridgeError::Subscribe(-2)));
}

#[test]
fn source_id_round_trips_as_string() {
    let s = Source {
        kind: SourceKind::Window,
        id: u64::MAX,
        pid: 1,
        primary: false,
        width: 1,
        height: 1,
        name: String::new(),
        application: String::new(),
    };
    let v = serde_json::to_value(&s).unwrap();
    assert_eq!(v["id"], "18446744073709551615");
    assert_eq!(v["kind"], "window");
    assert_eq!(parse_id(v["id"].as_str().unwrap()), Ok(u64::MAX));
    assert_eq!(parse_id("x"), Err(BridgeError::Source));
}

#[test]
fn layout_matches_header() {
    assert_eq!(
        std::mem::size_of::<RawSource>(),
        8 + 8 + 6 * 4 + 2 * NAME_LEN
    );
}
