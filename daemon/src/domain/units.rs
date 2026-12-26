//! Unit decoding (`Vehicle.statusNewCurrentUnitsStatusExt`, `EnvironmentalInformation.UnitBN2020`,
//! `KombiIF.statusBordcomputerAverage`), user override resolution, and numeric formatting.
//!
//! 1:1 port of `apps/cluster_metrics/units.js`, preserving Cluster+ power sign rules
//! (consumption: plain number with NO `+`; charging/regen: `+` prefix + `charging: true`).

use crate::config::Settings;
use crate::someip::codec::SomeipValue;
use crate::types::ResolvedUnits;

pub const KM_PER_MI: f64 = 1.609_344;
pub const MI_PER_KM: f64 = 0.621_371_192_2;
pub const PSI_PER_BAR: f64 = 14.503_773_8;
pub const US_MPG_FACTOR: f64 = 235.214_583;
pub const UK_MPG_FACTOR: f64 = 282.480_936;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DetectedCarUnits {
    pub temp_unit: Option<String>,
    pub speed_unit: Option<String>,
    pub dist_unit: Option<String>,
    pub fuel_eff_unit: Option<String>,
    pub ev_eff_unit: Option<String>,
    pub press_unit: Option<String>,
}

fn norm_field_str(val: Option<&SomeipValue>) -> (Option<i64>, String) {
    let Some(v) = val else {
        return (None, String::new());
    };
    let num = v.enum_value().or_else(|| v.as_i64());
    let s = v
        .enum_name()
        .or_else(|| v.as_str())
        .map(|x| x.trim().to_ascii_uppercase())
        .unwrap_or_default();
    (num, s)
}

fn apply_units_struct(out: &mut DetectedCarUnits, obj: Option<&SomeipValue>) {
    let Some(v) = obj else {
        return;
    };

    let (t_num, t_str) = norm_field_str(
        v.field("unitOfMeasurementTemperature")
            .or_else(|| v.field("temperature")),
    );
    if t_num == Some(1)
        || t_str == "1"
        || t_str.contains("CELSIUS")
        || t_str.contains("DEG_C")
        || t_str == "C"
    {
        out.temp_unit = Some("C".to_string());
    } else if t_num == Some(2)
        || t_str == "2"
        || t_str.contains("FAHRENHEIT")
        || t_str.contains("DEG_F")
        || t_str == "F"
    {
        out.temp_unit = Some("F".to_string());
    }

    let (p_num, p_str) = norm_field_str(
        v.field("unitOfMeasurementAirPressure")
            .or_else(|| v.field("pressure")),
    );
    if p_num == Some(1) || p_str == "1" || p_str == "BAR" || p_num == Some(2) || p_str == "2" || p_str == "KPA" {
        out.press_unit = Some("bar".to_string());
    } else if p_num == Some(3) || p_str == "3" || p_str == "PSI" {
        out.press_unit = Some("psi".to_string());
    }

    let (d_num, d_str) = norm_field_str(
        v.field("unitOfMeasurementDistance")
            .or_else(|| v.field("unitOfMeasurementMileage"))
            .or_else(|| v.field("unitOfMeasurementSpeedometerDigital"))
            .or_else(|| v.field("distance"))
            .or_else(|| v.field("statusUnitOfMeasurementDistance"))
            .or_else(|| v.field("distanceUnit")),
    );
    if d_num == Some(1)
        || d_str == "1"
        || d_str == "KM"
        || d_str.contains("KILOMET")
        || d_str.contains("KM_H")
        || d_str.contains("KMH")
        || d_str.contains("KM/H")
    {
        out.dist_unit = Some("km".to_string());
        out.speed_unit = Some("kmh".to_string());
    } else if d_num == Some(2)
        || d_str == "2"
        || d_str == "MI"
        || d_str.contains("MILE")
        || d_str.contains("MEILEN")
        || d_str.contains("MPH")
    {
        out.dist_unit = Some("mi".to_string());
        out.speed_unit = Some("mph".to_string());
    }

    let (_sp_num, sp_str) = norm_field_str(
        v.field("statusUnitOfMeasurementSpeedBC")
            .or_else(|| v.field("statusUnitOfMeasurementSpeed"))
            .or_else(|| v.field("speedUnit")),
    );
    if out.speed_unit.is_none() && !sp_str.is_empty() {
        if sp_str.contains("KM_H") || sp_str.contains("KMH") || sp_str.contains("KM/H") || sp_str.contains("KPH") {
            out.speed_unit = Some("kmh".to_string());
            if out.dist_unit.is_none() {
                out.dist_unit = Some("km".to_string());
            }
        } else if sp_str.contains("MPH") || sp_str.contains("MI_H") || sp_str.contains("MIH") {
            out.speed_unit = Some("mph".to_string());
            if out.dist_unit.is_none() {
                out.dist_unit = Some("mi".to_string());
            }
        }
    }

    let (fc_num, fc_str) = norm_field_str(
        v.field("unitOfMeasurementConsumptionFuel")
            .or_else(|| v.field("unitOfMeasurementConsumption"))
            .or_else(|| v.field("statusUnitOfMeasurementConsumptionBC")),
    );
    if fc_num == Some(1)
        || fc_str == "1"
        || fc_str.contains("L_100")
        || fc_str.contains("L_S_100")
        || fc_str.contains("L/100")
    {
        out.fuel_eff_unit = Some("l_100km".to_string());
    } else if fc_num == Some(2) || fc_str == "2" || (fc_str.contains("MPG") && fc_str.contains("UK")) {
        out.fuel_eff_unit = Some("mpg_uk".to_string());
    } else if fc_num == Some(3)
        || fc_str == "3"
        || fc_str == "MPG"
        || (fc_str.contains("MPG") && fc_str.contains("US"))
    {
        out.fuel_eff_unit = Some("mpg_us".to_string());
    } else if fc_num == Some(4)
        || fc_str == "4"
        || fc_str.contains("KM_L")
        || fc_str.contains("KM_S_L")
        || fc_str.contains("KM/L")
    {
        out.fuel_eff_unit = Some("km_l".to_string());
    }

    let (ec_num, ec_str) = norm_field_str(
        v.field("unitOfMeasurementConsumptionElectric")
            .or_else(|| v.field("unitOfMeasurementConsumptionElectricEnergy")),
    );
    if ec_num == Some(2)
        || (ec_str.contains("MI") && ec_str.contains("KWH") && !ec_str.contains("100"))
    {
        out.ev_eff_unit = Some("mi_kwh".to_string());
    } else if ec_num == Some(1)
        || (ec_str.contains("KWH") && ec_str.contains("100"))
        || ec_num == Some(3)
        || (ec_str.contains("KM") && ec_str.contains("KWH"))
    {
        out.ev_eff_unit = Some("kwh_100km".to_string());
    } else if ec_num == Some(5) || (ec_str.contains("WH") && ec_str.contains("MI")) {
        out.ev_eff_unit = Some("wh_mi".to_string());
    }
}

/// Decode BMW `Vehicle.statusNewCurrentUnitsStatusExt` + `EnvironmentalInformation.UnitBN2020`
/// + `KombiIF.statusBordcomputerAverage` into detected car unit preferences.
pub fn decode_car_units(
    raw_ext: Option<&SomeipValue>,
    raw_bn: Option<&SomeipValue>,
    raw_bc: Option<&SomeipValue>,
) -> DetectedCarUnits {
    let mut out = DetectedCarUnits::default();
    apply_units_struct(&mut out, raw_bn);
    apply_units_struct(&mut out, raw_ext);
    apply_units_struct(&mut out, raw_bc);

    if out.dist_unit.is_none() {
        let fuel = out.fuel_eff_unit.as_deref();
        let press = out.press_unit.as_deref();
        let temp = out.temp_unit.as_deref();
        if matches!(fuel, Some("l_100km" | "km_l"))
            || press == Some("bar")
            || (temp == Some("C") && fuel != Some("mpg_uk"))
        {
            out.dist_unit = Some("km".to_string());
            out.speed_unit = Some("kmh".to_string());
        } else if matches!(fuel, Some("mpg_us" | "mpg_uk"))
            || temp == Some("F")
            || press == Some("psi")
        {
            out.dist_unit = Some("mi".to_string());
            out.speed_unit = Some("mph".to_string());
        }
    }
    if out.speed_unit.is_none() {
        if let Some(d) = out.dist_unit.as_deref() {
            out.speed_unit = Some(if d == "mi" { "mph" } else { "kmh" }.to_string());
        }
    }
    if out.fuel_eff_unit.is_none() {
        if let Some(d) = out.dist_unit.as_deref() {
            out.fuel_eff_unit = Some(
                if d == "mi" {
                    if out.temp_unit.as_deref() == Some("C") {
                        "mpg_uk"
                    } else {
                        "mpg_us"
                    }
                } else {
                    "l_100km"
                }
                .to_string(),
            );
        }
    }
    if out.ev_eff_unit.is_none() {
        if let Some(d) = out.dist_unit.as_deref() {
            out.ev_eff_unit = Some(if d == "mi" { "mi_kwh" } else { "kwh_100km" }.to_string());
        }
    }
    if out.press_unit.is_none() {
        if let Some(d) = out.dist_unit.as_deref() {
            out.press_unit = Some(if d == "mi" { "psi" } else { "bar" }.to_string());
        }
    }
    if out.temp_unit.is_none() {
        if let Some(d) = out.dist_unit.as_deref() {
            out.temp_unit = Some(
                if out.fuel_eff_unit.as_deref() == Some("mpg_uk") {
                    "C"
                } else if d == "mi" {
                    "F"
                } else {
                    "C"
                }
                .to_string(),
            );
        }
    }
    out
}

pub fn us_preset() -> ResolvedUnits {
    ResolvedUnits {
        system: "us".to_string(),
        temp_unit: "F".to_string(),
        speed_unit: "mph".to_string(),
        dist_unit: "mi".to_string(),
        fuel_eff_unit: "mpg_us".to_string(),
        ev_eff_unit: "mi_kwh".to_string(),
        press_unit: "psi".to_string(),
        car_temp_unit: String::new(),
    }
}

pub fn metric_preset() -> ResolvedUnits {
    ResolvedUnits {
        system: "metric".to_string(),
        temp_unit: "C".to_string(),
        speed_unit: "kmh".to_string(),
        dist_unit: "km".to_string(),
        fuel_eff_unit: "l_100km".to_string(),
        ev_eff_unit: "kwh_100km".to_string(),
        press_unit: "bar".to_string(),
        car_temp_unit: String::new(),
    }
}

pub fn uk_preset() -> ResolvedUnits {
    ResolvedUnits {
        system: "uk".to_string(),
        temp_unit: "C".to_string(),
        speed_unit: "mph".to_string(),
        dist_unit: "mi".to_string(),
        fuel_eff_unit: "mpg_uk".to_string(),
        ev_eff_unit: "mi_kwh".to_string(),
        press_unit: "psi".to_string(),
        car_temp_unit: String::new(),
    }
}

/// Resolve effective display units from user `Settings` + detected BMW car units.
pub fn resolve_units(settings: &Settings, car: &DetectedCarUnits) -> ResolvedUnits {
    let mut base = match settings.unit_system.as_str() {
        "us" => us_preset(),
        "metric" => metric_preset(),
        "uk" => uk_preset(),
        _ => {
            let mut b = us_preset();
            b.system = "auto".to_string();
            if let Some(ref v) = car.temp_unit {
                b.temp_unit = v.clone();
            }
            if let Some(ref v) = car.dist_unit {
                b.dist_unit = v.clone();
            }
            if let Some(ref v) = car.speed_unit {
                b.speed_unit = v.clone();
            }
            if let Some(ref v) = car.fuel_eff_unit {
                b.fuel_eff_unit = v.clone();
            }
            if let Some(ref v) = car.ev_eff_unit {
                b.ev_eff_unit = v.clone();
            }
            if let Some(ref v) = car.press_unit {
                b.press_unit = v.clone();
            }
            if b.dist_unit == "mi" {
                b.speed_unit = "mph".to_string();
            } else if b.dist_unit == "km" {
                b.speed_unit = "kmh".to_string();
            }
            b
        }
    };

    if settings.temp_unit != "auto" {
        base.temp_unit = settings.temp_unit.clone();
    }
    if settings.ev_eff_unit != "auto" {
        base.ev_eff_unit = settings.ev_eff_unit.clone();
    }
    if settings.fuel_eff_unit != "auto" {
        base.fuel_eff_unit = settings.fuel_eff_unit.clone();
    }
    if settings.press_unit != "auto" {
        base.press_unit = settings.press_unit.clone();
    }
    base.car_temp_unit = match car.temp_unit.as_deref() {
        Some("C") => "C".to_string(),
        Some("F") => "F".to_string(),
        _ => String::new(),
    };
    base
}

pub fn c_to_display(deg_c: f64, units: &ResolvedUnits) -> f64 {
    if units.temp_unit == "F" {
        deg_c * 9.0 / 5.0 + 32.0
    } else {
        deg_c
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedValue {
    pub value: String,
    pub unit: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedPower {
    pub value: String,
    pub unit: String,
    pub text: String,
    pub charging: bool,
}

pub fn format_temp(deg_c: Option<f64>, units: &ResolvedUnits) -> FormattedValue {
    let u = if units.temp_unit == "F" { "F" } else { "C" };
    let unit = format!("\u{00B0}{u}");
    let Some(c) = deg_c.filter(|v| v.is_finite()) else {
        return FormattedValue {
            value: "--".to_string(),
            unit,
            text: "--".to_string(),
        };
    };
    let rounded = format!("{}", c_to_display(c, units).round() as i64);
    let text = format!("{rounded}{unit}");
    FormattedValue {
        value: rounded,
        unit,
        text,
    }
}

pub fn format_ev_eff(
    km_per_kwh: Option<f64>,
    units: &ResolvedUnits,
    is_ev_regen: bool,
) -> FormattedValue {
    let mode = units.ev_eff_unit.as_str();
    let unit_label = match mode {
        "kwh_100km" => "kWh/100km",
        "wh_mi" => "Wh/mi",
        "km_kwh" => "km/kWh",
        _ => "mi/kWh",
    };
    let Some(val) = km_per_kwh.filter(|v| v.is_finite() && *v > 0.0) else {
        return FormattedValue {
            value: "---".to_string(),
            unit: unit_label.to_string(),
            text: format!("--- {unit_label}"),
        };
    };
    let zero_draw = is_ev_regen || val >= 500.0;
    let formatted = match mode {
        "kwh_100km" => {
            if zero_draw {
                "0.0".to_string()
            } else {
                format!("{:.1}", (100.0 / val).clamp(0.0, 99.9))
            }
        }
        "wh_mi" => {
            if zero_draw {
                "0".to_string()
            } else {
                format!("{}", (1000.0 / (val * MI_PER_KM)).clamp(0.0, 1999.0).round() as i64)
            }
        }
        "km_kwh" => {
            let v = if zero_draw { 30.0 } else { val.clamp(0.1, 30.0) };
            format!("{v:.1}")
        }
        _ => {
            let v = if zero_draw {
                20.0
            } else {
                (val * MI_PER_KM).clamp(0.1, 20.0)
            };
            format!("{v:.1}")
        }
    };
    let text = format!("{formatted} {unit_label}");
    FormattedValue {
        value: formatted,
        unit: unit_label.to_string(),
        text,
    }
}

pub fn format_fuel_eff(
    l_per_100km: Option<f64>,
    is_dfco: bool,
    units: &ResolvedUnits,
) -> FormattedValue {
    let mode = units.fuel_eff_unit.as_str();
    let unit_label = match mode {
        "mpg_uk" => "MPG UK",
        "l_100km" => "L/100km",
        "km_l" => "km/L",
        _ => "MPG",
    };
    if is_dfco {
        let v = if mode == "l_100km" { "0.0" } else { "99+" };
        return FormattedValue {
            value: v.to_string(),
            unit: unit_label.to_string(),
            text: format!("{v} {unit_label}"),
        };
    }
    let Some(l100) = l_per_100km.filter(|v| v.is_finite() && *v > 0.0) else {
        return FormattedValue {
            value: "---".to_string(),
            unit: unit_label.to_string(),
            text: format!("--- {unit_label}"),
        };
    };
    let value = match mode {
        "l_100km" => format!("{:.1}", l100.min(99.9)),
        "km_l" => format!("{:.1}", (100.0 / l100).min(99.9)),
        _ => {
            let factor = if mode == "mpg_uk" {
                UK_MPG_FACTOR
            } else {
                US_MPG_FACTOR
            };
            let mpg = factor / l100;
            if mpg >= 99.5 {
                "99+".to_string()
            } else {
                format!("{mpg:.1}")
            }
        }
    };
    let text = format!("{value} {unit_label}");
    FormattedValue {
        value,
        unit: unit_label.to_string(),
        text,
    }
}

pub fn format_press(bar: Option<f64>, signed: bool, units: &ResolvedUnits) -> FormattedValue {
    let is_bar = units.press_unit == "bar";
    let unit = if is_bar { "bar" } else { "psi" };
    let Some(b) = bar.filter(|v| v.is_finite()) else {
        return FormattedValue {
            value: "--".to_string(),
            unit: unit.to_string(),
            text: format!("-- {unit}"),
        };
    };
    let prefix = if signed && b > 0.02 { "+" } else { "" };
    let value = if is_bar {
        format!("{prefix}{b:.2}")
    } else {
        format!("{prefix}{:.1}", b * PSI_PER_BAR)
    };
    let text = format!("{value} {unit}");
    FormattedValue {
        value,
        unit: unit.to_string(),
        text,
    }
}

pub fn format_speed(kmh: Option<f64>, units: &ResolvedUnits) -> FormattedValue {
    let is_kmh = units.speed_unit == "kmh" || units.speed_unit == "km/h";
    let unit = if is_kmh { "km/h" } else { "mph" };
    let Some(k) = kmh.filter(|v| v.is_finite()) else {
        return FormattedValue {
            value: "--".to_string(),
            unit: unit.to_string(),
            text: format!("-- {unit}"),
        };
    };
    let v = if is_kmh { k } else { k * MI_PER_KM };
    let value = format!("{}", v.round() as i64);
    let text = format!("{value} {unit}");
    FormattedValue {
        value,
        unit: unit.to_string(),
        text,
    }
}

/// Format power strictly following Cluster+ sign rules:
/// - Propulsion / consumption (`kw >= -0.05`): plain number, **NO `+` sign** (`"18.5"`).
/// - Regen / charging (`kw < -0.05`): **`+` prefix** (`"+26.4"`, `charging: true`).
pub fn format_power_kw(kw: Option<f64>) -> FormattedPower {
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
    let value = if charging { format!("+{num}") } else { num };
    let text = format!("{value} kW");
    FormattedPower {
        value,
        unit: "kW".to_string(),
        text,
        charging,
    }
}
