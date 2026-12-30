use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{AppError, AppResult};
use crate::storage;

const FILE: &str = "updater.json";

pub const STABLE_ENDPOINTS: &[&str] = &[
    "https://cd-update.mygo.plus/latest.json",
    "https://github.com/peter2500zz/cdapp/releases/latest/download/latest.json",
];

pub const NIGHTLY_ENDPOINTS: &[&str] = &[
    "https://cd-update.mygo.plus/nightly.json",
    "https://github.com/peter2500zz/cdapp/releases/download/nightly/latest.json",
];

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Nightly,
}

impl UpdateChannel {
    #[must_use]
    pub fn default_for_version(version: &str) -> Self {
        let is_nightly = version
            .split_once('-')
            .is_some_and(|(_, pre)| pre.starts_with("nightly"));
        if is_nightly {
            Self::Nightly
        } else {
            Self::Stable
        }
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Stable => "稳定版",
            Self::Nightly => "预览版",
        }
    }

    #[must_use]
    pub const fn default_endpoints(self) -> &'static [&'static str] {
        match self {
            Self::Stable => STABLE_ENDPOINTS,
            Self::Nightly => NIGHTLY_ENDPOINTS,
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct StoredChannel {
    channel: Option<UpdateChannel>,
}

fn parse(bytes: &[u8], fallback: UpdateChannel) -> UpdateChannel {
    serde_json::from_slice::<StoredChannel>(bytes)
        .ok()
        .and_then(|s| s.channel)
        .unwrap_or(fallback)
}

#[must_use]
pub fn load(current_version: &str) -> UpdateChannel {
    let fallback = UpdateChannel::default_for_version(current_version);
    storage::read_config(FILE).map_or(fallback, |bytes| parse(&bytes, fallback))
}

pub fn save(channel: UpdateChannel) -> AppResult<()> {
    let path =
        storage::config_file(FILE).ok_or_else(|| AppError::Other("数据目录不可用".into()))?;
    let bytes = storage::json_bytes(&serde_json::json!({ "channel": channel }))?;
    storage::write(&path, &bytes)?;
    Ok(())
}

#[cfg(debug_assertions)]
#[cfg_attr(not(desktop), allow(dead_code))]
pub fn parse_endpoint_list(raw: &str) -> Result<Vec<Url>, url::ParseError> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Url::parse)
        .collect()
}

#[cfg_attr(not(desktop), allow(dead_code))]
#[must_use]
pub fn source_label(url: &Url) -> &'static str {
    match url.host_str() {
        Some("cd-update.mygo.plus") => "镜像源",
        Some(h) if h == "github.com" || h.ends_with(".githubusercontent.com") => "GitHub 源",
        _ => "自定义源",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_default_channel_from_version() {
        assert_eq!(
            UpdateChannel::default_for_version("0.1.0"),
            UpdateChannel::Stable
        );
        assert_eq!(
            UpdateChannel::default_for_version("0.2.0-rc.1"),
            UpdateChannel::Stable
        );
        assert_eq!(
            UpdateChannel::default_for_version("0.1.1-nightly.20261230.12"),
            UpdateChannel::Nightly
        );
    }

    #[test]
    fn parses_stored_channel_and_recovers_from_corrupt_json() {
        for bytes in [
            b"{}".as_slice(),
            b"broken",
            br#"{"channel":"beta"}"#,
            br#"{"channel":null}"#,
        ] {
            assert_eq!(parse(bytes, UpdateChannel::Stable), UpdateChannel::Stable);
            assert_eq!(parse(bytes, UpdateChannel::Nightly), UpdateChannel::Nightly);
        }

        let stable =
            storage::json_bytes(&serde_json::json!({ "channel": UpdateChannel::Stable })).unwrap();
        let nightly =
            storage::json_bytes(&serde_json::json!({ "channel": UpdateChannel::Nightly })).unwrap();
        assert_eq!(
            parse(&stable, UpdateChannel::Nightly),
            UpdateChannel::Stable
        );
        assert_eq!(
            parse(&nightly, UpdateChannel::Stable),
            UpdateChannel::Nightly
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&nightly).unwrap()["v"],
            1
        );
    }

    #[test]
    fn endpoints_prioritize_mirror_and_fallback_to_github() {
        for channel in [UpdateChannel::Stable, UpdateChannel::Nightly] {
            let eps = channel.default_endpoints();
            assert_eq!(eps.len(), 2);
            let first = Url::parse(eps[0]).unwrap();
            let second = Url::parse(eps[1]).unwrap();
            assert_eq!(source_label(&first), "镜像源");
            assert_eq!(source_label(&second), "GitHub 源");
        }
        assert_eq!(
            source_label(&Url::parse("http://127.0.0.1:8080/latest.json").unwrap()),
            "自定义源"
        );
    }

    #[cfg(debug_assertions)]
    #[test]
    fn parses_comma_separated_endpoint_lists() {
        let urls = parse_endpoint_list(" http://127.0.0.1:1/a.json , , http://127.0.0.1:2/b.json ")
            .unwrap();
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0].as_str(), "http://127.0.0.1:1/a.json");
        assert_eq!(urls[1].as_str(), "http://127.0.0.1:2/b.json");
        assert!(parse_endpoint_list("not a url").is_err());
    }
}
