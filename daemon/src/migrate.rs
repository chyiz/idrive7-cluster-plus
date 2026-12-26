use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

use crate::config::{
    write_file_atomic, BACKDROP_CAL_FILE_NAME, SETTINGS_FILE_NAME,
};
use crate::logger::DaemonLogger;
use crate::profiles::DRIVER_PROFILES_FILE_NAME;

pub const DEFAULT_OAP_ROOT: &str = "/var/opt/public/oap";
pub const VEHICLE_PROFILE_FILE_NAME: &str = "vehicle_profile.json";

const UNIQUE_SIGNATURE_KEYS: &[&str] = &[
    "clusterSlotMode",
    "belowSpeedLine1",
    "gearDigitX",
    "widgetOrder",
];

const COMBINED_SIGNATURE_KEYS: &[&str] = &[
    "clusterSlotMode",
    "widgetOrder",
    "belowSpeedLine1",
    "cornerLeftDisplay",
    "hudNavMode",
    "gearDigitX",
    "brakeIndicator",
    "rightWidgetMode",
    "displayTarget",
];

const MIGRATABLE_FILES: &[&str] = &[
    SETTINGS_FILE_NAME,
    DRIVER_PROFILES_FILE_NAME,
    BACKDROP_CAL_FILE_NAME,
    VEHICLE_PROFILE_FILE_NAME,
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MigrationReport {
    pub skipped_already_present: bool,
    pub source_dir: Option<PathBuf>,
    pub copied_files: Vec<String>,
}

/// Return true if a parsed `settings.json` object belongs to Cluster+.
pub fn is_cluster_plus_settings(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if UNIQUE_SIGNATURE_KEYS.iter().any(|k| obj.contains_key(*k)) {
        return true;
    }
    let matches = COMBINED_SIGNATURE_KEYS
        .iter()
        .filter(|k| obj.contains_key(**k))
        .count();
    matches >= 2
}

/// One-time first-boot migration from legacy OAP app data (`/var/opt/public/oap/oap_*/data/`)
/// into `target_data_dir` (`/var/opt/cluster-plus/data/`).
///
/// Guarantees:
/// - Never runs if `<target_data_dir>/settings.json` already exists.
/// - Never overwrites any existing file in `target_data_dir`.
/// - Never modifies or deletes source OAP files.
/// - Ignores symlinks so an untrusted OAP directory cannot trick the daemon into copying
///   unrelated system files.
pub fn migrate_from_oap_if_needed(
    target_data_dir: &Path,
    oap_root: &Path,
    logger: Option<&DaemonLogger>,
) -> MigrationReport {
    let target_settings = target_data_dir.join(SETTINGS_FILE_NAME);
    if target_settings.exists() {
        return MigrationReport {
            skipped_already_present: true,
            ..MigrationReport::default()
        };
    }

    let Some(source_data_dir) = find_cluster_plus_oap_data_dir(oap_root) else {
        return MigrationReport::default();
    };

    if let Err(err) = fs::create_dir_all(target_data_dir) {
        if let Some(log) = logger {
            log.warn(&format!(
                "migrate: failed creating {}: {err}",
                target_data_dir.display()
            ));
        }
        return MigrationReport::default();
    }

    let mut copied = Vec::new();
    for &file_name in MIGRATABLE_FILES {
        let src = source_data_dir.join(file_name);
        let dst = target_data_dir.join(file_name);
        if dst.exists() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&src) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        match fs::read(&src).and_then(|bytes| {
            write_file_atomic(&dst, &bytes).map_err(|e| std::io::Error::other(e.to_string()))
        }) {
            Ok(()) => copied.push(file_name.to_string()),
            Err(err) => {
                if let Some(log) = logger {
                    log.warn(&format!(
                        "migrate: failed copying {}: {err}",
                        src.display()
                    ));
                }
            }
        }
    }

    if let Some(log) = logger {
        if !copied.is_empty() {
            log.info(&format!(
                "migrate: imported [{}] from {} into {}",
                copied.join(", "),
                source_data_dir.display(),
                target_data_dir.display()
            ));
        }
    }

    MigrationReport {
        skipped_already_present: false,
        source_dir: Some(source_data_dir),
        copied_files: copied,
    }
}

fn find_cluster_plus_oap_data_dir(oap_root: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(oap_root).ok()?;
    let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.starts_with("oap_") {
            continue;
        }
        let data_dir = entry.path().join("data");
        let settings_path = data_dir.join(SETTINGS_FILE_NAME);
        let Ok(meta) = fs::symlink_metadata(&settings_path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&settings_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if is_cluster_plus_settings(&val) {
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            candidates.push((mtime, data_dir));
        }
    }

    // Prefer the most recently modified Cluster+ OAP directory (deterministic tiebreak by path).
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    candidates.into_iter().next().map(|(_, dir)| dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cluster_plusd_mig_{}_{}_{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn migrates_cluster_plus_and_ignores_other_oap_apps() {
        let root = temp_dir("scan");
        let oap_root = root.join("oap");
        let target = root.join("target");

        // Unrelated OAP app (e.g., localsend).
        let other_dir = oap_root.join("oap_12202").join("data");
        fs::create_dir_all(&other_dir).unwrap();
        fs::write(
            other_dir.join("settings.json"),
            r#"{"alias":"BMW-G30","debugLog":false}"#,
        )
        .unwrap();

        // Cluster+ OAP app.
        let cp_dir = oap_root.join("oap_12208").join("data");
        fs::create_dir_all(&cp_dir).unwrap();
        fs::write(
            cp_dir.join("settings.json"),
            r#"{"clusterSlotMode":"map_only","widgetOrder":"health,media,efficiency,performance"}"#,
        )
        .unwrap();
        fs::write(
            cp_dir.join("driver_profiles.json"),
            r#"{"v":1,"shared":{},"profiles":{}}"#,
        )
        .unwrap();
        fs::write(
            cp_dir.join("backdrop_calibration.json"),
            r#"{"version":2,"WING_BOTTOM_Y":598}"#,
        )
        .unwrap();
        fs::write(
            cp_dir.join("vehicle_profile.json"),
            r#"{"vehicleType":"phev"}"#,
        )
        .unwrap();

        let report = migrate_from_oap_if_needed(&target, &oap_root, None);
        assert!(!report.skipped_already_present);
        assert_eq!(report.source_dir.as_deref(), Some(cp_dir.as_path()));
        assert_eq!(report.copied_files.len(), 4);
        assert!(target.join("settings.json").exists());
        assert!(target.join("driver_profiles.json").exists());
        assert!(target.join("backdrop_calibration.json").exists());
        assert!(target.join("vehicle_profile.json").exists());

        // Second invocation must skip cleanly without clobbering modifications.
        fs::write(
            target.join("settings.json"),
            r#"{"clusterSlotMode":"off"}"#,
        )
        .unwrap();
        let report2 = migrate_from_oap_if_needed(&target, &oap_root, None);
        assert!(report2.skipped_already_present);
        assert!(report2.copied_files.is_empty());
        let preserved = fs::read_to_string(target.join("settings.json")).unwrap();
        assert!(preserved.contains("\"off\""));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn matches_legacy_combined_signature_and_never_clobbers_existing_aux_files() {
        let root = temp_dir("legacy");
        let oap_root = root.join("oap");
        let target = root.join("target");
        fs::create_dir_all(&target).unwrap();

        // Pre-existing driver_profiles.json in target must NOT be overwritten.
        fs::write(target.join("driver_profiles.json"), r#"{"v":1,"kept":true}"#).unwrap();

        let cp_dir = oap_root.join("oap_12209").join("data");
        fs::create_dir_all(&cp_dir).unwrap();
        fs::write(
            cp_dir.join("settings.json"),
            r#"{"rightWidgetMode":"media","displayTarget":"cluster"}"#,
        )
        .unwrap();
        fs::write(
            cp_dir.join("driver_profiles.json"),
            r#"{"v":1,"kept":false}"#,
        )
        .unwrap();

        let report = migrate_from_oap_if_needed(&target, &oap_root, None);
        assert_eq!(report.copied_files, vec!["settings.json"]);
        let dp = fs::read_to_string(target.join("driver_profiles.json")).unwrap();
        assert!(dp.contains("\"kept\":true"));

        let _ = fs::remove_dir_all(&root);
    }
}
