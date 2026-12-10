use super::*;

#[tokio::test]
async fn connect_times_out_when_server_never_handshakes() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hold = tokio::spawn(async move {
        let (sock, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(sock);
    });
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        Signal::connect_within(&format!("ws://{addr}/"), Duration::from_millis(200)),
    )
    .await
    .expect("连接未按时超时");
    let e = r.err().expect("应返回错误");
    assert!(!matches!(e, AppError::Api { .. }), "{e}");
    hold.abort();
}

#[test]
fn parses_frames() {
    assert_eq!(
        Frame::parse(r#"{"response":true,"id":12,"ok":true,"data":{"a":1}}"#),
        Some(Frame::Response {
            id: 12,
            ok: true,
            data: json!({"a":1}),
            error: None,
            code: 0
        })
    );
    let Some(Frame::Response { ok, error, .. }) = Frame::parse(
        r#"{"response":true,"id":1,"ok":false,"errorReason":"unknown request.method"}"#,
    ) else {
        panic!("应为响应");
    };
    assert!(!ok);
    assert_eq!(error.as_deref(), Some("unknown request.method"));
    assert_eq!(
        Frame::parse(r#"{"request":true,"id":"x","method":"newConsumer","data":{}}"#),
        Some(Frame::Request {
            id: json!("x"),
            method: "newConsumer".into(),
            data: json!({})
        })
    );
    assert_eq!(
        Frame::parse(r#"{"notification":true,"method":"peerClosed","data":{"peerId":"1"}}"#),
        Some(Frame::Notification {
            method: "peerClosed".into(),
            data: json!({"peerId":"1"})
        })
    );
    assert_eq!(Frame::parse("not json"), None);
    assert_eq!(Frame::parse(r#"{"notification":true}"#), None);
    assert_eq!(Frame::parse(r#"{"response":true,"ok":true}"#), None);
}

#[test]
fn classifies_disconnect_codes() {
    assert_eq!(DisconnectKind::from_code(41100), DisconnectKind::JoinFailed);
    assert_eq!(DisconnectKind::from_code(41101), DisconnectKind::Replaced);
    assert_eq!(DisconnectKind::from_code(41110), DisconnectKind::Exited);
    assert_eq!(DisconnectKind::from_code(41106), DisconnectKind::Kicked);
    assert!(!DisconnectKind::Kicked.may_retry());
    assert_eq!(DisconnectKind::from_code(1), DisconnectKind::Other(1));
    assert!(!DisconnectKind::Replaced.may_retry());
    assert!(!DisconnectKind::Exited.may_retry());
    assert!(!DisconnectKind::JoinFailed.may_retry());
    assert!(DisconnectKind::Other(50000).may_retry());
}

#[test]
fn pending_close_fails_all_and_rejects_new() {
    let mut p = Pending::default();
    let (a, mut ra) = oneshot::channel();
    let (b, mut rb) = oneshot::channel();
    let ia = p.insert(a).unwrap();
    let ib = p.insert(b).unwrap();
    assert_ne!(ia, ib);
    assert!(p.resolve(ia, Ok(json!(1))));
    assert!(!p.resolve(ia, Ok(json!(2))), "重复答复无效");
    assert_eq!(ra.try_recv().unwrap().unwrap(), json!(1));
    p.close();
    assert!(rb.try_recv().unwrap().is_err());
    assert!(p.is_empty());
    let (c, _) = oneshot::channel();
    assert!(p.insert(c).is_err());
}

async fn pair() -> (
    tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    Signal,
    mpsc::UnboundedReceiver<Inbound>,
) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (tcp, _) = l.accept().await.unwrap();
        tokio_tungstenite::accept_async(tcp).await.unwrap()
    });
    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
        .await
        .unwrap();
    let (sig, rx) = Signal::spawn(ws, Duration::from_millis(200));
    (server.await.unwrap(), sig, rx)
}

async fn next_text(s: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>) -> Value {
    loop {
        if let Some(Ok(Message::Text(t))) = s.next().await {
            return serde_json::from_str(&t).unwrap();
        }
    }
}

#[tokio::test]
async fn request_timeout_removes_pending() {
    let (_server, sig, _rx) = pair().await;
    let e = sig
        .request("getProducerStats", json!({}))
        .await
        .unwrap_err();
    assert!(e.to_string().contains("超时"));
    assert_eq!(sig.pending(), 0);
}

#[tokio::test]
async fn close_fails_pending_and_replies_server_requests() {
    let (mut server, sig, mut rx) = pair().await;
    let s2 = sig.clone();
    let req = tokio::spawn(async move { s2.request("pauseProducer", json!({})).await });
    let sent = next_text(&mut server).await;
    assert_eq!(sent["method"], "pauseProducer");
    server
        .send(Message::text(
            json!({"request":true,"id":7,"method":"newConsumer","data":{"id":"c"}}).to_string(),
        ))
        .await
        .unwrap();
    let ack = next_text(&mut server).await;
    assert_eq!(ack, json!({"response":true,"id":7,"ok":true,"data":{}}));
    assert_eq!(
        rx.recv().await,
        Some(Inbound::Request {
            method: "newConsumer".into(),
            data: json!({"id":"c"})
        })
    );
    server.close(None).await.unwrap();
    let e = req.await.unwrap().unwrap_err();
    assert!(e.to_string().contains("已关闭"));
    assert_eq!(rx.recv().await, Some(Inbound::Closed));
    assert!(sig.request("x", json!({})).await.is_err());
}

#[tokio::test]
async fn exit_does_not_wait_for_reply() {
    let (mut server, sig, mut rx) = pair().await;
    let started = std::time::Instant::now();
    sig.exit();
    assert!(started.elapsed() < Duration::from_millis(50));
    assert_eq!(next_text(&mut server).await["method"], "exit");
    assert_eq!(rx.recv().await, Some(Inbound::Closed));
}

#[tokio::test]
async fn rejection_is_api_error_and_disconnect_code_is_kept() {
    let (mut server, sig, mut rx) = pair().await;
    let s2 = sig.clone();
    let req = tokio::spawn(async move { s2.request("quickJoin", json!({})).await });
    let sent = next_text(&mut server).await;
    server
        .send(Message::text(
            json!({"response":true,"id":sent["id"],"ok":false,"errorCode":403,"errorReason":"无权限"})
                .to_string(),
        ))
        .await
        .unwrap();
    let e = req.await.unwrap().unwrap_err();
    assert!(matches!(e, AppError::Api { code: 403, .. }), "{e:?}");
    assert_eq!(sig.disconnect_code(), None);
    server
        .send(Message::text(
            json!({"notification":true,"method":"disconnect","data":{"errorCode":41101}})
                .to_string(),
        ))
        .await
        .unwrap();
    server.close(None).await.unwrap();
    while rx.recv().await != Some(Inbound::Closed) {}
    assert_eq!(sig.disconnect_code(), Some(41101));
    assert!(sig.is_closed());
}
