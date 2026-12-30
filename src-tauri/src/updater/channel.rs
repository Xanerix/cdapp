use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{AppError, AppResult};
use crate::storage;

const FILE: &str = "updater.json";

pub const STABLE_ENDPOINTS: &[&str] = &[
    "https://cnb.cool/peter2500zz/cdapp/-/releases/latest/download/latest.json",
    "https://github.com/peter2500zz/cdapp/releases/latest/download/latest.json",
];

pub const NIGHTLY_ENDPOINTS: &[&str] = &[
    "https://cnb.cool/peter2500zz/cdapp/-/releases/download/nightly/latest.json",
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
    pub fn is_nightly_version(version: &str) -> bool {
        version
            .split_once('-')
            .is_some_and(|(_, pre)| pre.starts_with("nightly"))
    }

    #[must_use]
    pub fn default_for_version(version: &str) -> Self {
        if Self::is_nightly_version(version) {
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

fn resolve_loaded(bytes: Option<&[u8]>, current_version: &str) -> (UpdateChannel, bool) {
    if let Some(channel) = bytes
        .and_then(|raw| serde_json::from_slice::<StoredChannel>(raw).ok())
        .and_then(|s| s.channel)
    {
        return (channel, false);
    }
    (UpdateChannel::default_for_version(current_version), true)
}

#[must_use]
pub fn load(current_version: &str) -> UpdateChannel {
    let raw = storage::read_config(FILE);
    let (channel, persist) = resolve_loaded(raw.as_deref(), current_version);
    if persist && storage::config_file(FILE).is_some() {
        log::info!(
            "首次初始化更新渠道（v{current_version}）：{}",
            channel.label()
        );
        if let Err(e) = save(channel) {
            log::warn!("保存更新渠道失败：{e}");
        }
    }
    channel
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
        Some("cnb.cool") => "镜像源",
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
            assert_eq!(
                resolve_loaded(Some(bytes), "0.1.0"),
                (UpdateChannel::Stable, true)
            );
            assert_eq!(
                resolve_loaded(Some(bytes), "0.1.1-nightly.20261230.12"),
                (UpdateChannel::Nightly, true)
            );
        }

        let stable =
            storage::json_bytes(&serde_json::json!({ "channel": UpdateChannel::Stable })).unwrap();
        let nightly =
            storage::json_bytes(&serde_json::json!({ "channel": UpdateChannel::Nightly })).unwrap();
        assert_eq!(
            resolve_loaded(Some(&stable), "0.1.0"),
            (UpdateChannel::Stable, false)
        );
        assert_eq!(
            resolve_loaded(Some(&nightly), "0.1.1-nightly.20261230.12"),
            (UpdateChannel::Nightly, false)
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&nightly).unwrap()["v"],
            1
        );
    }

    #[test]
    fn persists_initial_channel_once_and_respects_existing_choice() {
        assert_eq!(resolve_loaded(None, "0.1.0"), (UpdateChannel::Stable, true));
        assert_eq!(
            resolve_loaded(None, "0.1.1-nightly.20261230.5"),
            (UpdateChannel::Nightly, true)
        );

        let stored_nightly = br#"{"v":1,"channel":"nightly"}"#;
        assert_eq!(
            resolve_loaded(Some(stored_nightly), "0.2.0"),
            (UpdateChannel::Nightly, false)
        );

        let stored_stable = br#"{"v":1,"channel":"stable"}"#;
        assert_eq!(
            resolve_loaded(Some(stored_stable), "0.1.1-nightly.20261230.5"),
            (UpdateChannel::Stable, false)
        );
        assert_eq!(
            resolve_loaded(Some(stored_stable), "0.1.1-nightly.20261230.6"),
            (UpdateChannel::Stable, false)
        );
    }

    #[test]
    fn endpoints_prioritize_mirror_and_fallback_to_github() {
        for channel in [UpdateChannel::Stable, UpdateChannel::Nightly] {
            let eps = channel.default_endpoints();
            assert_eq!(eps.len(), 2);
            let first = Url::parse(eps[0]).unwrap();
            let second = Url::parse(eps[1]).unwrap();
            assert_eq!(first.host_str(), Some("cnb.cool"));
            assert_eq!(second.host_str(), Some("github.com"));
            assert_eq!(source_label(&first), "镜像源");
            assert_eq!(source_label(&second), "GitHub 源");
        }
        assert_eq!(
            UpdateChannel::Stable.default_endpoints()[0],
            "https://cnb.cool/peter2500zz/cdapp/-/releases/latest/download/latest.json"
        );
        assert_eq!(
            UpdateChannel::Nightly.default_endpoints()[0],
            "https://cnb.cool/peter2500zz/cdapp/-/releases/download/nightly/latest.json"
        );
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
