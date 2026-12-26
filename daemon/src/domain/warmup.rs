//! Contextual engine oil warm-up countdown (`WARM ~4m`) and turbo cool-down timer (`COOL 45s`).
//!
//! 100% locally derived from existing telemetry (`oil_temp_c`, `coolant_temp_c`, `gearbox_oil_c`,
//! `rpm`, `torque_nm`, `boost_bar`, `speed_kmh`, `engine_on`, `vehicle_type`, and
//! `settings.cold_oil_c`) — zero additional SOME/IP or UDS traffic.

use std::collections::VecDeque;

use crate::types::WarmupCooldownSnapshot;

/// Sliding window for least-squares oil temperature slope estimation (90 seconds).
pub const SLOPE_WINDOW_MS: u64 = 90_000;
/// Minimum interval between stored oil temperature samples (2 seconds).
pub const SAMPLE_INTERVAL_MS: u64 = 2_000;
/// Maximum number of retained `(t_ms, oil_c)` samples in the sliding window.
pub const MAX_SAMPLES: usize = 64;
/// Minimum sample count and elapsed span required before emitting a numeric ETA.
pub const MIN_SLOPE_SAMPLES: usize = 4;
pub const MIN_SLOPE_SPAN_MS: u64 = 15_000;

/// Hysteresis below `cold_oil_c` required to re-arm warm-up after oil has reached operating temp.
pub const WARM_REARM_HYST_C: f32 = 4.0;
/// Minimum measurable warming rate (°C/min) required to treat the slope as converged.
pub const MIN_MEASURED_SLOPE_C_PER_MIN: f64 = 0.20;
/// Clamped bounds for physical oil heating rate (°C/min).
pub const CLAMP_MIN_SLOPE_C_PER_MIN: f64 = 0.25;
pub const CLAMP_MAX_SLOPE_C_PER_MIN: f64 = 15.0;
/// Maximum displayed warm-up ETA (60 minutes).
pub const MAX_WARM_ETA_SEC: u32 = 3_600;
/// Engine-off gap (ms) after which pre-EV oil slope samples are cleared on combustion restart.
pub const ENGINE_OFF_RESET_MS: u64 = 15_000;

/// High thermal-load thresholds while combustion engine is running.
pub const HARD_BOOST_BAR: f32 = 0.5;
pub const HARD_TORQUE_NM: f32 = 250.0;
pub const HARD_RPM: f32 = 3_500.0;

/// Thermal load budget (`0..=100%`) threshold and cooldown countdown mapping (`100% -> 90s`).
pub const COOLDOWN_ENTER_HEAT_PCT: f64 = 25.0;
pub const COOLDOWN_SEC_PER_PCT: f64 = 0.9;
pub const MAX_COOLDOWN_SEC: u32 = 90;
/// Vehicle speed thresholds for entering (< 5 km/h) and immediately clearing (> 15 km/h) cooldown.
pub const COOLDOWN_ENTER_SPEED_KMH: f32 = 5.0;
pub const COOLDOWN_CLEAR_SPEED_KMH: f32 = 15.0;

#[derive(Debug, Clone, Copy, Default)]
pub struct WarmupInput<'a> {
    pub oil_temp_c: Option<f32>,
    pub coolant_temp_c: Option<f32>,
    pub gearbox_oil_c: Option<f32>,
    pub rpm: Option<f32>,
    pub torque_nm: Option<f32>,
    pub boost_bar: Option<f32>,
    pub speed_kmh: Option<f32>,
    pub engine_on: bool,
    pub vehicle_type: &'a str,
    pub cold_oil_c: f32,
}

#[derive(Debug, Clone, Default)]
pub struct WarmupTracker {
    samples: VecDeque<(u64, f64)>,
    warm_armed: bool,
    warm_reached: bool,
    engine_off_since_ms: Option<u64>,
    turbo_heat_pct: f64,
    cooldown_active: bool,
    last_t_ms: u64,
}

impl WarmupTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Compute least-squares oil slope (°C/min) across the bounded sliding window.
    /// Returns `None` until at least `MIN_SLOPE_SAMPLES` span at least `MIN_SLOPE_SPAN_MS`.
    fn measured_oil_slope_c_per_min(&self) -> Option<f64> {
        if self.samples.len() < MIN_SLOPE_SAMPLES {
            return None;
        }
        let first_t = self.samples.front()?.0;
        let last_t = self.samples.back()?.0;
        let span_ms = last_t.saturating_sub(first_t);
        if span_ms < MIN_SLOPE_SPAN_MS {
            return None;
        }

        let n = self.samples.len() as f64;
        let mut sum_x = 0.0;
        let mut sum_y = 0.0;
        for &(t_ms, oil_c) in &self.samples {
            let x_min = (t_ms.saturating_sub(first_t)) as f64 / 60_000.0;
            sum_x += x_min;
            sum_y += oil_c;
        }
        let mx = sum_x / n;
        let my = sum_y / n;

        let mut num = 0.0;
        let mut den = 0.0;
        for &(t_ms, oil_c) in &self.samples {
            let dx = (t_ms.saturating_sub(first_t)) as f64 / 60_000.0 - mx;
            let dy = oil_c - my;
            num += dx * dy;
            den += dx * dx;
        }
        if den <= 1e-12 {
            return None;
        }
        let slope = num / den;
        slope.is_finite().then_some(slope)
    }

    /// Advance warm-up & turbo cool-down state for the current monotonic timestamp `now_ms`.
    pub fn update(&mut self, input: &WarmupInput<'_>, now_ms: u64) -> WarmupCooldownSnapshot {
        // Pure BEV never shows engine warm-up or turbo cool-down.
        if input.vehicle_type.eq_ignore_ascii_case("bev") {
            self.samples.clear();
            self.warm_armed = false;
            self.warm_reached = false;
            self.engine_off_since_ms = None;
            self.turbo_heat_pct = 0.0;
            self.cooldown_active = false;
            self.last_t_ms = now_ms;
            return WarmupCooldownSnapshot::default();
        }

        let target_oil_c = if input.cold_oil_c.is_finite() {
            input.cold_oil_c.clamp(45.0, 100.0)
        } else {
            75.0
        };

        let dt_raw_sec = if self.last_t_ms > 0 && now_ms >= self.last_t_ms {
            (now_ms - self.last_t_ms) as f64 / 1000.0
        } else {
            0.0
        };
        if self.last_t_ms > 0 && now_ms < self.last_t_ms {
            // Monotonic guard: clear stale timestamps if a test or clock resets backward.
            self.samples.clear();
        }
        self.last_t_ms = now_ms;

        let oil_opt = input
            .oil_temp_c
            .filter(|v| v.is_finite() && (-40.0..=180.0).contains(v));
        let coolant_opt = input
            .coolant_temp_c
            .filter(|v| v.is_finite() && (-40.0..=180.0).contains(v));
        let rpm = input.rpm.filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.0);
        let torque = input.torque_nm.filter(|v| v.is_finite()).unwrap_or(0.0);
        let boost = input.boost_bar.filter(|v| v.is_finite()).unwrap_or(0.0);
        let speed_opt = input.speed_kmh.filter(|v| v.is_finite() && *v >= 0.0);

        // 1. Update turbo thermal load budget (`0..=100%`).
        let hard_load = input.engine_on
            && (boost > HARD_BOOST_BAR || torque > HARD_TORQUE_NM || rpm > HARD_RPM);
        if !input.engine_on {
            if dt_raw_sec > 0.0 {
                let dt_off = dt_raw_sec.min(300.0);
                self.turbo_heat_pct = (self.turbo_heat_pct - 0.8 * dt_off).max(0.0);
            }
            self.cooldown_active = false;
        } else {
            let dt = dt_raw_sec.min(10.0);
            if dt > 0.0 {
                if hard_load {
                    let s_boost = (f64::from(boost - HARD_BOOST_BAR) / 1.0).clamp(0.0, 1.5);
                    let s_torque = (f64::from(torque - HARD_TORQUE_NM) / 200.0).clamp(0.0, 1.5);
                    let s_rpm = (f64::from(rpm - HARD_RPM) / 2_500.0).clamp(0.0, 1.5);
                    let severity = s_boost.max(s_torque).max(s_rpm);
                    let rise_per_sec = 2.0 + 3.0 * severity;
                    self.turbo_heat_pct = (self.turbo_heat_pct + rise_per_sec * dt).min(100.0);
                } else {
                    let idle_stopped = speed_opt
                        .map(|s| s < COOLDOWN_ENTER_SPEED_KMH)
                        .unwrap_or(false);
                    let decay_per_sec = if idle_stopped {
                        // Matches `COOLDOWN_SEC_PER_PCT` 1:1 so idle countdown ticks at real-time 1s/s.
                        1.0 / COOLDOWN_SEC_PER_PCT
                    } else if rpm < 2_600.0 && torque < 180.0 && boost < 0.25 {
                        // Gentle driving with airflow cools slightly faster than static idle.
                        1.25
                    } else {
                        // Moderate load cools slowly.
                        0.35
                    };
                    self.turbo_heat_pct = (self.turbo_heat_pct - decay_per_sec * dt).max(0.0);
                }
            }
            if hard_load {
                self.cooldown_active = false;
            }
        }

        // 2. Track engine-off gaps & oil warm-up hysteresis.
        if !input.engine_on {
            self.engine_off_since_ms.get_or_insert(now_ms);
        } else if let Some(off_since) = self.engine_off_since_ms.take() {
            if now_ms.saturating_sub(off_since) >= ENGINE_OFF_RESET_MS {
                self.samples.clear();
            }
        }

        if let Some(oil) = oil_opt {
            if oil >= target_oil_c {
                self.warm_armed = false;
                self.warm_reached = true;
            } else if oil < target_oil_c - WARM_REARM_HYST_C {
                self.warm_armed = true;
                self.warm_reached = false;
            } else if !self.warm_reached {
                self.warm_armed = true;
            }

            if input.engine_on {
                let stale_gap = self
                    .samples
                    .back()
                    .map(|&(t, _)| now_ms.saturating_sub(t) > 120_000)
                    .unwrap_or(false);
                if stale_gap {
                    self.samples.clear();
                }
                let should_push = self
                    .samples
                    .back()
                    .map(|&(t, _)| now_ms.saturating_sub(t) >= SAMPLE_INTERVAL_MS)
                    .unwrap_or(true);
                if should_push {
                    self.samples.push_back((now_ms, f64::from(oil)));
                }
                let cutoff = now_ms.saturating_sub(SLOPE_WINDOW_MS);
                while self
                    .samples
                    .front()
                    .map(|&(t, _)| t < cutoff)
                    .unwrap_or(false)
                {
                    self.samples.pop_front();
                }
                while self.samples.len() > MAX_SAMPLES {
                    self.samples.pop_front();
                }
            }
        }

        let heat_pct_out = ((self.turbo_heat_pct * 10.0).round() / 10.0) as f32;

        // 3. Emit `"warming"` phase when engine is running and oil is cold (with hysteresis).
        if input.engine_on && self.warm_armed {
            if let Some(oil) = oil_opt {
                self.cooldown_active = false;
                let measured = self.measured_oil_slope_c_per_min();
                let (eta_sec, label, slope_out) = match measured {
                    Some(raw_slope) if raw_slope >= MIN_MEASURED_SLOPE_C_PER_MIN => {
                        let slope = raw_slope
                            .clamp(CLAMP_MIN_SLOPE_C_PER_MIN, CLAMP_MAX_SLOPE_C_PER_MIN);
                        let delta_c = (f64::from(target_oil_c) - f64::from(oil)).max(0.0);
                        let eta = ((delta_c / slope) * 60.0)
                            .round()
                            .clamp(1.0, f64::from(MAX_WARM_ETA_SEC))
                            as u32;
                        let lbl = if eta < 60 {
                            "WARM <1m".to_string()
                        } else {
                            let mins = ((eta + 30) / 60).max(1);
                            format!("WARM ~{mins}m")
                        };
                        let rounded_slope = ((slope * 10.0).round() / 10.0) as f32;
                        (Some(eta), lbl, Some(rounded_slope))
                    }
                    _ => (None, "WARM".to_string(), None),
                };
                return WarmupCooldownSnapshot {
                    phase: "warming".to_string(),
                    eta_sec,
                    label,
                    oil_slope_c_per_min: slope_out,
                    target_oil_c,
                    turbo_heat_pct: heat_pct_out,
                };
            }
        }

        // 4. Evaluate `"cooldown"` phase (only with engine running, warm oil, elevated heat, and stopped/idle).
        let warm_oil = oil_opt
            .map(|o| o >= target_oil_c - WARM_REARM_HYST_C)
            .unwrap_or_else(|| coolant_opt.map(|c| c >= 80.0).unwrap_or(false));
        let moving_fast = speed_opt
            .map(|s| s > COOLDOWN_CLEAR_SPEED_KMH)
            .unwrap_or(false);
        let at_stop = speed_opt
            .map(|s| s < COOLDOWN_ENTER_SPEED_KMH)
            .unwrap_or(false);

        if !input.engine_on || hard_load || moving_fast || !warm_oil || self.turbo_heat_pct <= 0.5 {
            if self.cooldown_active && self.turbo_heat_pct <= 0.5 {
                self.turbo_heat_pct = 0.0;
            }
            self.cooldown_active = false;
        } else if !self.cooldown_active && at_stop && self.turbo_heat_pct > COOLDOWN_ENTER_HEAT_PCT
        {
            self.cooldown_active = true;
        }

        if self.cooldown_active {
            let rem_sec = (self.turbo_heat_pct * COOLDOWN_SEC_PER_PCT)
                .ceil()
                .clamp(0.0, f64::from(MAX_COOLDOWN_SEC)) as u32;
            if rem_sec > 0 {
                return WarmupCooldownSnapshot {
                    phase: "cooldown".to_string(),
                    eta_sec: Some(rem_sec),
                    label: format!("COOL {rem_sec}s"),
                    oil_slope_c_per_min: None,
                    target_oil_c,
                    turbo_heat_pct: heat_pct_out,
                };
            }
            self.cooldown_active = false;
            self.turbo_heat_pct = 0.0;
        }

        // 5. Hidden (`"off"`) once warm and cooled, or when engine is off.
        WarmupCooldownSnapshot {
            phase: "off".to_string(),
            eta_sec: None,
            label: String::new(),
            oil_slope_c_per_min: None,
            target_oil_c,
            turbo_heat_pct: ((self.turbo_heat_pct * 10.0).round() / 10.0) as f32,
        }
    }
}
