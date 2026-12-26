use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::config::{write_file_atomic, ConfigError, Settings};
use crate::types::DriverProfileStatus;

pub const DRIVER_PROFILES_FILE_NAME: &str = "driver_profiles.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProfileError {
    NoActiveProfile,
    Io(String),
}

impl fmt::Display for ProfileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProfileError::NoActiveProfile => write!(f, "no active BMW driver profile"),
            ProfileError::Io(msg) => write!(f, "driver profile io error: {msg}"),
        }
    }
}

impl std::error::Error for ProfileError {}

impl From<ConfigError> for ProfileError {
    fn from(err: ConfigError) -> Self {
        ProfileError::Io(err.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileRecord {
    own: bool,
    values: Map<String, Value>,
    #[serde(default)]
    updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProfileStoreFile {
    v: u32,
    shared: Option<Map<String, Value>>,
    #[serde(default)]
    profiles: BTreeMap<String, ProfileRecord>,
}

impl Default for ProfileStoreFile {
    fn default() -> Self {
        Self {
            v: 1,
            shared: None,
            profiles: BTreeMap::new(),
        }
    }
}

/// Validate a BMW `SessionManager` profile identifier (`^[A-Za-z0-9][A-Za-z0-9._:@+={}-]{0,127}$`).
pub fn sanitize_profile_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphanumeric() {
        return None;
    }
    if chars.all(|c| {
        c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '@' | '+' | '=' | '{' | '}' | '-')
    }) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Per-BMW-driver-profile (key fob) settings store persisted in `<data_dir>/driver_profiles.json`.
pub struct DriverProfileStore {
    file_path: PathBuf,
    active_profile_id: Option<String>,
    data: ProfileStoreFile,
}

impl DriverProfileStore {
    pub fn load(data_dir: &Path, current_settings: &Settings) -> Self {
        let file_path = data_dir.join(DRIVER_PROFILES_FILE_NAME);
        let mut data = match fs::read_to_string(&file_path) {
            Ok(raw) => serde_json::from_str::<ProfileStoreFile>(&raw).unwrap_or_default(),
            Err(_) => ProfileStoreFile::default(),
        };
        data.v = 1;
        if data.shared.is_none() {
            data.shared = Some(current_settings.to_profile_map());
        }
        // Strip `driverProfileOwn` if an older file accidentally stored it.
        if let Some(ref mut shared) = data.shared {
            shared.remove("driverProfileOwn");
        }
        for rec in data.profiles.values_mut() {
            rec.values.remove("driverProfileOwn");
        }

        Self {
            file_path,
            active_profile_id: None,
            data,
        }
    }

    pub fn active_profile_id(&self) -> Option<&str> {
        self.active_profile_id.as_deref()
    }

    pub fn is_own_active(&self, profile_id: Option<&str>) -> bool {
        let Some(pid) = profile_id.or(self.active_profile_id.as_deref()) else {
            return false;
        };
        self.data.profiles.get(pid).is_some_and(|rec| rec.own)
    }

    pub fn status(&self) -> DriverProfileStatus {
        let id = self.active_profile_id.clone();
        let short_id = match &id {
            Some(s) if s.len() > 14 => format!("{}..", &s[..12]),
            Some(s) => s.clone(),
            None => String::new(),
        };
        DriverProfileStatus {
            own: self.is_own_active(id.as_deref()),
            profile_id: id,
            short_id,
            known_profiles: self.data.profiles.len() as u32,
        }
    }

    /// Record any non-`driverProfileOwn` settings change into either the active driver's
    /// private profile or the shared profile, and persist atomically.
    pub fn on_settings_mutated(&mut self, settings: &Settings) -> Result<(), ProfileError> {
        let plain = settings.to_profile_map();
        if let Some(pid) = self.active_profile_id.clone() {
            if let Some(rec) = self.data.profiles.get_mut(&pid) {
                if rec.own {
                    rec.values = plain;
                    rec.updated_at = now_epoch_ms();
                    return self.save();
                }
            }
        }
        self.data.shared = Some(plain);
        self.save()
    }

    /// Toggle whether the currently active BMW driver profile uses its own settings.
    /// Returns the effective `Settings` to persist and apply.
    pub fn set_own_for_current_driver(
        &mut self,
        own: bool,
        current_settings: &Settings,
    ) -> Result<Settings, ProfileError> {
        let Some(pid) = self.active_profile_id.clone() else {
            if own {
                return Err(ProfileError::NoActiveProfile);
            }
            let mut next = current_settings.clone();
            next.driver_profile_own = false;
            return Ok(next);
        };

        if own {
            if self.data.shared.is_none() {
                self.data.shared = Some(current_settings.to_profile_map());
            }
            let values = current_settings.to_profile_map();
            self.data.profiles.insert(
                pid,
                ProfileRecord {
                    own: true,
                    values: values.clone(),
                    updated_at: now_epoch_ms(),
                },
            );
            self.save()?;
            let mut next = current_settings.clone();
            next.apply_profile_map(&values, true);
            Ok(next)
        } else {
            if let Some(rec) = self.data.profiles.get_mut(&pid) {
                rec.own = false;
                rec.updated_at = now_epoch_ms();
            }
            self.save()?;
            let mut next = current_settings.clone();
            if let Some(ref shared) = self.data.shared {
                next.apply_profile_map(shared, false);
            } else {
                next.driver_profile_own = false;
            }
            Ok(next)
        }
    }

    /// Process a BMW `SessionManager` active-profile event.
    /// Returns `Some(effective_settings)` if the active profile changed and settings should reload.
    pub fn feed_profile_event(
        &mut self,
        raw_profile_id: &str,
        current_settings: &Settings,
    ) -> Result<Option<Settings>, ProfileError> {
        let Some(pid) = sanitize_profile_id(raw_profile_id) else {
            return Ok(None);
        };
        if self.active_profile_id.as_deref() == Some(pid.as_str()) {
            return Ok(None);
        }
        self.active_profile_id = Some(pid.clone());

        let mut next = current_settings.clone();
        if let Some(rec) = self.data.profiles.get(&pid) {
            if rec.own {
                next.apply_profile_map(&rec.values, true);
                return Ok(Some(next));
            }
        }
        if self.data.shared.is_none() {
            self.data.shared = Some(current_settings.to_profile_map());
            self.save()?;
        }
        if let Some(ref shared) = self.data.shared {
            next.apply_profile_map(shared, false);
        } else {
            next.driver_profile_own = false;
        }
        Ok(Some(next))
    }

    fn save(&self) -> Result<(), ProfileError> {
        let mut bytes =
            serde_json::to_vec_pretty(&self.data).map_err(|e| ProfileError::Io(e.to_string()))?;
        bytes.push(b'\n');
        write_file_atomic(&self.file_path, &bytes)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cluster_plusd_prof_{}_{}_{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn switches_between_shared_and_per_driver_profiles() {
        let dir = temp_dir("switch");
        let mut settings = Settings::default();
        let mut store = DriverProfileStore::load(&dir, &settings);

        // Enabling own without active profile must fail with NoActiveProfile.
        assert_eq!(
            store.set_own_for_current_driver(true, &settings),
            Err(ProfileError::NoActiveProfile)
        );

        // Driver A activates (shared initially).
        settings = store
            .feed_profile_event("DriverKey_A_1234567890", &settings)
            .unwrap()
            .unwrap();
        assert_eq!(store.status().short_id, "DriverKey_A_..");
        assert!(!store.status().own);

        // Driver A opts into own settings and customizes HUD theme.
        settings = store.set_own_for_current_driver(true, &settings).unwrap();
        assert!(settings.driver_profile_own);
        settings.hud_color_theme = "crimson".to_string();
        store.on_settings_mutated(&settings).unwrap();

        // Driver B activates -> inherits shared ("auto"), not Driver A's "crimson".
        settings = store
            .feed_profile_event("DriverKey_B", &settings)
            .unwrap()
            .unwrap();
        assert!(!settings.driver_profile_own);
        assert_eq!(settings.hud_color_theme, "auto");

        // Driver A returns -> restores "crimson" and persists across disk reload.
        let mut reloaded = DriverProfileStore::load(&dir, &settings);
        let restored = reloaded
            .feed_profile_event("DriverKey_A_1234567890", &settings)
            .unwrap()
            .unwrap();
        assert!(restored.driver_profile_own);
        assert_eq!(restored.hud_color_theme, "crimson");

        // Reverting Driver A back to shared restores "auto".
        let reverted = reloaded
            .set_own_for_current_driver(false, &restored)
            .unwrap();
        assert!(!reverted.driver_profile_own);
        assert_eq!(reverted.hud_color_theme, "auto");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_invalid_profile_ids() {
        assert!(sanitize_profile_id("").is_none());
        assert!(sanitize_profile_id("../etc").is_none());
        assert!(sanitize_profile_id("bad id with spaces").is_none());
        assert_eq!(
            sanitize_profile_id("  Profile_1@BMW  ").as_deref(),
            Some("Profile_1@BMW")
        );
    }
}
