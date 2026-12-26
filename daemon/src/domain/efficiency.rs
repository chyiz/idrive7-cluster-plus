//! Efficiency & trip trackers:
//! - Instantaneous EV (km/kWh) & Fuel (L/100km) with CDS2 16-bit injection counter auto-calibration & DFCO
//! - `FastKw` 3-parameter RLS needle interpolator
//! - `ResetLogic3` / `ResetLogic` / `ConsumptionHistory3` trip bucket decoder
//! - "Why ICE Started" reason decoder (`Efficiencytainment.statusReasonPowerUpCombustionEngine`)
//! - Decoupled coasting / sailing decoder (`Efficiencytainment.statusPowerTrainSailing`)
//! - Session `RegenTracker` (`regen / (regen + friction)` %)

use std::collections::VecDeque;

use crate::domain::units::{KM_PER_MI, UK_MPG_FACTOR, US_MPG_FACTOR};
use crate::someip::codec::SomeipValue;
use crate::types::{EfficiencySnapshot, ResolvedUnits};

#[derive(Debug, Clone, Default)]
pub struct EfficiencySample {
    pub speed_kmh: f64,
    pub rpm: f64,
    pub engine_on: bool,
    pub hv_kw: Option<f64>,
    pub dme_fuel_lh: Option<f64>,
    pub inj_volume_raw: Option<u32>,
    pub bc_fuel_l_per_100km: Option<f64>,
}

/// 1:1 port of `apps/cluster_metrics/efficiency.js`.
#[derive(Debug, Clone)]
pub struct EfficiencyTracker {
    last_t_ms: u64,
    last_inj_raw: Option<u32>,
    last_inj_change_ms: u64,
    inj_acc_counts: f64,
    inj_acc_dt_s: f64,
    inj_flow_ul_per_sec: Option<f64>,
    inj_rate_ms: u64,
    ul_per_count: f64,
    inj_calibrated: bool,
    last_bc_l100: Option<f64>,
    is_dfco: bool,
}

impl Default for EfficiencyTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl EfficiencyTracker {
    pub fn new() -> Self {
        Self {
            last_t_ms: 0,
            last_inj_raw: None,
            last_inj_change_ms: 0,
            inj_acc_counts: 0.0,
            inj_acc_dt_s: 0.0,
            inj_flow_ul_per_sec: None,
            inj_rate_ms: 0,
            ul_per_count: 1.0,
            inj_calibrated: false,
            last_bc_l100: None,
            is_dfco: false,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    pub fn is_calibrated(&self) -> bool {
        self.inj_calibrated
    }

    pub fn ul_per_count(&self) -> f64 {
        self.ul_per_count
    }

    fn update_injection_flow(
        &mut self,
        inj_raw: Option<u32>,
        now_ms: u64,
        dme_fuel_lh: Option<f64>,
        rpm: f64,
    ) {
        if let Some(raw) = inj_raw.filter(|&r| r < 65535) {
            if let Some(prev) = self.last_inj_raw {
                if self.last_inj_change_ms > 0 && now_ms >= self.last_inj_change_ms {
                    let dt_s = (now_ms - self.last_inj_change_ms) as f64 / 1000.0;
                    if dt_s > 5.0 {
                        self.inj_acc_counts = 0.0;
                        self.inj_acc_dt_s = 0.0;
                        self.last_inj_raw = Some(raw);
                        self.last_inj_change_ms = now_ms;
                    } else if raw != prev && dt_s >= 0.02 {
                        let delta = if raw >= prev {
                            raw - prev
                        } else {
                            (raw + 65536) - prev
                        };
                        if delta > 0 && delta < 40_000 {
                            self.inj_acc_counts += f64::from(delta);
                            self.inj_acc_dt_s += dt_s;
                            if self.inj_acc_dt_s >= 0.20 {
                                self.inj_flow_ul_per_sec =
                                    Some(self.inj_acc_counts / self.inj_acc_dt_s);
                                self.inj_rate_ms = now_ms;
                                self.inj_acc_counts = 0.0;
                                self.inj_acc_dt_s = 0.0;
                            }
                        }
                        self.last_inj_raw = Some(raw);
                        self.last_inj_change_ms = now_ms;
                    } else if dt_s >= 0.9 && raw == prev {
                        self.inj_flow_ul_per_sec = Some(0.0);
                        self.inj_rate_ms = now_ms;
                        self.inj_acc_counts = 0.0;
                        self.inj_acc_dt_s = 0.0;
                        self.last_inj_change_ms = now_ms;
                    }
                } else {
                    self.last_inj_raw = Some(raw);
                    self.last_inj_change_ms = now_ms;
                }
            } else {
                self.last_inj_raw = Some(raw);
                self.last_inj_change_ms = now_ms;
            }
        }

        if let (Some(dme_lh), Some(flow)) = (dme_fuel_lh, self.inj_flow_ul_per_sec) {
            if dme_lh.is_finite()
                && dme_lh > 0.3
                && flow > 5.0
                && now_ms.saturating_sub(self.inj_rate_ms) <= 2000
                && rpm > 500.0
            {
                let target_ul_per_sec = (dme_lh * 1e6) / 3600.0;
                let est = (target_ul_per_sec / flow).clamp(0.02, 50.0);
                self.ul_per_count = if self.inj_calibrated {
                    self.ul_per_count * 0.75 + est * 0.25
                } else {
                    est
                };
                self.inj_calibrated = true;
            }
        }
    }

    pub fn update(&mut self, sample: &EfficiencySample, now_ms: u64) -> EfficiencySnapshot {
        self.last_t_ms = now_ms;
        let speed_kmh = if sample.speed_kmh.is_finite() {
            sample.speed_kmh.max(0.0)
        } else {
            0.0
        };
        let rpm = if sample.rpm.is_finite() {
            sample.rpm.max(0.0)
        } else {
            0.0
        };
        let engine_on = sample.engine_on;
        let hv_kw = sample.hv_kw.filter(|v| v.is_finite());
        let dme_lh = sample.dme_fuel_lh.filter(|v| v.is_finite());
        if let Some(bc) = sample
            .bc_fuel_l_per_100km
            .filter(|v| v.is_finite() && *v > 0.0)
        {
            self.last_bc_l100 = Some(bc);
        }

        self.update_injection_flow(sample.inj_volume_raw, now_ms, dme_lh, rpm);

        let inj_fresh =
            self.inj_flow_ul_per_sec.is_some() && now_ms.saturating_sub(self.inj_rate_ms) <= 1800;
        let l_per_hour = if !engine_on || rpm < 250.0 {
            Some(0.0)
        } else if self.inj_calibrated && inj_fresh {
            Some(
                ((self.inj_flow_ul_per_sec.unwrap_or(0.0) * self.ul_per_count * 3600.0) / 1e6)
                    .max(0.0),
            )
        } else if let Some(dme) = dme_lh {
            Some(dme.max(0.0))
        } else if inj_fresh {
            Some(
                ((self.inj_flow_ul_per_sec.unwrap_or(0.0) * self.ul_per_count * 3600.0) / 1e6)
                    .max(0.0),
            )
        } else if let Some(bc) = self.last_bc_l100 {
            if speed_kmh > 3.0 {
                Some((bc * speed_kmh) / 100.0)
            } else {
                None
            }
        } else {
            None
        };

        let mut ev_km_per_kwh = None;
        let mut is_ev_regen = false;
        if !engine_on && speed_kmh > 1.5 {
            if let Some(kw) = hv_kw {
                if kw <= 0.1 {
                    is_ev_regen = true;
                    ev_km_per_kwh = Some(999.0_f32);
                } else {
                    ev_km_per_kwh = Some((speed_kmh / kw).clamp(0.2, 999.0) as f32);
                }
            }
        }

        self.is_dfco =
            engine_on && speed_kmh > 20.0 && l_per_hour.map(|lh| lh < 0.15).unwrap_or(false);

        let mut fuel_l_per_100km = None;
        if engine_on && speed_kmh > 1.5 {
            if let Some(lh) = l_per_hour {
                let inst = ((lh / speed_kmh) * 100.0).clamp(0.0, 99.9);
                fuel_l_per_100km = Some(inst.clamp(0.5, 99.9) as f32);
            } else if let Some(bc) = self.last_bc_l100 {
                fuel_l_per_100km = Some(bc.clamp(0.5, 99.9) as f32);
            }
        }

        EfficiencySnapshot {
            ev_km_per_kwh,
            fuel_l_per_100km,
            l_per_hour: l_per_hour.map(|v| v as f32),
            is_dfco: self.is_dfco,
            is_ev_regen,
        }
    }
}

/// Real-time HV battery kW RLS interpolator against `Efficiencytainment2.statusPowerRelativHybrid`.
#[derive(Debug, Clone)]
pub struct FastKw {
    hist: VecDeque<(u64, f64, f64)>,
    theta: [f64; 3],
    p_mat: [[f64; 3]; 3],
    n: u32,
}

impl Default for FastKw {
    fn default() -> Self {
        Self::new()
    }
}

impl FastKw {
    pub fn new() -> Self {
        Self {
            hist: VecDeque::new(),
            theta: [0.85, 0.55, 0.6],
            p_mat: [[4.0, 0.0, 0.0], [0.0, 4.0, 0.0], [0.0, 0.0, 4.0]],
            n: 0,
        }
    }

    pub fn needle(&mut self, drive: f64, recup: f64, t_ms: u64) {
        let d = if drive.is_finite() && (0.0..=250.0).contains(&drive) {
            drive
        } else {
            0.0
        };
        let r = if recup.is_finite() && (0.0..=250.0).contains(&recup) {
            recup
        } else {
            0.0
        };
        self.hist.push_back((t_ms, d, r));
        while self.hist.len() > 2 && t_ms.saturating_sub(self.hist[0].0) > 4500 {
            self.hist.pop_front();
        }
    }

    fn at(&self, t_ms: u64) -> Option<(u64, f64, f64)> {
        let mut best = None;
        for &entry in &self.hist {
            if entry.0 <= t_ms {
                best = Some(entry);
            } else {
                break;
            }
        }
        best.filter(|e| t_ms.saturating_sub(e.0) < 2000)
    }

    pub fn reading(&mut self, kw: f64, t_ms: u64) {
        if !kw.is_finite() {
            return;
        }
        let Some(h) = self.at(t_ms.saturating_sub(220)) else {
            return;
        };
        let x = [h.1, -h.2, 1.0];
        let mut px = [0.0; 3];
        for (px_r, p_row) in px.iter_mut().zip(self.p_mat.iter()) {
            *px_r = p_row[0] * x[0] + p_row[1] * x[1] + p_row[2] * x[2];
        }
        let forget = 0.97;
        let den = forget + x[0] * px[0] + x[1] * px[1] + x[2] * px[2];
        let k = [px[0] / den, px[1] / den, px[2] / den];
        let pred = self.theta[0] * x[0] + self.theta[1] * x[1] + self.theta[2] * x[2];
        let err = kw - pred;
        for (th, ki) in self.theta.iter_mut().zip(k.iter()) {
            *th += ki * err;
        }
        for (p_row, &kr) in self.p_mat.iter_mut().zip(k.iter()) {
            for (cell, &pxc) in p_row.iter_mut().zip(px.iter()) {
                *cell = (*cell - kr * pxc) / forget;
            }
        }
        self.theta[0] = self.theta[0].max(0.05);
        self.theta[1] = self.theta[1].max(0.05);
        self.n = self.n.saturating_add(1);
    }

    pub fn now(&self, t_ms: u64) -> Option<f64> {
        if self.n < 3 {
            return None;
        }
        let h = self.hist.back()?;
        if t_ms.saturating_sub(h.0) > 2000 {
            return None;
        }
        Some(self.theta[0] * h.1 - self.theta[1] * h.2 + self.theta[2])
    }
}

/// Session Regen Recovery % = EV Regen / (EV Regen + Hydraulic Friction).
#[derive(Debug, Clone, Default)]
pub struct RegenTracker {
    pub regen_kj: f64,
    pub friction_kj: f64,
    last_ms: u64,
    parked_since_ms: Option<u64>,
}

impl RegenTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        self.regen_kj = 0.0;
        self.friction_kj = 0.0;
        self.last_ms = 0;
        self.parked_since_ms = None;
    }

    pub fn update(
        &mut self,
        hv_kw: Option<f64>,
        friction_kw: f64,
        speed_kmh: Option<f64>,
        stage: Option<&str>,
        now_ms: u64,
    ) -> Option<f32> {
        if stage == Some("P") {
            match self.parked_since_ms {
                None => self.parked_since_ms = Some(now_ms),
                Some(since) if now_ms.saturating_sub(since) > 600_000 => self.reset(),
                _ => {}
            }
            self.last_ms = now_ms;
            return self.pct();
        }
        self.parked_since_ms = None;
        if self.last_ms > 0 && now_ms > self.last_ms {
            let dt = ((now_ms - self.last_ms) as f64 / 1000.0).min(3.0);
            let moving = speed_kmh.map(|s| s.is_finite() && s > 3.0).unwrap_or(false);
            if moving && dt > 0.0 {
                if let Some(kw) = hv_kw.filter(|v| v.is_finite() && *v < -0.5) {
                    self.regen_kj += kw.abs() * dt;
                }
                if friction_kw.is_finite() && friction_kw > 0.2 {
                    self.friction_kj += friction_kw * dt;
                }
            }
        }
        self.last_ms = now_ms;
        self.pct()
    }

    pub fn pct(&self) -> Option<f32> {
        let tot = self.regen_kj + self.friction_kj;
        if tot < 15.0 {
            return None;
        }
        Some(((self.regen_kj / tot) * 100.0).round().clamp(0.0, 100.0) as f32)
    }
}

/// Decode BMW `Efficiencytainment.statusReasonPowerUpCombustionEngine` ("Why ICE Started").
pub fn decode_ice_start_reason(v: &SomeipValue) -> Option<String> {
    let raw = v
        .field("displaySwitchOffPreventionCombustionEngineReason")
        .unwrap_or(v);
    if let Some(n) = raw.enum_value() {
        if !(0..250).contains(&n) {
            return None;
        }
        let code = match n {
            0 => "NONE",
            1 => "DRIVER",
            2 => "HVAC",
            3 => "LOW_SOC",
            4 => "COLD_ENG",
            5 => "HOT_ENG",
            6 => "COLD_HV",
            7 => "HOT_HV",
            8 => "SYSTEM",
            9 => "COLD_AMB",
            10 => "HOT_AMB",
            11 => "TRAFFIC",
            12 => "LEAD_CAR",
            19 => "ON_RAMP",
            other => return Some(format!("CODE_{other}")),
        };
        return Some(code.to_string());
    }
    let s = raw.enum_name().or_else(|| raw.as_str())?.trim();
    if let Ok(n) = s.parse::<i64>() {
        return decode_ice_start_reason(&SomeipValue::U8(n.clamp(0, 255) as u8));
    }
    let u = s.to_ascii_uppercase();
    if u.contains("UNGUELTIG") || u.contains("UNBEFUELLT") || u.contains("INVALID") {
        return None;
    }
    if u == "KEIN_ENGOFFPROHIBITOR" {
        return Some("NONE".to_string());
    }
    if u.contains("BATTERIELADEZUSTAND") {
        return Some("LOW_SOC".to_string());
    }
    if u.contains("FAHRER_ERZWUNGEN") {
        return Some("DRIVER".to_string());
    }
    if u.contains("KOMFORTANFORDERUNG") {
        return Some("HVAC".to_string());
    }
    if u.contains("NIEDRIGER_MOTORTEMPERATUR") {
        return Some("COLD_ENG".to_string());
    }
    if u.contains("GERINGER_TEMPERATUR_HOCHVOLT") {
        return Some("COLD_HV".to_string());
    }
    if u.contains("SYSTEMBEDINGT") {
        return Some("SYSTEM".to_string());
    }
    Some(u)
}

/// Decode BMW `Efficiencytainment.statusPowerTrainSailing` (decoupled coasting).
pub fn decode_sailing_state(v: &SomeipValue) -> Option<bool> {
    let raw = v.field("statusSailingDrive").unwrap_or(v);
    if let Some(n) = raw.enum_value() {
        return match n {
            2 | 3 | 5 => Some(true),
            0 | 1 | 4 => Some(false),
            _ => None,
        };
    }
    let u = raw
        .enum_name()
        .or_else(|| raw.as_str())?
        .trim()
        .to_ascii_uppercase();
    match u.as_str() {
        "SEGELN_AKTIV" | "GEBREMSTES_SEGELN" | "UEBERGANG_IN_SEGELN" => Some(true),
        "SEGELN_NICHT_MOEGLICH" | "SEGELN_MOEGLICH_PASSIV" | "UEBERGANG_AUS_SEGELN" => Some(false),
        _ => None,
    }
}

/// Convert raw BMW BC fuel consumption reading + unit enum into canonical L/100km.
pub fn bc_to_l100(raw_val: f64, unit_val: Option<&SomeipValue>) -> Option<f64> {
    if !raw_val.is_finite() || raw_val <= 0.0 || raw_val >= 6553.0 {
        return None;
    }
    if let Some(u) = unit_val {
        if let Some(n) = u.enum_value() {
            return match n {
                7 => None,
                3 => Some(US_MPG_FACTOR / raw_val),
                2 => Some(UK_MPG_FACTOR / raw_val),
                4 => Some(100.0 / raw_val),
                _ => Some(raw_val),
            };
        }
        if let Some(s) = u.enum_name().or_else(|| u.as_str()) {
            let up = s.to_ascii_uppercase();
            if up.contains("UNGUELTIG") || up.contains("UNBEFUELLT") || up.contains("INVALID") {
                return None;
            }
            if up.contains("MPG") && up.contains("US") || up.contains("CONSUMPTION_US") {
                return Some(US_MPG_FACTOR / raw_val);
            }
            if up.contains("MPG") && up.contains("UK") || up.contains("CONSUMPTION_UK") {
                return Some(UK_MPG_FACTOR / raw_val);
            }
            if up.contains("KM_L") || up.contains("KM_S_L") || up.contains("CONSUMPTION_KML") {
                return Some(100.0 / raw_val);
            }
        }
    }
    Some(raw_val)
}

fn resolve_ev_unit_kind(unit_val: Option<&SomeipValue>, is_reset_logic: bool) -> Option<&'static str> {
    let u = unit_val?;
    if let Some(s) = u.enum_name().or_else(|| u.as_str()) {
        let up = s.trim().to_ascii_uppercase();
        if up.is_empty()
            || up.contains("UNGUELTIG")
            || up.contains("UNBEFUELLT")
            || up.contains("INVALID")
            || up.contains("DEFAULT")
        {
            return None;
        }
        if up.contains("KWH") && up.contains("100MI") {
            return Some("kwh_100mi");
        }
        if up.contains("WH") && up.contains("MI") {
            return Some("wh_mi");
        }
        if (up.contains("WH") && up.contains("KM")) || up == "WH" {
            return Some("wh_km");
        }
        if (up.contains("MI") && up.contains("KWH")) || up == "MI" {
            return Some("mi_kwh");
        }
        if (up.contains("KM") && up.contains("KWH")) || up == "KM" {
            return Some("km_kwh");
        }
        if (up.contains("KWH") && up.contains("100KM")) || up == "KWH" {
            return Some("kwh_100km");
        }
    }
    if let Some(n) = u.enum_value() {
        return match (n, is_reset_logic) {
            (1, _) => Some("kwh_100km"),
            (2, _) => Some("mi_kwh"),
            (3, _) => Some("km_kwh"),
            (4, _) => Some("wh_km"),
            (5, true) => Some("kwh_100mi"),
            (6, true) => Some("wh_mi"),
            (5, false) => Some("wh_mi"),
            (6, false) => Some("kwh_100mi"),
            _ => None,
        };
    }
    None
}

/// Convert BMW onboard-computer electric consumption into canonical km/kWh.
pub fn bc_ev_to_km_per_kwh(
    raw_int: f64,
    unit_val: Option<&SomeipValue>,
    comma_pos: Option<&SomeipValue>,
    is_reset_logic: bool,
    fallback_ev_unit: &str,
) -> Option<f64> {
    if !raw_int.is_finite() || raw_int <= 0.0 {
        return None;
    }
    if (4093.0..=4095.0).contains(&raw_int)
        || raw_int >= (0xFFFF_FFF0u32 as f64)
        || (65530.0..=65535.0).contains(&raw_int)
    {
        return None;
    }

    let kind = resolve_ev_unit_kind(unit_val, is_reset_logic).unwrap_or(match fallback_ev_unit {
        "mi_kwh" => "mi_kwh",
        "wh_mi" => "wh_mi",
        "km_kwh" => "km_kwh",
        _ => "kwh_100km",
    });

    let cp_num = comma_pos.and_then(SomeipValue::enum_value);
    let cp_name = comma_pos.and_then(SomeipValue::enum_name);
    let mut div = 10.0;
    if cp_num == Some(0) || cp_name == Some("KEIN_KOMMA") {
        div = 1.0;
    } else if cp_num == Some(1) || cp_name == Some("KOMMAPOS_AUF_POS_1") {
        div = 10.0;
    } else if cp_num == Some(2) || cp_name == Some("KOMMAPOS_AUF_POS_2") {
        div = 100.0;
    } else if kind == "wh_km" || kind == "wh_mi" {
        div = 1.0;
    }

    let mut val = raw_int / div;
    let comma_missing = comma_pos.is_none()
        || cp_num == Some(3)
        || cp_name == Some("SIGNAL_UNBEFUELLT");
    if comma_missing
        && ((kind == "mi_kwh" && val > 15.0 && val <= 150.0)
            || (kind == "km_kwh" && val > 24.0 && val <= 240.0)
            || ((kind == "kwh_100km" || kind == "kwh_100mi") && val > 120.0 && val <= 1200.0))
    {
        val /= 10.0;
    }
    if !val.is_finite() || val <= 0.0 {
        return None;
    }

    let km_per_kwh = match kind {
        "mi_kwh" => val * KM_PER_MI,
        "km_kwh" => val,
        "kwh_100km" => 100.0 / val,
        "kwh_100mi" => (100.0 * KM_PER_MI) / val,
        "wh_km" => 1000.0 / val,
        "wh_mi" => (1000.0 * KM_PER_MI) / val,
        _ => return None,
    };
    if km_per_kwh.is_finite() && (0.4..=25.0).contains(&km_per_kwh) {
        Some(km_per_kwh)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResetOptionMeta {
    pub code: u8,
    pub id: &'static str,
    pub label: &'static str,
}

pub fn decode_reset_option(v: &SomeipValue) -> Option<ResetOptionMeta> {
    if let Some(n) = v.enum_value() {
        return match n {
            1 => Some(ResetOptionMeta {
                code: 1,
                id: "individual",
                label: "INDIVIDUAL",
            }),
            2 => Some(ResetOptionMeta {
                code: 2,
                id: "refuel",
                label: "SINCE REFUEL",
            }),
            3 => Some(ResetOptionMeta {
                code: 3,
                id: "charge",
                label: "SINCE CHARGE",
            }),
            4 => Some(ResetOptionMeta {
                code: 4,
                id: "trip",
                label: "SINCE START",
            }),
            5 => Some(ResetOptionMeta {
                code: 5,
                id: "factory",
                label: "SINCE FACTORY",
            }),
            6 => Some(ResetOptionMeta {
                code: 6,
                id: "average",
                label: "AVERAGE",
            }),
            _ => None,
        };
    }
    let s = v.enum_name().or_else(|| v.as_str())?.trim().to_ascii_uppercase();
    if let Ok(n) = s.parse::<u8>() {
        return decode_reset_option(&SomeipValue::U8(n));
    }
    match s.as_str() {
        "INDIVIDUAL" => decode_reset_option(&SomeipValue::U8(1)),
        "REFUEL" => decode_reset_option(&SomeipValue::U8(2)),
        "CHARGE" => decode_reset_option(&SomeipValue::U8(3)),
        "STARTOFDRIVING" => decode_reset_option(&SomeipValue::U8(4)),
        "LONGTERM" => decode_reset_option(&SomeipValue::U8(5)),
        "AVERAGE" => decode_reset_option(&SomeipValue::U8(6)),
        _ => None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct ResetLogicDecoded {
    pub has_distance_counters: bool,
    pub has_bc_list: bool,
    pub reset_option: Option<String>,
    pub reset_label: String,
    pub selection_confirmed: bool,
    pub selection_source: &'static str,
    pub avg_fuel_l100: Option<f64>,
    pub avg_ev_km_per_kwh: Option<f64>,
    pub edrive_dist_km: Option<f64>,
    pub trip_dist_km: Option<f64>,
    pub coasting_dist_km: Option<f64>,
    pub avg_speed_kmh: Option<f64>,
    pub trip_minutes: Option<f64>,
    pub raw_diag: String,
}

#[derive(Debug, Clone, Default)]
pub struct ResetLogicOpts {
    pub preferred_reset_option: Option<u8>,
    pub kombi_fuel_l100: Option<f64>,
    pub kombi_ev_km_per_kwh: Option<f64>,
}

/// 1:1 port of `decodeResetLogicData` from `signals.js`:
/// Never fabricates `SINCE START` when active selection is unknown, bitfield, or contradicts KombiIF BC1.
pub fn decode_reset_logic_data(
    v: &SomeipValue,
    fallback_units: &ResolvedUnits,
    opts: &ResetLogicOpts,
) -> Option<ResetLogicDecoded> {
    let fb_fuel_enum = match fallback_units.fuel_eff_unit.as_str() {
        "mpg_us" => SomeipValue::U8(3),
        "mpg_uk" => SomeipValue::U8(2),
        "km_l" => SomeipValue::U8(4),
        _ => SomeipValue::U8(1),
    };
    let fb_ev_kind = fallback_units.ev_eff_unit.as_str();

    let list_bc3 = v.field("bcData3").and_then(SomeipValue::as_array);
    let list_bc1 = v.field("bcData").and_then(SomeipValue::as_array);
    if let Some(list) = list_bc3.or(list_bc1) {
        if list.is_empty() {
            return None;
        }
        let units_obj = v.field("bcUnits");
        let fuel_unit_raw = units_obj
            .and_then(|u| u.field("averageConsumptionCombustion").or_else(|| u.field("consumption")));
        let fuel_unit = match fuel_unit_raw {
            Some(fu) if fu.enum_value() != Some(0) && fu.enum_name() != Some("DEFAULT") => fu,
            _ => &fb_fuel_enum,
        };
        let ev_unit_raw = units_obj.and_then(|u| {
            u.field("averageConsumptionElectric")
                .or_else(|| u.field("electricConsumption"))
        });
        let tacho = units_obj.and_then(|u| u.field("tachoDigital"));
        let is_miles = match tacho {
            Some(t) if t.enum_value() == Some(2) || t.enum_name() == Some("MILES") => true,
            Some(t) if t.enum_value() == Some(0) || t.enum_name() == Some("DEFAULT") => {
                fallback_units.dist_unit == "mi"
            }
            None => fallback_units.dist_unit == "mi",
            _ => false,
        };
        let dist_scale = if is_miles { 0.1 * KM_PER_MI } else { 0.1 };

        struct ParsedBucket<'a> {
            entry: &'a SomeipValue,
            meta: Option<ResetOptionMeta>,
            avg_fuel: Option<f64>,
            avg_ev: Option<f64>,
        }

        let mut entries = Vec::with_capacity(list.len());
        for entry in list {
            let meta = entry.field("resetOption").and_then(decode_reset_option);
            let raw_fuel = entry
                .field("consumptionCombustionAverageDigit")
                .or_else(|| entry.field("consumptionAverage"))
                .and_then(SomeipValue::as_f64);
            let raw_ev = entry
                .field("consumptionElectricAverageDigit")
                .or_else(|| entry.field("consumptionElectricAverage"))
                .and_then(SomeipValue::as_f64);
            let avg_fuel = raw_fuel
                .filter(|&rf| {
                    rf > 0.0 && !(4090.0..=4095.0).contains(&rf) && rf < 65530.0
                })
                .and_then(|rf| bc_to_l100(rf * 0.1, Some(fuel_unit)))
                .filter(|&l| l <= 99.9);
            let avg_ev =
                raw_ev.and_then(|re| bc_ev_to_km_per_kwh(re, ev_unit_raw, None, true, fb_ev_kind));
            entries.push(ParsedBucket {
                entry,
                meta,
                avg_fuel,
                avg_ev,
            });
        }

        let ext_meta = opts
            .preferred_reset_option
            .and_then(|c| decode_reset_option(&SomeipValue::U8(c)));
        let raw_act = v.field("activeResetLogic");
        let raw_avail = v.field("availableResetLogic").and_then(SomeipValue::as_i64);
        let is_bitfield = raw_act
            .and_then(SomeipValue::enum_value)
            .map(|n| {
                n <= 0 || n > 6 || raw_avail.map(|a| a > 6 && a == n).unwrap_or(false)
            })
            .unwrap_or(false);
        let rl_meta = if is_bitfield {
            None
        } else {
            raw_act.and_then(decode_reset_option)
        };

        let k_fuel = opts.kombi_fuel_l100.filter(|v| v.is_finite() && *v > 0.0);
        let k_ev = opts.kombi_ev_km_per_kwh.filter(|v| v.is_finite() && *v > 0.0);
        let bc_rel_err = |pe: &ParsedBucket<'_>| -> Option<f64> {
            let mut errs = 0;
            let mut sum = 0.0;
            if let (Some(ke), Some(pe_ev)) = (k_ev, pe.avg_ev) {
                sum += (pe_ev - ke).abs() / ke.max(0.2);
                errs += 1;
            }
            if let (Some(kf), Some(pe_f)) = (k_fuel, pe.avg_fuel) {
                sum += (pe_f - kf).abs() / kf.max(0.5);
                errs += 1;
            }
            if errs > 0 {
                Some(sum / f64::from(errs))
            } else {
                None
            }
        };

        let match_unique_by_kombi = || -> Option<usize> {
            if entries.len() < 2 || (k_ev.is_none() && k_fuel.is_none()) {
                return None;
            }
            let mut scored: Vec<(usize, f64)> = entries
                .iter()
                .enumerate()
                .filter_map(|(i, pe)| {
                    if pe.meta.is_some() {
                        bc_rel_err(pe).map(|e| (i, e))
                    } else {
                        None
                    }
                })
                .collect();
            if scored.len() < 2 {
                return None;
            }
            scored.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
            if scored[0].1 <= 0.045 && (scored[1].1 - scored[0].1) >= 0.05 {
                Some(scored[0].0)
            } else {
                None
            }
        };

        let find_by_code = |code: u8| -> Option<usize> {
            entries
                .iter()
                .position(|pe| pe.meta.map(|m| m.code == code).unwrap_or(false))
        };

        let (picked_idx, label_meta, sel_src) = if let Some(em) = ext_meta {
            let idx = find_by_code(em.code);
            let lbl = idx.and_then(|i| entries[i].meta).or(Some(em));
            (idx.unwrap_or(0), lbl, "ch3")
        } else if let Some(rm) = rl_meta {
            let cand_idx = find_by_code(rm.code);
            let err = cand_idx.and_then(|i| bc_rel_err(&entries[i]));
            if let Some(i) = cand_idx {
                if err.map(|e| e <= 0.07).unwrap_or(true) {
                    (i, entries[i].meta.or(Some(rm)), "rl")
                } else if let Some(ki) = match_unique_by_kombi() {
                    (ki, entries[ki].meta, "bc_match")
                } else {
                    (i, None, "rl_mismatch")
                }
            } else if let Some(ki) = match_unique_by_kombi() {
                (ki, entries[ki].meta, "bc_match")
            } else {
                (0, None, "rl_mismatch")
            }
        } else if let Some(ki) = match_unique_by_kombi() {
            (ki, entries[ki].meta, "bc_match")
        } else {
            (find_by_code(4).unwrap_or(0), None, "unknown")
        };

        let picked = &entries[picked_idx];
        let is_valid_dist = |val: f64| -> bool {
            val.is_finite()
                && val >= 0.0
                && val < (0xFFFF_FFF0u32 as f64)
                && !(16_777_213.0..=16_777_215.0).contains(&val)
                && !(65530.0..=65535.0).contains(&val)
        };
        let edrive_dist_km = picked
            .entry
            .field("counterDistanceEDrive")
            .and_then(SomeipValue::as_f64)
            .filter(|&d| is_valid_dist(d))
            .map(|d| d * dist_scale);
        let trip_dist_km = picked
            .entry
            .field("counterDistance")
            .and_then(SomeipValue::as_f64)
            .filter(|&d| is_valid_dist(d))
            .map(|d| d * dist_scale);
        let coasting_dist_km = picked
            .entry
            .field("counterDistanceCoasting")
            .and_then(SomeipValue::as_f64)
            .filter(|&d| is_valid_dist(d))
            .map(|d| d * dist_scale);
        let avg_speed_kmh = picked
            .entry
            .field("speedAverage")
            .and_then(SomeipValue::as_f64)
            .filter(|&s| s > 0.0 && !(4090.0..=4095.0).contains(&s) && s < 65530.0)
            .map(|s| s * dist_scale)
            .filter(|&s| s <= 350.0);
        let trip_minutes = picked.entry.field("dateTimeTrip").and_then(|dt| {
            let h = dt
                .field("hour")
                .or_else(|| dt.field("hours"))
                .and_then(SomeipValue::as_f64)?;
            let m = dt
                .field("minute")
                .or_else(|| dt.field("minutes"))
                .and_then(SomeipValue::as_f64)?;
            if h < 250.0 && m < 60.0 {
                Some(h * 60.0 + m)
            } else {
                None
            }
        });

        return Some(ResetLogicDecoded {
            has_distance_counters: list_bc3.is_some(),
            has_bc_list: true,
            reset_option: label_meta.map(|m| m.id.to_string()),
            reset_label: label_meta.map(|m| m.label.to_string()).unwrap_or_default(),
            selection_confirmed: label_meta.is_some(),
            selection_source: sel_src,
            avg_fuel_l100: if label_meta.is_some() {
                picked.avg_fuel
            } else {
                None
            },
            avg_ev_km_per_kwh: if label_meta.is_some() {
                picked.avg_ev
            } else {
                None
            },
            edrive_dist_km,
            trip_dist_km,
            coasting_dist_km,
            avg_speed_kmh,
            trip_minutes,
            raw_diag: format!("src={sel_src}"),
        });
    }

    // Fallback: ResetLogic.averageConsumption
    if v.field("consumptionCombustionCurrentDigit").is_some()
        || v.field("consumptionElectricCurrentDigit").is_some()
    {
        let f_unit = match v.field("combustionUnit") {
            Some(fu) if fu.enum_value() != Some(0) && fu.enum_name() != Some("DEFAULT") => fu,
            _ => &fb_fuel_enum,
        };
        let avg_fuel = v
            .field("consumptionCombustionCurrentDigit")
            .and_then(SomeipValue::as_f64)
            .filter(|&rf| rf > 0.0 && !(4090.0..=4095.0).contains(&rf) && rf < 65530.0)
            .and_then(|rf| bc_to_l100(rf * 0.1, Some(f_unit)))
            .filter(|&l| l <= 99.9);
        let avg_ev = v
            .field("consumptionElectricCurrentDigit")
            .and_then(SomeipValue::as_f64)
            .and_then(|re| {
                bc_ev_to_km_per_kwh(re, v.field("electricUnit"), None, true, fb_ev_kind)
            });
        return Some(ResetLogicDecoded {
            has_distance_counters: false,
            has_bc_list: false,
            reset_option: None,
            reset_label: String::new(),
            selection_confirmed: false,
            selection_source: "avg_only",
            avg_fuel_l100: avg_fuel,
            avg_ev_km_per_kwh: avg_ev,
            edrive_dist_km: None,
            trip_dist_km: None,
            coasting_dist_km: None,
            avg_speed_kmh: None,
            trip_minutes: None,
            raw_diag: "avg_only".to_string(),
        });
    }
    None
}
