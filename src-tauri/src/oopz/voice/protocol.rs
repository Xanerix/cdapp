use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct DataStreamState {
    #[serde(default)]
    pub(crate) uid: String,
    #[serde(default)]
    pub(crate) cid: Option<u64>,
    #[serde(default)]
    pub(crate) m: Option<i32>,
    #[serde(default)]
    pub(crate) hm: Option<i32>,
}

#[must_use]
pub(crate) fn parse_data_stream_msg(bytes: &[u8]) -> Option<DataStreamState> {
    let parsed: DataStreamState = serde_json::from_slice(bytes).ok()?;
    if parsed.uid.is_empty() && parsed.cid.is_none() {
        return None;
    }
    Some(parsed)
}

#[must_use]
pub(crate) fn encode_data_stream_msg(
    uid: &str,
    pid_num: u64,
    muted: bool,
    deafened: bool,
) -> Vec<u8> {
    serde_json::json!({
        "m": i32::from(muted),
        "uid": uid,
        "cid": pid_num,
        "hm": i32::from(deafened)
    })
    .to_string()
    .into_bytes()
}
