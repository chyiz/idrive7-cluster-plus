//! Shared Cluster+ numeric & unit formatters enforcing strict Cluster+ sign standards:
//! - Power consumption: plain number with NO `+` sign (`18.5 kW`, `184 kW`)
//! - Regen & HV charging: lightning bolt + `+` sign (`+26.4 kW`, `+8.4 kW`)
//! - Stopped at 0 mph/km/h: `---` for instantaneous efficiency.

use crate::render::canvas::{Canvas, Rgba};
use crate::types::ResolvedUnits;

pub const MI_PER_KM: f32 = 0.621_371_2;
pub const PSI_PER_BAR: f32 = 14.503_774;
pub const US_MPG_FACTOR: f32 = 235.214_58;
pub const UK_MPG_FACTOR: f32 = 282.480_93;

#[derive(Debug, Clone)]
pub struct FormattedEff {
    pub value: String,
    pub unit: String,
    pub bolt: bool,
}

#[derive(Debug, Clone)]
pub struct FormattedTemp {
    pub value: String,
    pub unit: String,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct FormattedPower {
    pub value: String,
    pub unit: String,
    pub text: String,
    pub charging: bool,
}

#[derive(Debug, Clone)]
pub struct FormattedPress {
    pub value: String,
    pub unit: String,
    pub text: String,
}

pub fn format_temp(deg_c: Option<f32>, units: &ResolvedUnits) -> FormattedTemp {
    let is_f = units.temp_unit == "F";
    let unit = if is_f { "\u{00B0}F" } else { "\u{00B0}C" }.to_string();
    let Some(c) = deg_c.filter(|v| v.is_finite()) else {
        return FormattedTemp {
            value: "--".to_string(),
            unit,
            text: "--".to_string(),
        };
    };
    let v = if is_f { c * 9.0 / 5.0 + 32.0 } else { c };
    let value = format!("{}", v.round() as i32);
    let text = format!("{value}{unit}");
    FormattedTemp { value, unit, text }
}

pub fn format_ev_eff(km_per_kwh: Option<f32>, units: &ResolvedUnits, is_ev_regen: bool) -> FormattedEff {
    let mode = units.ev_eff_unit.as_str();
    let unit = match mode {
        "kwh_100km" => "kWh/100km",
        "wh_mi" => "Wh/mi",
        "km_kwh" => "km/kWh",
        _ => "mi/kWh",
    }
    .to_string();
    let Some(v) = km_per_kwh.filter(|x| x.is_finite() && *x > 0.0) else {
        return FormattedEff {
            value: "---".to_string(),
            unit,
            bolt: false,
        };
    };
    let zero_draw = is_ev_regen || v >= 500.0;
    let value = match mode {
        "kwh_100km" => {
            if zero_draw {
                "0.0".to_string()
            } else {
                format!("{:.1}", (100.0 / v).clamp(0.0, 99.9))
            }
        }
        "wh_mi" => {
            if zero_draw {
                "0".to_string()
            } else {
                format!("{}", (1000.0 / (v * MI_PER_KM)).clamp(0.0, 1999.0).round() as i32)
            }
        }
        "km_kwh" => {
            let x = if zero_draw { 30.0 } else { v.clamp(0.1, 30.0) };
            format!("{x:.1}")
        }
        _ => {
            let x = if zero_draw {
                20.0
            } else {
                (v * MI_PER_KM).clamp(0.1, 20.0)
            };
            format!("{x:.1}")
        }
    };
    FormattedEff {
        value,
        unit,
        bolt: false,
    }
}

pub fn format_fuel_eff(l_per_100km: Option<f32>, is_dfco: bool, units: &ResolvedUnits) -> FormattedEff {
    let mode = units.fuel_eff_unit.as_str();
    let unit = match mode {
        "mpg_uk" => "MPG UK",
        "l_100km" => "L/100km",
        "km_l" => "km/L",
        _ => "MPG",
    }
    .to_string();
    if is_dfco {
        return FormattedEff {
            value: if mode == "l_100km" { "0.0" } else { "99+" }.to_string(),
            unit,
            bolt: false,
        };
    }
    let Some(v) = l_per_100km.filter(|x| x.is_finite() && *x > 0.0) else {
        return FormattedEff {
            value: "---".to_string(),
            unit,
            bolt: false,
        };
    };
    let value = match mode {
        "l_100km" => format!("{:.1}", v.min(99.9)),
        "km_l" => format!("{:.1}", (100.0 / v).min(99.9)),
        _ => {
            let factor = if mode == "mpg_uk" {
                UK_MPG_FACTOR
            } else {
                US_MPG_FACTOR
            };
            let mpg = factor / v;
            if mpg >= 99.5 {
                "99+".to_string()
            } else {
                format!("{mpg:.1}")
            }
        }
    };
    FormattedEff {
        value,
        unit,
        bolt: false,
    }
}

/// Strict Cluster+ Power Standard:
/// - Consumption (`kw >= -0.05`): NO `+` sign (`18.5 kW`, `184 kW`), `charging = false`.
/// - Regen / Charging (`kw < -0.05`): `+` sign (`+26.4 kW`), `charging = true` (draw vector bolt!).
pub fn format_power_kw(kw: Option<f32>) -> FormattedPower {
    let Some(v) = kw.filter(|x| x.is_finite()) else {
        return FormattedPower {
            value: "--".to_string(),
            unit: "kW".to_string(),
            text: "-- kW".to_string(),
            charging: false,
        };
    };
    let charging = v < -0.05;
    let abs = v.abs();
    let num = if abs >= 100.0 {
        format!("{abs:.0}")
    } else {
        format!("{abs:.1}")
    };
    let value = if charging {
        format!("+{num}")
    } else {
        num
    };
    let text = format!("{value} kW");
    FormattedPower {
        value,
        unit: "kW".to_string(),
        text,
        charging,
    }
}

/// Format an explicit positive charging/regen kW magnitude with `+` prefix (`+8.4 kW`, `+32.0 kW`).
pub fn format_charge_kw(kw_positive: f32) -> String {
    let abs = kw_positive.abs();
    if abs >= 100.0 {
        format!("+{abs:.0} kW")
    } else {
        format!("+{abs:.1} kW")
    }
}

pub fn format_press(bar: Option<f32>, signed: bool, units: &ResolvedUnits) -> FormattedPress {
    let is_bar = units.press_unit == "bar";
    let unit = if is_bar { "bar" } else { "psi" }.to_string();
    let Some(b) = bar.filter(|x| x.is_finite()) else {
        return FormattedPress {
            value: "--".to_string(),
            text: format!("-- {unit}"),
            unit,
        };
    };
    let prefix = if signed && b > 0.02 { "+" } else { "" };
    let value = if is_bar {
        format!("{prefix}{b:.2}")
    } else {
        format!("{prefix}{:.1}", b * PSI_PER_BAR)
    };
    let text = format!("{value} {unit}");
    FormattedPress { value, unit, text }
}

pub fn format_speed(kmh: Option<f32>, units: &ResolvedUnits) -> (String, &'static str) {
    let is_kmh = units.speed_unit == "kmh";
    let unit = if is_kmh { "km/h" } else { "mph" };
    let Some(v) = kmh.filter(|x| x.is_finite()) else {
        return ("--".to_string(), unit);
    };
    let out = if is_kmh { v } else { v * MI_PER_KM };
    (format!("{}", out.round() as i32), unit)
}

pub fn format_comma_int(n: i64) -> String {
    let neg = n < 0;
    let digits = n.unsigned_abs().to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3 + 1);
    if neg {
        out.push('-');
    }
    for (idx, ch) in digits.chars().enumerate() {
        if idx > 0 && (digits.len() - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

pub fn format_duration(sec: Option<f32>) -> String {
    let Some(v) = sec.filter(|x| x.is_finite() && *x >= 0.0) else {
        return "--:--".to_string();
    };
    let s = v.floor() as u64;
    let h = s / 3600;
    let m = (s % 3600) / 60;
    let r = s % 60;
    if h > 0 {
        format!("{h}:{m:02}:{r:02}")
    } else {
        format!("{m}:{r:02}")
    }
}

pub fn bolt_width(height_px: f32) -> f32 {
    if height_px <= 14.0 {
        8.0
    } else {
        (height_px * 0.60).round().max(8.0)
    }
}

const BOLT_ROWS: &[(i32, i32)] = &[
    (4, 3),
    (3, 4),
    (3, 3),
    (2, 4),
    (1, 4),
    (0, 8),
    (0, 8),
    (3, 4),
    (3, 3),
    (2, 4),
    (2, 3),
    (1, 3),
    (1, 2),
];

/// Draw a crisp vector lightning bolt (used strictly for charging & regen `+kW` values).
pub fn draw_lightning_bolt(cv: &mut Canvas, x0: f32, y0: f32, col: Rgba, height_px: f32) -> f32 {
    if height_px <= 14.0 {
        let xi = x0.round();
        let yi = y0.round();
        cv.fill_rect(xi + 3.0, yi - 1.0, 5.0, 1.0, Rgba::OUTLINE);
        for (r, &(dx, w)) in BOLT_ROWS.iter().enumerate() {
            cv.fill_rect(xi + dx as f32 - 1.0, yi + r as f32, (w + 2) as f32, 1.0, Rgba::OUTLINE);
        }
        cv.fill_rect(xi, yi + BOLT_ROWS.len() as f32, 4.0, 1.0, Rgba::OUTLINE);
        for (r, &(dx, w)) in BOLT_ROWS.iter().enumerate() {
            cv.fill_rect(xi + dx as f32, yi + r as f32, w as f32, 1.0, col);
        }
        return 8.0;
    }
    let w = bolt_width(height_px);
    let h = height_px;
    let draw_pair = |cv: &mut Canvas, ox: f32, oy: f32, c: Rgba| {
        let x = x0 + ox;
        let y = y0 + oy;
        cv.triangle(
            [
                [x + w * 0.66, y],
                [x, y + h * 0.55],
                [x + w * 0.54, y + h * 0.55],
            ],
            c,
        );
        cv.triangle(
            [
                [x + w, y + h * 0.45],
                [x + w * 0.34, y + h],
                [x + w * 0.46, y + h * 0.45],
            ],
            c,
        );
    };
    let r = if h >= 24.0 { 1.5 } else { 1.0 };
    draw_pair(cv, -r, 0.0, Rgba::OUTLINE);
    draw_pair(cv, r, 0.0, Rgba::OUTLINE);
    draw_pair(cv, 0.0, -r, Rgba::OUTLINE);
    draw_pair(cv, 0.0, r, Rgba::OUTLINE);
    draw_pair(cv, -1.0, -1.0, Rgba::OUTLINE);
    draw_pair(cv, 1.0, 1.0, Rgba::OUTLINE);
    draw_pair(cv, 0.0, 0.0, col);
    w
}
