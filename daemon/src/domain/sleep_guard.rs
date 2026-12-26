//! 60-second monotonic sleep guard (`VehicleCondition` 1..3 + `Lifecycle.powerStateDetailed` `*_USER_OFF`).
//!
//! Preserves 100% parity with `vendor/mgu-kit/runtime/condition.js`, `diag.js`, and `signals.js`:
//! - `VehicleCondition` `1..=3` (`PARKEN_BN_NIO`, `PARKEN_BN_IO`, `STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG`):
//!   car is locked and left — never guessed from partial networks in strict UDS mode.
//! - `VehicleCondition` `7..=12` (`PRUEFEN_ANALYSE_DIAGNOSE` .. `FAHREN`): ignition on.
//! - `3001ms` monotonic grace when the last ignition field copy transitions to `SIGNAL_UNBEFUELLT` (`15`).
//! - `Lifecycle.powerStateDetailed` `*_USER_OFF` (`0, 7, 8, 9, 15, 34, 47, 50, 70`): head unit off.
//! - After `PARKED_GRACE_MS` (60,000 ms monotonic), `uds_parked(now_ms)` becomes `true` and holds
//!   all UDS traffic; `sleep_active(now_ms)` immediately signals the renderer to release all layers
//!   and halts UDS polling so the car sleeps with zero standby drain.

use std::collections::BTreeSet;

use crate::someip::codec::SomeipValue;

pub const PARKED_GRACE_MS: u64 = 60_000;
pub const INVALID_IGNITION_GRACE_MS: u64 = 3_001;

pub fn condition_from_name_or_num(val: &SomeipValue) -> Option<u8> {
    if let Some(n) = val.enum_value() {
        if (1..=12).contains(&n) {
            return Some(n as u8);
        }
    }
    if let Some(s) = val.enum_name().or_else(|| val.as_str()) {
        return match s.trim().to_ascii_uppercase().as_str() {
            "PARKEN_BN_NIO" => Some(1),
            "PARKEN_BN_IO" => Some(2),
            "STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG" => Some(3),
            "WOHNEN" => Some(5),
            "PRUEFEN_ANALYSE_DIAGNOSE" => Some(7),
            "FAHRBEREITSCHAFT_HERSTELLEN" => Some(8),
            "FAHREN" => Some(10),
            "FAHRBEREITSCHAFT_BEENDEN" => Some(12),
            _ => None,
        };
    }
    None
}

/// Extract BMW vehicle condition `1..=12` from `VehicleCondition` / `vehicleConditionNoCrc`.
/// When `strict` is `false`, falls back to `controlBasePartialNetworks` (`KOM_*`).
pub fn extract_vehicle_condition(v: &SomeipValue, strict: bool) -> Option<u8> {
    if let Some(st) = v.field("statusConditionVehicle") {
        if let Some(n) = condition_from_name_or_num(st) {
            return Some(n);
        }
    } else if let Some(n) = condition_from_name_or_num(v) {
        return Some(n);
    }
    if strict {
        return None;
    }
    let p = v.field("controlBasePartialNetworks")?;
    if p.enum_value() == Some(0) || p.enum_name() == Some("KEINE_KOMMUNIKATION") {
        return Some(1);
    }
    if let Some(s) = p.enum_name().or_else(|| p.as_str()) {
        let stripped = s.trim().strip_prefix("KOM_").unwrap_or(s.trim());
        return condition_from_name_or_num(&SomeipValue::String(stripped.to_string()));
    }
    condition_from_name_or_num(p)
}

pub fn is_condition_unfilled(v: &SomeipValue) -> bool {
    let raw = v.field("statusConditionVehicle").unwrap_or(v);
    raw.enum_value() == Some(15)
        || raw
            .enum_name()
            .map(|s| s.eq_ignore_ascii_case("SIGNAL_UNBEFUELLT"))
            .unwrap_or(false)
}

pub fn is_parked_condition(cond: u8) -> bool {
    (1..=3).contains(&cond)
}

/// Decode `Lifecycle.powerStateDetailed` into `Some(true)` (in use), `Some(false)` (`*_USER_OFF` /
/// sleeping), or `None` (invalid / 255).
pub fn decode_power_state_on(v: &SomeipValue) -> Option<bool> {
    let inner = v
        .field("powerStateDetailed")
        .or_else(|| v.field("value"))
        .unwrap_or(v);
    if let Some(n) = inner.enum_value() {
        if n == 255 {
            return None;
        }
        return match n {
            60 | 80 | 90 | 92 | 99 | 100 => Some(true),
            0 | 7 | 8 | 9 | 15 | 34 | 47 | 50 | 70 => Some(false),
            _ => None,
        };
    }
    let s = inner.enum_name().or_else(|| inner.as_str())?;
    match s.trim().to_ascii_uppercase().as_str() {
        "ICONIC_EXPERIENCE_MODE"
        | "FOND_LOCK"
        | "WELCOME_SCREEN"
        | "GOODBYE_SCREEN"
        | "FULL_ON_USER_ON"
        | "ENTERTAINMENT_MODE_USER_ON" => Some(true),
        "SLEEP_MODE_ALL_OFF"
        | "POWERDOWN_MODE_USER_OFF"
        | "FLASH_MODE_USER_OFF"
        | "SLEEPDELAY_MODE_USER_OFF"
        | "RESET_MODE_USER_OFF"
        | "SHUTDOWN_MODE_USER_OFF"
        | "TEMPSHUTDOWN_USER_OFF"
        | "COMMUNICATION_MODE_USER_OFF"
        | "FETRAWE_USER_OFF" => Some(false),
        other if other.ends_with("_USER_OFF") => Some(false),
        other if other.ends_with("_USER_ON") => Some(true),
        _ => None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct SleepGuard {
    car_condition: Option<u8>,
    car_locked: bool,
    hu_off: bool,
    hu_power_raw: String,

    // Strict ignition field tracking (monotonic ms)
    ignition_fields: BTreeSet<String>,
    ignition_indefinite: bool,
    ignition_grace_until_ms: Option<u64>,

    // 60-second monotonic hold timers (matching diag.js PARKED_GRACE_MS)
    parked_since_ms: Option<u64>,
    off_since_ms: Option<u64>,

    uds_held_count: u64,
    woke_edge: bool,
}

impl SleepGuard {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed a `VehicleCondition` or `vehicleConditionNoCrc` field sample.
    /// Returns `true` if the effective sleep state changed.
    pub fn feed_vehicle_condition(
        &mut self,
        field_name: &str,
        value: &SomeipValue,
        now_ms: u64,
    ) -> bool {
        let was_sleep = self.sleep_active(now_ms);
        let cond_strict = extract_vehicle_condition(value, true);
        let cond_any = cond_strict.or_else(|| extract_vehicle_condition(value, false));

        if cond_any.is_none() {
            // SIGNAL_UNBEFUELLT (15): NEVER unlock or wake UDS! Only start 3001ms ignition grace
            // when the last ignition-reporting field goes unavailable.
            if is_condition_unfilled(value) {
                self.ignition_fields.remove(field_name);
                if self.ignition_fields.is_empty() && self.ignition_indefinite {
                    self.ignition_indefinite = false;
                    self.ignition_grace_until_ms =
                        Some(now_ms.saturating_add(INVALID_IGNITION_GRACE_MS));
                }
            }
            return self.sleep_active(now_ms) != was_sleep;
        }

        let n = cond_any.unwrap();
        self.car_condition = Some(n);

        if n >= 7 {
            self.ignition_fields.insert(field_name.to_string());
            self.ignition_indefinite = true;
            self.ignition_grace_until_ms = None;
        } else {
            self.ignition_fields.clear();
            self.ignition_indefinite = false;
            self.ignition_grace_until_ms = None;
        }

        let was_locked = self.car_locked;
        let locked = is_parked_condition(n);
        self.car_locked = locked;

        // Strict UDS 60s timer uses the state field only (matching diag.js `{ strict: true }`).
        if let Some(strict_n) = cond_strict {
            if is_parked_condition(strict_n) {
                if self.parked_since_ms.is_none() {
                    self.parked_since_ms = Some(now_ms);
                }
            } else if self.parked_since_ms.is_some() {
                self.parked_since_ms = None;
                if self.off_since_ms.is_none() {
                    self.uds_held_count = 0;
                    self.woke_edge = true;
                }
            }
        }

        if was_locked && !locked {
            self.woke_edge = true;
        }

        self.sleep_active(now_ms) != was_sleep
    }

    /// Feed `Lifecycle.powerStateDetailed` (`Front` instance).
    pub fn feed_power_state(&mut self, value: &SomeipValue, now_ms: u64) -> bool {
        let was_sleep = self.sleep_active(now_ms);
        let Some(on) = decode_power_state_on(value) else {
            return false;
        };
        let raw_label = value
            .field("powerStateDetailed")
            .unwrap_or(value)
            .enum_name()
            .map(ToOwned::to_owned)
            .or_else(|| {
                value
                    .field("powerStateDetailed")
                    .unwrap_or(value)
                    .enum_value()
                    .map(|n| n.to_string())
            })
            .unwrap_or_default();
        self.hu_power_raw = raw_label;
        self.hu_off = !on;
        if !on {
            if self.off_since_ms.is_none() {
                self.off_since_ms = Some(now_ms);
            }
        } else if self.off_since_ms.is_some() {
            self.off_since_ms = None;
            if self.parked_since_ms.is_none() {
                self.uds_held_count = 0;
                self.woke_edge = true;
            }
        }
        self.sleep_active(now_ms) != was_sleep
    }

    pub fn is_ignition_active(&self, now_ms: u64) -> bool {
        if self.ignition_indefinite {
            return true;
        }
        self.ignition_grace_until_ms
            .map(|until| now_ms < until)
            .unwrap_or(false)
    }

    /// True once the car has been locked (`1..=3`) OR head-unit `*_USER_OFF` (without ignition)
    /// for at least 60 seconds monotonic (`PARKED_GRACE_MS`).
    pub fn uds_parked(&self, now_ms: u64) -> bool {
        let ignition = self.is_ignition_active(now_ms);
        let off_elapsed = self
            .off_since_ms
            .map(|since| !ignition && now_ms.saturating_sub(since) >= PARKED_GRACE_MS)
            .unwrap_or(false);
        let parked_elapsed = self
            .parked_since_ms
            .map(|since| now_ms.saturating_sub(since) >= PARKED_GRACE_MS)
            .unwrap_or(false);
        off_elapsed || parked_elapsed
    }

    /// True whenever Cluster+ must halt UDS polling and signal the renderer to release all layers.
    pub fn sleep_active(&self, now_ms: u64) -> bool {
        let hu_sleeping = self.hu_off && !self.is_ignition_active(now_ms);
        self.car_locked || hu_sleeping || self.uds_parked(now_ms)
    }

    /// Returns `true` once after the vehicle wakes from parked/sleep state (to wake silent ECUs).
    pub fn take_woke_edge(&mut self) -> bool {
        std::mem::take(&mut self.woke_edge)
    }

    pub fn note_uds_held(&mut self) {
        self.uds_held_count = self.uds_held_count.saturating_add(1);
    }

    pub fn uds_held_count(&self) -> u64 {
        self.uds_held_count
    }

    pub fn car_condition(&self) -> Option<i32> {
        self.car_condition.map(i32::from)
    }

    pub fn car_locked(&self) -> bool {
        self.car_locked
    }

    pub fn hu_off(&self) -> bool {
        self.hu_off
    }

    pub fn hu_power_raw(&self) -> &str {
        &self.hu_power_raw
    }
}
