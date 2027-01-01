use std::fmt;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::api::{DEFAULT_HOST, OopzApi, OopzProfile, allowed_host};
use crate::diag::Operation;
use crate::error::{AppError, AppResult};

const REFRESH_WINDOW_SECS: u64 = 3 * 24 * 60 * 60;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OopzCredential {
    pub uid: String,
    pub signature: String,
    pub device_id: String,
    pub signature_near_expired: String,
    pub api_host: String,
}

impl Default for OopzCredential {
    fn default() -> Self {
        Self {
            uid: String::new(),
            signature: String::new(),
            device_id: String::new(),
            signature_near_expired: String::new(),
            api_host: DEFAULT_HOST.to_owned(),
        }
    }
}

impl fmt::Debug for OopzCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OopzCredential")
            .field("uid", &self.uid)
            .field(
                "signature",
                if self.signature.is_empty() {
                    &""
                } else {
                    &"[REDACTED]"
                },
            )
            .field("device_id", &self.device_id)
            .field("signature_near_expired", &self.signature_near_expired)
            .field("api_host", &self.api_host)
            .finish()
    }
}

#[derive(Clone, Debug)]
pub struct OopzSession {
    pub cred: OopzCredential,
}

fn path() -> AppResult<PathBuf> {
    #[cfg(test)]
    if let Some(p) = tests::PATH.get() {
        return Ok(p.clone());
    }
    crate::storage::credentials_file(crate::platform::Platform::Oopz)
        .ok_or_else(|| AppError::Other("凭据存储未初始化".into()))
}

pub(crate) fn load() -> AppResult<Option<OopzCredential>> {
    Ok(
        crate::storage::read_credentials::<OopzCredential>(&path()?, "OOPZ 凭据")?
            .filter(|c| !c.uid.is_empty() && !c.signature.is_empty() && !c.device_id.is_empty())
            .map(|mut c| {
                if allowed_host(&c.api_host).is_none() {
                    DEFAULT_HOST.clone_into(&mut c.api_host);
                }
                c
            }),
    )
}

pub(crate) fn save(cred: &OopzCredential) -> AppResult<()> {
    let bytes = crate::storage::json_bytes(cred)?;
    crate::storage::write_raw(&path()?, &bytes, true)?;
    Ok(())
}

pub(crate) fn clear() -> AppResult<()> {
    crate::storage::remove_raw(&path()?)?;
    Ok(())
}

pub(crate) fn jwt_exp(token: &str) -> Option<u64> {
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let payload = parts.next()?;
    let _sig = parts.next()?;
    if parts.next().is_some() || payload.is_empty() {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    let exp = value.get("exp")?;
    if let Some(n) = exp.as_u64() {
        return Some(n);
    }
    exp.as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            {
                n as u64
            }
        })
}

#[must_use]
pub(crate) fn should_refresh(cred: &OopzCredential, now_secs: u64) -> bool {
    if let Ok(near) = cred.signature_near_expired.trim().parse::<u64>()
        && near > 0
        && now_secs >= near
    {
        return true;
    }
    if let Some(exp) = jwt_exp(&cred.signature)
        && exp.saturating_sub(now_secs) < REFRESH_WINDOW_SECS
    {
        return true;
    }
    false
}

pub(crate) struct RestoreOutcome {
    pub(crate) refreshed: Option<OopzCredential>,
    pub(crate) result: AppResult<(OopzCredential, OopzProfile)>,
}

pub(crate) async fn restore(cred: OopzCredential, op: &mut Operation) -> RestoreOutcome {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let host = allowed_host(&cred.api_host).unwrap_or(DEFAULT_HOST);
    restore_with_host(&cred, now_secs, op, |c| {
        OopzApi::with_auth(
            host,
            c.uid.clone(),
            c.signature.clone(),
            c.device_id.clone(),
        )
    })
    .await
}

async fn restore_with_host<F>(
    cred: &OopzCredential,
    now_secs: u64,
    op: &mut Operation,
    make_api: F,
) -> RestoreOutcome
where
    F: Fn(&OopzCredential) -> AppResult<OopzApi>,
{
    let mut updated = cred.clone();
    let mut refreshed = None;
    if should_refresh(&updated, now_secs) {
        op.step("凭据临近或已过期，申请续期");
        let api = match make_api(&updated) {
            Ok(a) => a,
            Err(e) => {
                return RestoreOutcome {
                    refreshed: None,
                    result: Err(e),
                };
            }
        };
        let fresh = match api.auto_login().await {
            Ok(f) => f,
            Err(e) => {
                return RestoreOutcome {
                    refreshed: None,
                    result: Err(e),
                };
            }
        };
        updated.uid = fresh.uid;
        updated.signature = fresh.signature;
        updated.signature_near_expired = fresh.signature_near_expired;
        refreshed = Some(updated.clone());
    }

    let api = match make_api(&updated) {
        Ok(a) => a,
        Err(e) => {
            return RestoreOutcome {
                refreshed,
                result: Err(e),
            };
        }
    };
    match verify_session(&api, &updated.uid, op).await {
        Ok(profile) => RestoreOutcome {
            refreshed,
            result: Ok((updated, profile)),
        },
        Err(AppError::Unauthorized(_)) if refreshed.is_none() => {
            op.step("校验被拒，申请续期");
            let fresh = match api.auto_login().await {
                Ok(f) => f,
                Err(e) => {
                    return RestoreOutcome {
                        refreshed: None,
                        result: Err(e),
                    };
                }
            };
            updated.uid = fresh.uid;
            updated.signature = fresh.signature;
            updated.signature_near_expired = fresh.signature_near_expired;
            let refreshed = Some(updated.clone());
            let fresh_api = match make_api(&updated) {
                Ok(a) => a,
                Err(e) => {
                    return RestoreOutcome {
                        refreshed,
                        result: Err(e),
                    };
                }
            };
            match verify_session(&fresh_api, &updated.uid, op).await {
                Ok(profile) => RestoreOutcome {
                    refreshed,
                    result: Ok((updated, profile)),
                },
                Err(AppError::Unauthorized(m)) => RestoreOutcome {
                    refreshed: None,
                    result: Err(AppError::Unauthorized(m)),
                },
                Err(e) => RestoreOutcome {
                    refreshed,
                    result: Err(e),
                },
            }
        }
        Err(AppError::Unauthorized(m)) => RestoreOutcome {
            refreshed: None,
            result: Err(AppError::Unauthorized(m)),
        },
        Err(e) => RestoreOutcome {
            refreshed,
            result: Err(e),
        },
    }
}

async fn verify_session(api: &OopzApi, uid: &str, op: &mut Operation) -> AppResult<OopzProfile> {
    op.step("获取个人资料");
    let profile = api.self_detail(uid).await?;
    op.step("校验登录状态");
    api.login_check().await?;
    Ok(profile)
}

#[cfg(test)]
mod tests;
