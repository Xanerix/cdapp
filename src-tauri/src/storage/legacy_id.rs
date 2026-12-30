// TEMPORARY (0.1.0): migrate io.github.mistyry.cdapp -> io.github.peter2500zz.cdapp; remove in next revision.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::{CREDENTIALS_DIR, LEGACY_CREDENTIALS, LOCATION, LOCK, MARKER};

const LEGACY_ID: &str = "io.github.mistyry.cdapp";
const BACKUP_SUFFIX: &str = ".cdapp-mig-bak";

#[derive(Default, Deserialize)]
struct LegacyLocation {
    #[serde(default)]
    root: Option<PathBuf>,
}

fn has_legacy_data(dir: &Path) -> bool {
    dir.join(MARKER).is_file()
        || dir.join(LOCATION).is_file()
        || dir.join(CREDENTIALS_DIR).is_dir()
        || dir.join(LEGACY_CREDENTIALS).is_file()
}

fn custom_root(dir: &Path) -> Option<PathBuf> {
    fs::read(dir.join(LOCATION))
        .ok()
        .and_then(|b| serde_json::from_slice::<LegacyLocation>(&b).ok())
        .and_then(|loc| loc.root)
        .filter(|p| p.is_absolute())
}

fn is_locked(dir: &Path) -> bool {
    let lock_path = dir.join(LOCK);
    if !lock_path.is_file() {
        return false;
    }
    let Ok(file) = fs::OpenOptions::new().write(true).open(&lock_path) else {
        return true;
    };
    matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock))
}

fn any_locked(dir: &Path) -> bool {
    [Some(dir.to_path_buf()), custom_root(dir)]
        .into_iter()
        .flatten()
        .any(|root| is_locked(&root))
}

fn backup_path(new_dir: &Path) -> Option<PathBuf> {
    let mut name = new_dir.file_name()?.to_os_string();
    name.push(BACKUP_SUFFIX);
    Some(new_dir.with_file_name(name))
}

fn migrate_pair(old_dir: &Path, new_dir: &Path) {
    if old_dir == new_dir || !old_dir.is_dir() || !has_legacy_data(old_dir) {
        return;
    }
    if any_locked(old_dir) {
        log::warn!("旧标识目录仍在运行占用中，跳过迁移：{}", old_dir.display());
        return;
    }
    if !new_dir.exists() {
        if let Err(e) = fs::rename(old_dir, new_dir) {
            log::warn!("旧标识目录迁移失败：{e}");
        }
        return;
    }
    if any_locked(new_dir) {
        log::warn!("新标识目录正在占用中，跳过迁移：{}", new_dir.display());
        return;
    }
    let Some(bak) = backup_path(new_dir) else {
        return;
    };
    if bak.exists() && fs::remove_dir_all(&bak).is_err() {
        log::warn!("无法清理残留迁移备份，跳过迁移：{}", bak.display());
        return;
    }
    if let Err(e) = fs::rename(new_dir, &bak) {
        log::warn!("暂存新标识目录失败，跳过迁移：{e}");
        return;
    }
    match fs::rename(old_dir, new_dir) {
        Ok(()) => {
            if let Err(e) = fs::remove_dir_all(&bak) {
                log::warn!("清理迁移备份目录失败：{e}");
            }
        }
        Err(e) => {
            log::warn!("旧标识目录替换失败，正在回滚：{e}");
            if let Err(rb) = fs::rename(&bak, new_dir) {
                log::warn!("迁移回滚失败：{rb}");
            }
        }
    }
}

pub fn migrate_legacy_identifier(fixed: &Path, default_root: &Path) {
    if let Some(old_fixed) = fixed.parent().map(|p| p.join(LEGACY_ID)) {
        migrate_pair(&old_fixed, fixed);
    }
    if default_root != fixed
        && let Some(old_data) = default_root.parent().map(|p| p.join(LEGACY_ID))
    {
        migrate_pair(&old_data, default_root);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cdapp-legacy-id-{name}-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn moves_legacy_dir_into_new_dir_when_target_missing() {
        let base = temp("missing");
        let old = base.join(LEGACY_ID);
        let new = base.join("io.github.peter2500zz.cdapp");
        fs::create_dir_all(old.join(CREDENTIALS_DIR)).unwrap();
        fs::write(old.join(MARKER), r#"{"v":1}"#).unwrap();
        fs::write(old.join(CREDENTIALS_DIR).join("kook.json"), "old-cred").unwrap();

        migrate_legacy_identifier(&new, &new);

        assert!(!old.exists());
        assert_eq!(
            fs::read_to_string(new.join(CREDENTIALS_DIR).join("kook.json")).unwrap(),
            "old-cred"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn prefers_legacy_data_when_new_dir_already_exists() {
        let base = temp("prefer-old");
        let old = base.join(LEGACY_ID);
        let new = base.join("io.github.peter2500zz.cdapp");
        fs::create_dir_all(old.join(CREDENTIALS_DIR)).unwrap();
        fs::create_dir_all(new.join(CREDENTIALS_DIR)).unwrap();
        fs::write(old.join(MARKER), r#"{"v":1}"#).unwrap();
        fs::write(new.join(MARKER), r#"{"v":1}"#).unwrap();
        fs::write(old.join(CREDENTIALS_DIR).join("kook.json"), "from-old").unwrap();
        fs::write(new.join(CREDENTIALS_DIR).join("kook.json"), "from-new").unwrap();

        migrate_legacy_identifier(&new, &new);

        assert!(!old.exists());
        assert!(!backup_path(&new).unwrap().exists());
        assert_eq!(
            fs::read_to_string(new.join(CREDENTIALS_DIR).join("kook.json")).unwrap(),
            "from-old"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn skips_migration_when_custom_root_is_locked_then_migrates_after_release() {
        let base = temp("custom-lock");
        let old = base.join(LEGACY_ID);
        let new = base.join("io.github.peter2500zz.cdapp");
        let custom = base.join("custom-data");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&custom).unwrap();
        fs::write(
            old.join(LOCATION),
            serde_json::json!({ "v": 1, "root": custom }).to_string(),
        )
        .unwrap();
        let lock_file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(custom.join(LOCK))
            .unwrap();
        lock_file.try_lock().unwrap();

        migrate_legacy_identifier(&new, &new);
        assert!(old.exists());
        assert!(!new.exists());

        drop(lock_file);
        migrate_legacy_identifier(&new, &new);
        assert!(!old.exists());
        assert!(new.join(LOCATION).is_file());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn ignores_empty_legacy_dir_without_real_data() {
        let base = temp("empty");
        let old = base.join(LEGACY_ID);
        let new = base.join("io.github.peter2500zz.cdapp");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&new).unwrap();
        fs::write(new.join(MARKER), r#"{"v":1}"#).unwrap();

        migrate_legacy_identifier(&new, &new);

        assert!(old.exists());
        assert!(new.join(MARKER).is_file());
        fs::remove_dir_all(base).unwrap();
    }
}
