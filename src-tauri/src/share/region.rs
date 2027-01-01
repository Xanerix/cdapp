use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage;

const FILE: &str = "kook-agora.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Region {
    Auto,
    China,
}

#[derive(Debug, Serialize)]
pub struct Preference {
    region: Option<Region>,
    system: Region,
}

impl Preference {
    fn new(region: Option<Region>, locale: Option<&str>) -> Self {
        let chinese = locale
            .and_then(|s| s.split(['-', '_', '.', '@']).next())
            .is_some_and(|s| s.eq_ignore_ascii_case("zh"));
        Self {
            region,
            system: if chinese { Region::China } else { Region::Auto },
        }
    }

    #[must_use]
    pub fn effective(&self) -> Region {
        self.region.unwrap_or(self.system)
    }
}

#[derive(Serialize, Deserialize)]
struct Settings {
    region: Option<Region>,
}

fn parse(bytes: &[u8]) -> Option<Region> {
    serde_json::from_slice::<Settings>(bytes).ok()?.region
}

pub(crate) fn load() -> Preference {
    let region = storage::read_config(FILE).as_deref().and_then(parse);
    Preference::new(region, sys_locale::get_locale().as_deref())
}

pub(crate) fn save(region: Option<Region>) -> AppResult<Preference> {
    let path =
        storage::config_file(FILE).ok_or_else(|| AppError::Other("数据目录不可用".into()))?;
    storage::write(&path, &storage::json_bytes(&Settings { region })?)?;
    Ok(Preference::new(region, sys_locale::get_locale().as_deref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_primary_language_not_the_territory() {
        for tag in ["zh", "zh-CN", "zh-Hant-TW", "zh-HK", "ZH_sg.UTF-8"] {
            assert_eq!(Preference::new(None, Some(tag)).effective(), Region::China);
        }
        for tag in [None, Some(""), Some("en-CN"), Some("zhx"), Some("ja-JP")] {
            assert_eq!(Preference::new(None, tag).effective(), Region::Auto);
        }
    }

    #[test]
    fn manual_choice_survives_a_language_change_and_can_be_cleared() {
        for region in [Some(Region::Auto), Some(Region::China), None] {
            let stored = storage::json_bytes(&Settings { region }).unwrap();
            let saved = parse(&stored);
            assert_eq!(saved, region);
            for (tag, system) in [("zh-CN", Region::China), ("en-US", Region::Auto)] {
                let prefs = Preference::new(saved, Some(tag));
                assert_eq!(prefs.system, system);
                assert_eq!(prefs.effective(), region.unwrap_or(system));
            }
        }
    }

    #[test]
    fn invalid_or_missing_choices_follow_the_system() {
        for raw in ["{", "{}", r#"{"region":"invalid"}"#, r#"{"region":false}"#] {
            assert_eq!(parse(raw.as_bytes()), None);
        }
    }
}
