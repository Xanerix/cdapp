use std::sync::{Arc, mpsc as sync};
use std::time::Duration;

use tokio::sync::mpsc;

use super::super::bridge::{Frame, WatchEvent};
use super::frames::{Frames, Gate, forwarder};
use super::pacing::{KEY_CHECK_AFTER, KeyCheck};

#[test]
fn agora_publish_does_not_lose_an_accepted_key() {
    for before in 0..=2 {
        let gate = Gate::new();
        let (tx, mut events) = mpsc::unbounded_channel();
        for _ in 0..before {
            gate.agora_event(WatchEvent::Published, &tx);
        }
        assert!(!gate.pass(false).0);
        let mut retry = KeyCheck::default();
        retry.schedule(&gate, tokio::time::Instant::now());
        assert!(retry.deadline().is_some());
        assert!(gate.pass(true).0);
        for _ in before..2 {
            gate.agora_event(WatchEvent::Published, &tx);
        }
        gate.agora_event(WatchEvent::RoomState(0), &tx);
        while events.try_recv().is_ok() {
            assert!(gate.pass(false).0);
            assert!(!retry.take(&gate, false, true));
        }
        gate.need_key();
        gate.agora_event(WatchEvent::Published, &tx);
        assert!(!gate.pass(false).0);
        assert!(gate.pass(true).0);
    }
}

#[test]
fn agora_stops_frames_before_the_consumer_drains_events() {
    for end in [
        WatchEvent::Unpublished(5),
        WatchEvent::PeersReset,
        WatchEvent::Reconnecting,
    ] {
        let gate = Gate::new();
        let (tx, mut events) = mpsc::unbounded_channel();
        assert!(gate.pass(true).0);
        gate.agora_event(WatchEvent::Published, &tx);
        gate.agora_event(end.clone(), &tx);
        gate.need_key();
        assert!(!gate.pass(false).0);
        assert!(!gate.pass(true).0);
        assert!(gate.pending().is_none());
        if matches!(end, WatchEvent::Unpublished(_)) {
            gate.agora_event(WatchEvent::RoomState(0), &tx);
            assert!(!gate.pass(true).0);
            gate.agora_event(WatchEvent::Published, &tx);
        } else {
            gate.agora_event(WatchEvent::Published, &tx);
            assert!(!gate.pass(true).0);
            gate.agora_event(WatchEvent::RoomState(0), &tx);
        }
        assert!(!gate.pass(false).0);
        assert_eq!(gate.pass(true), (true, true));
        assert_eq!(events.try_recv().unwrap(), WatchEvent::Published);
        assert_eq!(events.try_recv().unwrap(), end);
        assert_eq!(gate.pass(false), (true, false));
    }
}

#[test]
fn agora_republish_gets_its_own_key_deadline() {
    let (tx, _events) = mpsc::unbounded_channel();
    let gate = Gate::new();
    let mut retry = KeyCheck::default();
    let now = tokio::time::Instant::now();
    retry.schedule(&gate, now);
    gate.agora_event(WatchEvent::Unpublished(5), &tx);
    gate.agora_event(WatchEvent::Published, &tx);
    assert!(!retry.take(&gate, false, true));
    retry.schedule(&gate, now);
    gate.agora_event(WatchEvent::PeersReset, &tx);
    gate.agora_event(WatchEvent::RoomState(0), &tx);
    gate.agora_event(WatchEvent::Published, &tx);
    let start = now + Duration::from_millis(1900);
    retry.schedule(&gate, start);
    assert_eq!(retry.deadline(), Some(start + KEY_CHECK_AFTER));
    assert!(retry.take(&gate, false, true));
}

fn frame(data: &[u8], key: bool) -> Frame<'_> {
    Frame {
        data,
        codec: 1,
        key,
        width: 1280,
        height: 720,
        ts_us: 0,
    }
}

#[test]
fn agora_notify_while_the_first_key_is_in_transit_preserves_queued_deltas() {
    let gate = Arc::new(Gate::new());
    let (retry, mut errors) = mpsc::unbounded_channel();
    let (wake, mut seen) = mpsc::unbounded_channel();
    let (events, _rx) = mpsc::unbounded_channel();
    let (output, received) = sync::channel();
    let (release, blocked) = sync::channel();
    let frames = Frames::new(Box::new(move |msg| {
        output.send(msg[14]).unwrap();
        if msg[14] == 1 {
            blocked.recv_timeout(Duration::from_secs(3)).unwrap();
        }
        Ok(())
    }));
    let (send, worker) = forwarder(frames, gate.clone(), retry, wake);
    send(&frame(&[1], true));
    assert_eq!(received.recv_timeout(Duration::from_secs(3)).unwrap(), 1);
    send(&frame(&[2], false));
    gate.agora_event(WatchEvent::Published, &events);
    send(&frame(&[3], false));
    gate.agora_event(WatchEvent::Published, &events);
    assert!(seen.try_recv().is_err());
    assert!(!gate.playing());
    assert!(gate.pending().is_none());
    release.send(()).unwrap();
    drop(send);
    worker.join().unwrap();
    assert!(gate.playing());
    assert_eq!(received.try_iter().collect::<Vec<_>>(), [2, 3]);
    assert!(gate.current(seen.try_recv().unwrap()));
    assert!(seen.try_recv().is_err());
    assert!(errors.try_recv().is_err());
}

#[tokio::test]
async fn only_delivered_frames_wake_the_viewer() {
    let gate = Arc::new(Gate::new());
    let (retry, mut errors) = mpsc::unbounded_channel();
    let (wake, mut seen) = mpsc::unbounded_channel();
    let (output, received) = sync::channel();
    let frames = Frames::new(Box::new(move |m| {
        output.send(m[14]).unwrap();
        if m[14] == 1 {
            Err("交付失败".into())
        } else {
            Ok(())
        }
    }));
    let (send, worker) = forwarder(frames, gate.clone(), retry, wake);
    send(&frame(&[1], true));
    assert_eq!(received.recv_timeout(Duration::from_secs(3)).unwrap(), 1);
    let failed = tokio::time::timeout(Duration::from_secs(3), errors.recv())
        .await
        .unwrap();
    assert_eq!(failed, gate.pending());
    assert!(seen.try_recv().is_err());
    assert!(gate.waiting());
    send(&frame(&[2], false));
    send(&frame(&[3], true));
    send(&frame(&[4], false));
    drop(send);
    worker.join().unwrap();
    assert_eq!(received.try_iter().collect::<Vec<_>>(), [3, 4]);
    assert!(gate.current(seen.try_recv().unwrap()));
    assert!(seen.try_recv().is_err());
}

#[test]
fn old_delivery_cannot_reopen_or_close_a_new_stream() {
    for overflow in [false, true] {
        let gate = Arc::new(Gate::new());
        let (retry, mut errors) = mpsc::unbounded_channel();
        let (wake, mut seen) = mpsc::unbounded_channel();
        let (output, received) = sync::channel();
        let (release, blocked) = sync::channel();
        let frames = Frames::new(Box::new(move |m| {
            output.send(m[14]).unwrap();
            if m[14] == 1 {
                blocked.recv_timeout(Duration::from_secs(3)).unwrap();
                return Err("旧画面交付失败".into());
            }
            Ok(())
        }));
        let (send, worker) = forwarder(frames, gate.clone(), retry, wake);
        send(&frame(&[1], true));
        assert_eq!(received.recv_timeout(Duration::from_secs(3)).unwrap(), 1);
        assert!(!gate.playing());
        assert!(!gate.waiting());
        send(&frame(&[2], false));
        let (tx, _events) = mpsc::unbounded_channel();
        if overflow {
            for _ in 0..super::frames::QUEUE {
                send(&frame(&[2], false));
            }
            assert_eq!(errors.try_recv().ok(), gate.pending());
        } else {
            gate.agora_event(WatchEvent::Unpublished(5), &tx);
        }
        gate.agora_event(WatchEvent::Published, &tx);
        assert!(gate.waiting());
        send(&frame(&[3], false));
        if !overflow {
            send(&frame(&[4], true));
        }
        release.send(()).unwrap();
        drop(send);
        worker.join().unwrap();
        assert!(errors.try_recv().is_err());
        assert_eq!(gate.waiting(), overflow);
        if !overflow {
            assert!(gate.current(seen.try_recv().unwrap()));
            assert_eq!(received.try_recv(), Ok(4));
        }
        assert!(seen.try_recv().is_err());
        assert!(received.try_recv().is_err());
    }
}
