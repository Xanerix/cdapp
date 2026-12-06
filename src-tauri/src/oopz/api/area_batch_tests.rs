use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use super::OopzApi;
use super::area_tests::read_request;
use crate::error::AppError;

fn dead_test_api() -> OopzApi {
    OopzApi::with_base_url_for_test(
        "http://127.0.0.1:9".into(),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap()
}

fn limit_exceeded_body() -> Value {
    json!({
        "status": false,
        "code": "ERR.000.00015",
        "message": "数量超过限制"
    })
}

async fn write_json_resp(sock: &mut tokio::net::TcpStream, body: &Value) {
    let raw = serde_json::to_string(body).unwrap();
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{raw}",
        raw.len()
    );
    sock.write_all(resp.as_bytes()).await.unwrap();
}

fn build_unread_mock_body(path: &str, areas: &[String]) -> Value {
    if areas.len() > 10 {
        return limit_exceeded_body();
    }
    let mut map = serde_json::Map::new();
    for a in areas {
        let row = if path == "/im/session/v1/areasUnread" {
            json!([{ "channel": format!("{a}-ch"), "count": 2 }])
        } else {
            json!([{ "channel": format!("{a}-ch"), "count": 1, "hasReadTime": "1700000000000" }])
        };
        map.insert(a.clone(), row);
    }
    let field = if path == "/im/session/v1/areasUnread" {
        "unReads"
    } else {
        "mentionUnReads"
    };
    json!({
        "status": true,
        "code": "200",
        "data": { (field): map }
    })
}

fn build_defensive_batch_body(path: &str, body: &Value) -> (usize, Value) {
    if path == "/area/v3/channel/membersByChannels" {
        let chans = body["channels"].as_array().unwrap();
        if chans.len() > 50 {
            return (chans.len(), limit_exceeded_body());
        }
        let mut cm = serde_json::Map::new();
        for c in chans {
            let cid = c.as_str().unwrap();
            cm.insert(cid.to_owned(), json!([{ "uid": format!("u-{cid}") }]));
        }
        return (
            chans.len(),
            json!({ "status": true, "code": "200", "data": { "channelMembers": cm } }),
        );
    }
    if path == "/client/v1/person/v1/personInfos" {
        let persons = body["persons"].as_array().unwrap();
        assert_eq!(body["commonIds"], json!([]));
        if persons.len() > 200 {
            return (persons.len(), limit_exceeded_body());
        }
        let arr: Vec<Value> = persons
            .iter()
            .map(|p| {
                let u = p.as_str().unwrap();
                json!({ "uid": u, "name": format!("n-{u}") })
            })
            .collect();
        return (
            persons.len(),
            json!({ "status": true, "code": "200", "data": arr }),
        );
    }
    let uids = body["uids"].as_array().unwrap();
    if uids.len() > 200 {
        return (uids.len(), limit_exceeded_body());
    }
    let mut nicks = serde_json::Map::new();
    for u in uids {
        let uid = u.as_str().unwrap();
        nicks.insert(uid.to_owned(), json!(format!("nick-{uid}")));
    }
    (
        uids.len(),
        json!({ "status": true, "code": "200", "data": { "nicknames": nicks } }),
    )
}

#[tokio::test]
async fn areas_unread_and_mention_unread_skip_empty_and_propagate_limit_error() {
    let dead = dead_test_api();
    let empty_input = vec![String::new(), String::new()];
    assert_eq!(
        dead.areas_unread(&[]).await.unwrap(),
        json!({ "unReads": {} })
    );
    assert_eq!(
        dead.areas_unread(&empty_input).await.unwrap(),
        json!({ "unReads": {} })
    );
    assert_eq!(
        dead.areas_mention_unread(&[]).await.unwrap(),
        json!({ "mentionUnReads": {} })
    );
    assert_eq!(
        dead.areas_mention_unread(&empty_input).await.unwrap(),
        json!({ "mentionUnReads": {} })
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let _ = read_request(&mut sock).await;
        write_json_resp(&mut sock, &limit_exceeded_body()).await;
    });
    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();
    let err = api.areas_unread(&["area-01".into()]).await.unwrap_err();
    server.await.unwrap();
    assert!(matches!(err, AppError::Api { code: 400, ref message } if message == "数量超过限制"));
}

#[tokio::test]
async fn areas_unread_and_mention_unread_dedup_and_chunk_by_10() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Vec<String>)>::new()));
    let sink = captured.clone();
    let server = tokio::spawn(async move {
        for _ in 0..6 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (_, path, body) = read_request(&mut sock).await;
            let areas: Vec<String> = body.as_ref().unwrap()["areas"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
            let resp = build_unread_mock_body(&path, &areas);
            sink.lock().unwrap().push((path, areas));
            write_json_resp(&mut sock, &resp).await;
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();
    let mut input = vec![String::new()];
    for i in 1..=23 {
        let id = format!("area-{i:02}");
        input.push(id.clone());
        if i % 3 == 0 {
            input.push(id);
            input.push(String::new());
        }
    }
    assert!(input.len() > 30);

    let unreads = api.areas_unread(&input).await.unwrap();
    let mentions = api.areas_mention_unread(&input).await.unwrap();
    server.await.unwrap();

    let unread_map = unreads["unReads"].as_object().unwrap();
    let mention_map = mentions["mentionUnReads"].as_object().unwrap();
    assert_eq!(unread_map.len(), 23);
    assert_eq!(mention_map.len(), 23);
    for i in 1..=23 {
        let key = format!("area-{i:02}");
        let ch = format!("{key}-ch");
        assert_eq!(unread_map[&key][0]["channel"], ch);
        assert_eq!(unread_map[&key][0]["count"], 2);
        assert_eq!(mention_map[&key][0]["channel"], ch);
        assert_eq!(mention_map[&key][0]["count"], 1);
    }

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 6);
    assert_eq!(reqs[0].0, "/im/session/v1/areasUnread");
    assert_eq!(
        (
            reqs[0].1.len(),
            reqs[0].1[0].as_str(),
            reqs[0].1[9].as_str()
        ),
        (10, "area-01", "area-10")
    );
    assert_eq!(
        (
            reqs[1].1.len(),
            reqs[1].1[0].as_str(),
            reqs[1].1[9].as_str()
        ),
        (10, "area-11", "area-20")
    );
    assert_eq!(reqs[2].1, vec!["area-21", "area-22", "area-23"]);
    assert_eq!(reqs[3].0, "/im/session/v1/areasMentionUnread");
    assert_eq!((reqs[3].1.len(), reqs[4].1.len()), (10, 10));
    assert_eq!(reqs[5].1, vec!["area-21", "area-22", "area-23"]);
}

#[tokio::test]
async fn voice_members_person_infos_and_nicknames_dedup_and_chunk_within_limits() {
    let dead = dead_test_api();
    let blanks = vec![String::new()];
    assert_eq!(
        dead.voice_members_by_channels("a1", &blanks).await.unwrap(),
        json!({ "channelMembers": {} })
    );
    assert_eq!(dead.person_infos(&blanks).await.unwrap(), json!([]));
    assert_eq!(
        dead.user_area_nicknames("a1", &blanks).await.unwrap(),
        json!({ "nicknames": {} })
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let batch_lens = std::sync::Arc::new(std::sync::Mutex::new(Vec::<usize>::new()));
    let sink = batch_lens.clone();
    let server = tokio::spawn(async move {
        for _ in 0..9 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (_, path, body) = read_request(&mut sock).await;
            let (len, resp) = build_defensive_batch_body(&path, body.as_ref().unwrap());
            sink.lock().unwrap().push(len);
            write_json_resp(&mut sock, &resp).await;
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();

    let mut voice_chans = vec![String::new()];
    for i in 0..120 {
        let cid = format!("ch-{i}");
        voice_chans.push(cid.clone());
        if i % 10 == 0 {
            voice_chans.push(cid);
        }
    }
    let vm = api
        .voice_members_by_channels("area-1", &voice_chans)
        .await
        .unwrap();
    assert_eq!(vm["channelMembers"].as_object().unwrap().len(), 120);
    assert_eq!(vm["channelMembers"]["ch-119"][0]["uid"], "u-ch-119");

    let mut uids = vec![String::new()];
    for i in 0..405 {
        let u = format!("u-{i}");
        uids.push(u.clone());
        if i % 25 == 0 {
            uids.push(u);
        }
    }
    let persons = api.person_infos(&uids).await.unwrap();
    let p_arr = persons.as_array().unwrap();
    assert_eq!(p_arr.len(), 405);
    assert_eq!(
        (&p_arr[0]["uid"], &p_arr[404]["uid"]),
        (&json!("u-0"), &json!("u-404"))
    );

    let nicks = api.user_area_nicknames("area-1", &uids).await.unwrap();
    let n_obj = nicks["nicknames"].as_object().unwrap();
    assert_eq!(n_obj.len(), 405);
    assert_eq!(n_obj["u-404"], "nick-u-404");

    server.await.unwrap();
    assert_eq!(
        *batch_lens.lock().unwrap(),
        vec![50, 50, 20, 200, 200, 5, 200, 200, 5]
    );
}

#[cfg(windows)]
#[tokio::test]
async fn person_infos_by_common_dedups_and_chunks_by_200() {
    let dead = dead_test_api();
    assert_eq!(
        dead.person_infos_by_common(&[String::new()]).await.unwrap(),
        json!([])
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let sizes = std::sync::Arc::new(std::sync::Mutex::new(Vec::<usize>::new()));
    let sink = sizes.clone();
    let server = tokio::spawn(async move {
        for _ in 0..3 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (_, path, body) = read_request(&mut sock).await;
            assert_eq!(path, "/client/v1/person/v1/personInfos");
            let b = body.unwrap();
            assert_eq!(b["persons"], json!([]));
            let cids = b["commonIds"].as_array().unwrap();
            sink.lock().unwrap().push(cids.len());
            let resp = if cids.len() > 200 {
                limit_exceeded_body()
            } else {
                let arr: Vec<Value> = cids
                    .iter()
                    .map(|c| {
                        let cid = c.as_str().unwrap();
                        json!({ "uid": format!("uid-{cid}"), "userCommonId": cid })
                    })
                    .collect();
                json!({ "status": true, "code": "200", "data": arr })
            };
            write_json_resp(&mut sock, &resp).await;
        }
    });

    let api = OopzApi::with_base_url_for_test(
        format!("http://{addr}"),
        "dev-abc".into(),
        Some(("uid-1".into(), "sig-1".into())),
    )
    .unwrap();
    let mut cids = vec![String::new()];
    for i in 0..405 {
        let c = (10_000 + i).to_string();
        cids.push(c.clone());
        if i % 20 == 0 {
            cids.push(c);
        }
    }
    let res = api.person_infos_by_common(&cids).await.unwrap();
    server.await.unwrap();

    let arr = res.as_array().unwrap();
    assert_eq!(arr.len(), 405);
    assert_eq!(arr[0]["uid"], "uid-10000");
    assert_eq!(arr[404]["uid"], "uid-10404");
    assert_eq!(*sizes.lock().unwrap(), vec![200, 200, 5]);
}
