use md5::{Digest, Md5};
use reqwest::Method;
use reqwest::header;
use serde_json::{Value, json};

use super::{OopzApi, header_val, value_string};
use crate::error::{AppError, AppResult};
use crate::platform::types::Asset;

impl OopzApi {
    pub(crate) async fn signed_upload_url(&self, upload_type: &str, ext: &str) -> AppResult<Value> {
        let body = serde_json::to_string(&json!({
            "type": upload_type,
            "ext": ext
        }))?;
        self.send_json(Method::PUT, "/rtc/v1/cos/v1/signedUploadUrl", Some(&body))
            .await
    }

    pub(crate) async fn upload_cos_image(
        &self,
        file_name: String,
        bytes: Vec<u8>,
        progress: impl Fn(u64, u64) + Send + Sync + 'static,
    ) -> AppResult<Asset> {
        if bytes.is_empty() {
            return Err(AppError::Other("不能上传空文件".into()));
        }
        let (width, height) = image_dimensions(&bytes)
            .ok_or_else(|| AppError::Other("OOPZ 仅支持上传图片".into()))?;
        let ext = image_ext(&file_name, &bytes)
            .ok_or_else(|| AppError::Other("OOPZ 仅支持上传图片".into()))?;
        let mime = match ext.as_str() {
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            _ => "image/jpeg",
        };
        let signed = self.signed_upload_url("IMAGE", &format!(".{ext}")).await?;
        let signed_url = value_string(signed.get("signedUrl"));
        let url = value_string(signed.get("url"));
        let file_key = value_string(signed.get("file"));
        if signed_url.is_empty() || !url.starts_with("https://") || file_key.is_empty() {
            log::warn!("OOPZ 上传凭证字段不完整");
            return Err(AppError::Format("上传凭证缺少地址信息".into()));
        }
        let auth = value_string(signed.get("auth"));
        let total = u64::try_from(bytes.len()).unwrap_or(0);
        let hash = hex_md5(&bytes);
        let clean_cos_url = crate::diag::redact_url(&signed_url);
        let mut req = self
            .http
            .put(&signed_url)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, total);
        if !auth.is_empty() {
            req = req.header(header::AUTHORIZATION, header_val(&auth, "上传授权")?);
        }
        let started = std::time::Instant::now();
        let resp = req.body(bytes).send().await.map_err(|e| {
            crate::diag::log_http_transport_err(
                "oopz-cos",
                "PUT",
                &clean_cos_url,
                started.elapsed().as_millis(),
                &e,
            );
            AppError::Http(e)
        })?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            crate::diag::log_http_anomaly(
                log::Level::Warn,
                "oopz-cos",
                "PUT",
                &clean_cos_url,
                status,
                started.elapsed().as_millis(),
                "msg=COS 上传返回非成功状态",
            );
            return Err(AppError::Other(format!("上传图片失败：HTTP {status}")));
        }
        progress(total, total);
        Ok(Asset {
            url,
            width: Some(width),
            height: Some(height),
            file_key: Some(file_key),
            file_size: Some(total),
            hash: Some(hash),
            display_name: Some(file_name),
            animated: Some(ext == "gif"),
            attachment_type: Some("IMAGE".into()),
        })
    }
}

fn hex_md5(bytes: &[u8]) -> String {
    Md5::digest(bytes)
        .iter()
        .fold(String::with_capacity(32), |mut acc, b| {
            use std::fmt::Write;
            let _ = write!(acc, "{b:02x}");
            acc
        })
}

fn image_ext(file_name: &str, bytes: &[u8]) -> Option<String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("png".into());
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some("jpg".into());
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif".into());
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp".into());
    }
    if bytes.starts_with(b"BM") && bytes.len() >= 26 {
        return Some("bmp".into());
    }
    let ext = file_name.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" => Some(ext),
        _ => None,
    }
}

#[must_use]
pub(crate) fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return (w > 0 && h > 0).then_some((w, h));
    }
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
        let h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
        return (w > 0 && h > 0).then_some((w, h));
    }
    if bytes.starts_with(b"\xff\xd8") {
        let mut i = 2;
        while i + 4 <= bytes.len() {
            if bytes[i] != 0xff {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xff {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if matches!(marker, 0xd8 | 0xd9 | 0x01 | 0xd0..=0xd7) {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let len = usize::from(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
            if len < 2 || i + len > bytes.len() {
                break;
            }
            if matches!(
                marker,
                0xc0 | 0xc1
                    | 0xc2
                    | 0xc3
                    | 0xc5
                    | 0xc6
                    | 0xc7
                    | 0xc9
                    | 0xca
                    | 0xcb
                    | 0xcd
                    | 0xce
                    | 0xcf
            ) && len >= 7
            {
                let h = u32::from(u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]));
                let w = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
                return (w > 0 && h > 0).then_some((w, h));
            }
            i += len;
        }
    }
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        match &bytes[12..16] {
            b"VP8X" if bytes.len() >= 30 => {
                let w = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
                let h = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
                return Some((w, h));
            }
            b"VP8 " if bytes.len() >= 30 => {
                let w = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff);
                let h = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff);
                return (w > 0 && h > 0).then_some((w, h));
            }
            b"VP8L" if bytes.len() >= 25 => {
                let b = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
                let w = (b & 0x3fff) + 1;
                let h = ((b >> 14) & 0x3fff) + 1;
                return Some((w, h));
            }
            _ => {}
        }
    }
    if bytes.len() >= 26 && bytes.starts_with(b"BM") {
        let w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]);
        let h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).saturating_abs();
        if w > 0 && h > 0 {
            return Some((w.cast_unsigned(), h.cast_unsigned()));
        }
    }
    None
}
