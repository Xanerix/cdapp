use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use crate::error::{AppError, AppResult};
use crate::kook::{BASE, USER_AGENT};

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Response {
        id: u64,
        ok: bool,
        data: Value,
        error: Option<String>,
        code: i64,
    },
    Request {
        id: Value,
        method: String,
        data: Value,
    },
    Notification {
        method: String,
        data: Value,
    },
}

impl Frame {
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        let msg: Value = serde_json::from_str(text).ok()?;
        let flag = |k: &str| msg.get(k).and_then(Value::as_bool) == Some(true);
        let data = msg.get("data").cloned().unwrap_or(Value::Null);
        let method = || msg.get("method").and_then(Value::as_str).map(str::to_owned);
        if flag("response") {
            let ok = flag("ok");
            let error = (!ok).then(|| {
                ["errorReason", "error", "reason"]
                    .iter()
                    .find_map(|k| msg.get(*k).and_then(Value::as_str))
                    .unwrap_or("未知错误")
                    .to_owned()
            });
            let code = if ok {
                0
            } else {
                ["errorCode", "code"]
                    .iter()
                    .find_map(|k| msg.get(*k).and_then(Value::as_i64))
                    .unwrap_or(0)
            };
            return Some(Self::Response {
                id: msg.get("id")?.as_u64()?,
                ok,
                data,
                error,
                code,
            });
        }
        if flag("request") {
            return Some(Self::Request {
                id: msg.get("id")?.clone(),
                method: method()?,
                data,
            });
        }
        if flag("notification") {
            return Some(Self::Notification {
                method: method()?,
                data,
            });
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisconnectKind {
    JoinFailed,
    Replaced,
    Kicked,
    Exited,
    Other(i64),
}

impl DisconnectKind {
    #[must_use]
    pub fn from_code(code: i64) -> Self {
        match code {
            41100 => Self::JoinFailed,
            41101 => Self::Replaced,
            41106 => Self::Kicked,
            41110 => Self::Exited,
            c => Self::Other(c),
        }
    }

    #[must_use]
    pub fn may_retry(self) -> bool {
        matches!(self, Self::Other(_))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Inbound {
    Request { method: String, data: Value },
    Notification { method: String, data: Value },
    Closed,
}

type Reply = oneshot::Sender<AppResult<Value>>;

#[derive(Default)]
pub struct Pending {
    map: HashMap<u64, Reply>,
    closed: bool,
    disconnect: Option<i64>,
}

impl Pending {
    /// # Errors
    ///
    /// 连接已关闭时返回错误。
    pub fn insert(&mut self, reply: Reply) -> AppResult<u64> {
        if self.closed {
            return Err(closed_error());
        }
        let mut id = rand::random_range(1_000_000..10_000_000u64);
        while self.map.contains_key(&id) {
            id = rand::random_range(1_000_000..10_000_000u64);
        }
        self.map.insert(id, reply);
        Ok(id)
    }

    pub fn resolve(&mut self, id: u64, r: AppResult<Value>) -> bool {
        self.map.remove(&id).is_some_and(|tx| tx.send(r).is_ok())
    }

    pub fn remove(&mut self, id: u64) {
        self.map.remove(&id);
    }

    pub fn close(&mut self) {
        self.closed = true;
        for (_, tx) in self.map.drain() {
            let _ = tx.send(Err(closed_error()));
        }
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.map.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
}

fn closed_error() -> AppError {
    AppError::Other("语音信令连接已关闭".into())
}

#[derive(Clone)]
pub struct Signal {
    out: mpsc::UnboundedSender<Message>,
    pending: Arc<Mutex<Pending>>,
    timeout: Duration,
}

impl Signal {
    /// # Errors
    ///
    /// 连接失败或超时时返回错误。
    pub async fn connect(url: &str) -> AppResult<(Self, mpsc::UnboundedReceiver<Inbound>)> {
        Self::connect_within(url, REQUEST_TIMEOUT).await
    }

    /// # Errors
    ///
    /// 连接失败或超时时返回错误。
    pub async fn connect_within(
        url: &str,
        limit: Duration,
    ) -> AppResult<(Self, mpsc::UnboundedReceiver<Inbound>)> {
        let clean_url = crate::diag::redact_url(url);
        let mut req = url.into_client_request().inspect_err(|e| {
            log::warn!(
                "KOOK 语音信令地址无效 url={clean_url}：{}",
                crate::diag::sanitize_text(&e.to_string())
            );
        })?;
        let h = req.headers_mut();
        h.insert("user-agent", HeaderValue::from_static(USER_AGENT));
        h.insert("origin", HeaderValue::from_static(BASE));
        let started = std::time::Instant::now();
        let (ws, _) = tokio::time::timeout(limit, tokio_tungstenite::connect_async(req))
            .await
            .map_err(|_| {
                log::warn!(
                    "连接 KOOK 语音信令超时 url={clean_url} limit={}ms",
                    limit.as_millis()
                );
                AppError::Other("连接语音信令超时".into())
            })?
            .map_err(|e| {
                log::warn!(
                    "连接 KOOK 语音信令失败 url={clean_url} elapsed={}ms：{}",
                    started.elapsed().as_millis(),
                    crate::diag::sanitize_text(&e.to_string())
                );
                AppError::from(e)
            })?;
        Ok(Self::spawn(ws, REQUEST_TIMEOUT))
    }

    pub fn spawn<S>(ws: S, timeout: Duration) -> (Self, mpsc::UnboundedReceiver<Inbound>)
    where
        S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
            + futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
            + Send
            + Unpin
            + 'static,
    {
        let (out, out_rx) = mpsc::unbounded_channel();
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let pending = Arc::new(Mutex::new(Pending::default()));
        tauri::async_runtime::spawn(pump(ws, out_rx, out.clone(), in_tx, pending.clone()));
        (
            Self {
                out,
                pending,
                timeout,
            },
            in_rx,
        )
    }

    /// # Errors
    ///
    /// 连接关闭、超时或服务端拒绝时返回错误。
    pub async fn request(&self, method: &str, data: Value) -> AppResult<Value> {
        let (tx, rx) = oneshot::channel();
        let id = lock(&self.pending).insert(tx)?;
        let frame = json!({ "request": true, "id": id, "method": method, "data": data });
        if self.out.send(Message::text(frame.to_string())).is_err() {
            lock(&self.pending).remove(id);
            return Err(closed_error());
        }
        if let Ok(r) = tokio::time::timeout(self.timeout, rx).await {
            let out = r.unwrap_or_else(|_| Err(closed_error()));
            if let Err(AppError::Api { code, ref message }) = out {
                log::warn!("KOOK 语音信令请求被拒绝 method={method} code={code} msg={message}");
            }
            out
        } else {
            lock(&self.pending).remove(id);
            log::warn!(
                "KOOK 语音信令请求超时 method={method} timeout={}ms",
                self.timeout.as_millis()
            );
            Err(AppError::Other(format!("信令请求 {method} 超时")))
        }
    }

    pub fn exit(&self) {
        let id = rand::random_range(1_000_000..10_000_000u64);
        let frame = json!({ "request": true, "id": id, "method": "exit", "data": {} });
        let _ = self.out.send(Message::text(frame.to_string()));
        let _ = self.out.send(Message::Close(None));
    }

    pub fn close(&self) {
        let _ = self.out.send(Message::Close(None));
    }

    #[must_use]
    pub fn pending(&self) -> usize {
        lock(&self.pending).len()
    }

    #[must_use]
    pub fn disconnect_code(&self) -> Option<i64> {
        lock(&self.pending).disconnect
    }

    #[must_use]
    pub fn is_closed(&self) -> bool {
        lock(&self.pending).closed
    }
}

fn lock(p: &Mutex<Pending>) -> std::sync::MutexGuard<'_, Pending> {
    p.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

async fn pump<S>(
    ws: S,
    mut out_rx: mpsc::UnboundedReceiver<Message>,
    out: mpsc::UnboundedSender<Message>,
    in_tx: mpsc::UnboundedSender<Inbound>,
    pending: Arc<Mutex<Pending>>,
) where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
        + Unpin,
{
    let (mut tx, mut rx) = ws.split();
    loop {
        tokio::select! {
            m = out_rx.recv() => {
                let Some(m) = m else { break };
                let close = matches!(m, Message::Close(_));
                if tx.send(m).await.is_err() || close {
                    break;
                }
            }
            frame = rx.next() => {
                let text = match frame {
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(e)) => {
                        log::warn!(
                            "KOOK 语音信令连接读取异常：{}",
                            crate::diag::sanitize_text(&e.to_string())
                        );
                        break;
                    }
                    Some(Ok(_)) => continue,
                };
                match Frame::parse(&text) {
                    Some(Frame::Response { id, ok, data, error, code }) => {
                        let r = if ok {
                            Ok(data)
                        } else {
                            Err(AppError::Api { code, message: format!("语音服务拒绝请求：{}", error.unwrap_or_default()) })
                        };
                        lock(&pending).resolve(id, r);
                    }
                    Some(Frame::Request { id, method, data }) => {
                        let ack = json!({ "response": true, "id": id, "ok": true, "data": {} });
                        let _ = out.send(Message::text(ack.to_string()));
                        let _ = in_tx.send(Inbound::Request { method, data });
                    }
                    Some(Frame::Notification { method, data }) => {
                        if method == "disconnect" {
                            lock(&pending).disconnect =
                                Some(data.get("errorCode").and_then(Value::as_i64).unwrap_or(0));
                        }
                        let _ = in_tx.send(Inbound::Notification { method, data });
                    }
                    None => log::warn!("KOOK 语音信令帧无法解析 len={}", text.len()),
                }
            }
        }
    }
    let _ = tx.close().await;
    lock(&pending).close();
    let _ = in_tx.send(Inbound::Closed);
}

#[cfg(test)]
mod tests;
