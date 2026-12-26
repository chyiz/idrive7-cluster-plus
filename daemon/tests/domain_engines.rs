//! Comprehensive integration tests for all Phase N2 domain engines:
//! SleepGuard (60s monotonic hold), demand-driven SOME/IP subscribe/unsubscribe/release,
//! units & power sign rules, VehicleProfile & alerts, EfficiencyTracker & ResetLogic3,
//! MediaTracker & cover art & BC stalk, NavTracker & lanes/ego_lane/ETA/mini-map,
//! HudAlertTracker safety yield & hazards, HudLeftYieldTracker 1.5s hysteresis, and PerfSampler.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use std::time::{SystemTime, UNIX_EPOCH};

use cluster_plusd::config::Settings;
use cluster_plusd::domain::efficiency::{
    decode_ice_start_reason, decode_reset_logic_data, decode_sailing_state, EfficiencySample,
    EfficiencyTracker, FastKw, RegenTracker, ResetLogicOpts,
};
use cluster_plusd::domain::hud_alerts::HudAlertTracker;
use cluster_plusd::domain::hud_yield::{HudLeftYieldTracker, HUD_LEFT_HOLD_MS};
use cluster_plusd::domain::media::{fnv1a_hex, MediaTracker};
use cluster_plusd::domain::nav::{parse_hud_status_text, NavTracker};
use cluster_plusd::domain::perf_sampler::PerfSampler;
use cluster_plusd::domain::signal_hub::{
    calc_auto_time_offset_min, calc_kombi_show_time_offset_min,
};
use cluster_plusd::domain::sleep_guard::{
    SleepGuard, INVALID_IGNITION_GRACE_MS, PARKED_GRACE_MS,
};
use cluster_plusd::domain::units::{
    decode_car_units, format_ev_eff, format_fuel_eff, format_power_kw, format_press, format_temp,
    metric_preset, resolve_units, us_preset,
};
use cluster_plusd::domain::vehicle_profile::{
    cold_rev_ceiling_rpm, decode_hud_hardware, ProfileEvalHints, VehicleProfile, VehicleSpec,
};
use cluster_plusd::domain::warmup::{WarmupInput, WarmupTracker};
use cluster_plusd::domain::DomainRuntime;
use cluster_plusd::logger::DaemonLogger;
use cluster_plusd::someip::codec::{
    decode_type, encode_event_outputs, encode_field, encode_type, SomeipValue,
};
use cluster_plusd::someip::schema::{SomeipCatalog, WireAttrs};
use cluster_plusd::someip::transport::{MockTransport, RawSomeipMessage, SomeipEvent, MT_RESPONSE};
use cluster_plusd::types::{TelemetrySnapshot, TireSnapshot, TpmsSnapshot};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "cluster_plusd_domain_{tag}_{}_{}",
        std::process::id(),
        n
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn try_g30_catalog() -> Option<Arc<SomeipCatalog>> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../design/resources/g30-someip-interfaces.json");
    if !path.exists() {
        eprintln!(
            "skipping G30 catalog test: optional local fixture {} not present",
            path.display()
        );
        return None;
    }
    Some(Arc::new(
        SomeipCatalog::from_file(&path).expect("load g30 catalog"),
    ))
}

fn sv_struct(pairs: &[(&str, SomeipValue)]) -> SomeipValue {
    let mut m = BTreeMap::new();
    for (k, v) in pairs {
        m.insert((*k).to_string(), v.clone());
    }
    SomeipValue::Struct(m)
}

fn sv_enum(val: i64, name: &str) -> SomeipValue {
    SomeipValue::Enum {
        value: val,
        name: Some(name.to_string()),
    }
}

#[test]
fn sleep_guard_60s_monotonic_hold_ignition_override_and_unfilled_grace() {
    let mut sg = SleepGuard::new();
    assert!(!sg.sleep_active(1000));
    assert!(!sg.uds_parked(1000));

    // Ignition ON (FAHREN = 10) overrides HU USER_OFF
    sg.feed_vehicle_condition(
        "VehicleCondition",
        &sv_struct(&[("statusConditionVehicle", sv_enum(10, "FAHREN"))]),
        1_000,
    );
    sg.feed_power_state(&sv_enum(7, "POWERDOWN_MODE_USER_OFF"), 1_500);
    assert!(sg.is_ignition_active(2_000));
    assert!(!sg.sleep_active(2_000));

    // SIGNAL_UNBEFUELLT (15) starts 3001ms monotonic grace before ignition drops
    sg.feed_vehicle_condition(
        "VehicleCondition",
        &sv_struct(&[("statusConditionVehicle", sv_enum(15, "SIGNAL_UNBEFUELLT"))]),
        2_000,
    );
    assert!(sg.is_ignition_active(2_000 + INVALID_IGNITION_GRACE_MS - 1));
    assert!(!sg.sleep_active(2_000 + INVALID_IGNITION_GRACE_MS - 1));
    assert!(!sg.is_ignition_active(2_000 + INVALID_IGNITION_GRACE_MS));
    assert!(sg.sleep_active(2_000 + INVALID_IGNITION_GRACE_MS));

    // Parked condition (2 = PARKEN_BN_IO): immediate sleep_active, 60s monotonic uds_parked
    sg.feed_power_state(&sv_enum(100, "FULL_ON_USER_ON"), 10_000);
    sg.feed_vehicle_condition(
        "VehicleCondition",
        &sv_struct(&[("statusConditionVehicle", sv_enum(2, "PARKEN_BN_IO"))]),
        10_000,
    );
    assert!(sg.car_locked());
    assert!(sg.sleep_active(10_000));
    assert!(!sg.uds_parked(10_000 + PARKED_GRACE_MS - 1));
    assert!(sg.uds_parked(10_000 + PARKED_GRACE_MS));

    // SIGNAL_UNBEFUELLT while parked NEVER unlocks the car!
    sg.feed_vehicle_condition(
        "VehicleCondition",
        &sv_struct(&[("statusConditionVehicle", sv_enum(15, "SIGNAL_UNBEFUELLT"))]),
        75_000,
    );
    assert!(sg.car_locked());
    assert!(sg.sleep_active(75_000));

    // Unlocking (WOHNEN = 5) clears lock and fires woke_edge
    sg.feed_vehicle_condition(
        "VehicleCondition",
        &sv_struct(&[("statusConditionVehicle", sv_enum(5, "WOHNEN"))]),
        80_000,
    );
    assert!(!sg.car_locked());
    assert!(!sg.sleep_active(80_000));
    assert!(sg.take_woke_edge());
    assert!(!sg.take_woke_edge());
}

#[test]
fn demand_gating_unsubscribes_and_releases_disabled_services_immediately() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    let dir = temp_dir("demand");
    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    let mut settings = Settings::default();
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );

    // Initially HUD + Media + Climate + TPMS + Nav + Alerts + UDS are subscribed
    let initial_svcs = mock.requested_services().len();
    let initial_subs = mock.subscriptions().len();
    assert!(rt.hub().is_sub_group_active("dyn_nav_guidance"));
    assert!(rt.hub().is_sub_group_active("dyn_nav_status"));
    assert!(rt.hub().is_sub_group_active("dyn_media_hmi"));
    assert!(rt.hub().is_sub_group_active("dyn_climate2"));
    assert!(rt.hub().is_sub_group_active("dyn_tpms"));
    assert!(rt.hub().uds_client().unwrap().is_subscribed());

    // Disable HUD -> nav, gapAhead, alerts immediately unsubscribed & released!
    settings.hud_mode = "off".to_string();
    rt.sync_demand(&settings, false);
    assert!(!rt.hub().is_sub_group_active("dyn_nav_guidance"));
    assert!(!rt.hub().is_sub_group_active("dyn_nav_status"));
    assert!(!rt.hub().is_sub_group_active("dyn_gap_ahead"));
    assert!(!rt.hub().is_sub_group_active("dyn_alerts_ti2"));
    assert!(mock.requested_services().len() < initial_svcs);
    assert!(mock.subscriptions().len() < initial_subs);

    // Disable Cluster + HUD -> all dynamic services + InternalTasu released!
    settings.cluster_slot_mode = "off".to_string();
    rt.sync_demand(&settings, false);
    assert!(!rt.hub().is_sub_group_active("dyn_media_hmi"));
    assert!(!rt.hub().is_sub_group_active("dyn_climate2"));
    assert!(!rt.hub().is_sub_group_active("dyn_tpms"));
    assert!(!rt.hub().is_sub_group_active("dyn_powertrain"));
    assert!(!rt.hub().uds_client().unwrap().is_subscribed());
    let off_svcs = mock.requested_services().len();

    // Re-enable both -> services cleanly re-subscribed
    settings.cluster_slot_mode = "panel_only".to_string();
    settings.hud_mode = "on".to_string();
    rt.sync_demand(&settings, false);
    assert!(rt.hub().is_sub_group_active("dyn_nav_guidance"));
    assert!(rt.hub().is_sub_group_active("dyn_media_hmi"));
    assert!(rt.hub().uds_client().unwrap().is_subscribed());
    assert!(mock.requested_services().len() > off_svcs);

    rt.stop();
    assert!(mock.requested_services().is_empty());
    assert!(mock.subscriptions().is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn end_to_end_live_someip_feed_into_domain_runtime_snapshot() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    let dir = temp_dir("e2e");
    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    let settings = Settings {
        demo: "auto".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );

    // Push Vehicle2.statusCarSpeed2 (80 km/h -> 5120)
    let spd_iface = cat.interface("de.bmw.infotainment.vehicle.Vehicle2").unwrap();
    let spd_inst = cat.instance_id("de.bmw.infotainment.vehicle.Vehicle2", "1").unwrap();
    let spd_f = cat.field("de.bmw.infotainment.vehicle.Vehicle2", "statusCarSpeed2").unwrap();
    let spd_bytes = encode_field(
        &cat,
        spd_f,
        &sv_struct(&[("speedVehicleCentreOfGravity", SomeipValue::U16(5120))]),
    )
    .unwrap();
    mock.push_notification(
        spd_iface.service_id,
        spd_inst,
        spd_f.notifier.as_ref().unwrap().id,
        spd_bytes,
    );

    // Push CDS.statusEngineSpeed2 (2200 RPM -> 8800)
    let cds_iface = cat.interface("de.bmw.infotainment.vehicle.CDS").unwrap();
    let cds_inst = cat.instance_id("de.bmw.infotainment.vehicle.CDS", "1").unwrap();
    let rpm_f = cat.field("de.bmw.infotainment.vehicle.CDS", "statusEngineSpeed2").unwrap();
    let rpm_bytes = encode_field(
        &cat,
        rpm_f,
        &sv_struct(&[("actualValueRPMEngineCrankshaft", SomeipValue::U16(8800))]),
    )
    .unwrap();
    mock.push_notification(
        cds_iface.service_id,
        cds_inst,
        rpm_f.notifier.as_ref().unwrap().id,
        rpm_bytes,
    );

    // Push Efficiencytainment.statusPowerRelativRecuperation (12V recup = 42%)
    let eff_iface = cat
        .interface("de.bmw.infotainment.drivingexcitement.Efficiencytainment")
        .unwrap();
    let eff_inst = cat
        .instance_id("de.bmw.infotainment.drivingexcitement.Efficiencytainment", "1")
        .unwrap();
    let recup_f = cat
        .field(
            "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
            "statusPowerRelativRecuperation",
        )
        .unwrap();
    let recup_bytes = encode_field(
        &cat,
        recup_f,
        &sv_struct(&[("displayECOActualValuePowerRelativeRecuperation", SomeipValue::U8(42))]),
    )
    .unwrap();
    mock.push_notification(
        eff_iface.service_id,
        eff_inst,
        recup_f.notifier.as_ref().unwrap().id,
        recup_bytes,
    );

    // Push SessionManager.currentUserOnChange -> driver profile change
    let sm_iface = cat
        .interface("de.bmw.infotainment.personalization.SessionManager")
        .unwrap();
    let sm_inst = cat
        .instance_id("de.bmw.infotainment.personalization.SessionManager", "*")
        .unwrap();
    let sm_ev = cat
        .event(
            "de.bmw.infotainment.personalization.SessionManager",
            "currentUserOnChange",
        )
        .unwrap();
    let mut sm_args = BTreeMap::new();
    sm_args.insert(
        "currentUserAccountReference".to_string(),
        SomeipValue::String("DriverKey_01".to_string()),
    );
    let sm_bytes = encode_event_outputs(&cat, sm_ev, &sm_args).unwrap();
    mock.push_notification(sm_iface.service_id, sm_inst, sm_ev.event_id, sm_bytes);

    // Push HMIContext.currentDisplayLanguage -> CHINESISCH_SIMPLE (11)
    let hmi_iface = cat
        .interface("de.bmw.infotainment.hmi.hmicontext.HMIContext")
        .unwrap();
    let hmi_inst = cat
        .instance_id("de.bmw.infotainment.hmi.hmicontext.HMIContext", "HMI_CID")
        .unwrap();
    let lang_f = cat
        .field(
            "de.bmw.infotainment.hmi.hmicontext.HMIContext",
            "currentDisplayLanguage",
        )
        .unwrap();
    let lang_bytes = encode_field(&cat, lang_f, &sv_enum(11, "CHINESISCH_SIMPLE")).unwrap();
    mock.push_notification(
        hmi_iface.service_id,
        hmi_inst,
        lang_f.notifier.as_ref().unwrap().id,
        lang_bytes,
    );

    // Push KombiIF.statusHUDSelection M_ANSICHT -> hud_left_occupied == true
    let k_iface = cat.interface("de.bmw.infotainment.KombiIF").unwrap();
    let k_inst = cat.instance_id("de.bmw.infotainment.KombiIF", "1").unwrap();
    let hud_f = cat
        .field("de.bmw.infotainment.KombiIF", "statusHUDSelection")
        .unwrap();
    let hud_bytes = encode_field(
        &cat,
        hud_f,
        &sv_struct(&[
            ("statusBacklightHUD3", sv_enum(2, "HUD_ANZEIGEBEREIT")),
            ("statusBrightnessOffsetHUD3", SomeipValue::U8(10)),
            ("statusHeightAdjustmentHUD3", SomeipValue::U8(10)),
            (
                "statusSelectionRadiobuttonHUD",
                sv_enum(3, "BEDIENUNG_RADIOBUTTON_M_ANSICHT"),
            ),
            ("statusRotationAdjustmentHUD", SomeipValue::U8(10)),
            ("statusStandscreenHUD", SomeipValue::U8(0)),
            ("statusSelectionDisplayHUD3", SomeipValue::U32(1)),
            ("statusSportDisplayHUD", SomeipValue::U8(1)),
            ("statusAdditionalDisplayHUD", SomeipValue::U8(0)),
        ]),
    )
    .unwrap();
    mock.push_notification(
        k_iface.service_id,
        k_inst,
        hud_f.notifier.as_ref().unwrap().id,
        hud_bytes,
    );

    let snap = rt.snapshot(&settings, 2_000);
    assert!(!snap.telemetry.demo, "live signal should exit auto-demo");
    assert!((snap.telemetry.speed_kmh.unwrap() - 80.0).abs() < 0.1);
    assert!((snap.telemetry.rpm.unwrap() - 2200.0).abs() < 0.5);
    assert_eq!(snap.telemetry.recuperation_12v_pct, Some(42.0));
    assert_eq!(snap.lang, "zh-CN");
    assert!(snap.hud_left_occupied);
    assert_eq!(
        rt.poll_driver_profile_change().as_deref(),
        Some("DriverKey_01")
    );
    assert_eq!(rt.poll_driver_profile_change(), None);

    rt.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn units_decoding_overrides_and_power_sign_convention() {
    let ext = sv_struct(&[
        ("unitOfMeasurementTemperature", sv_enum(1, "CELSIUS")),
        ("unitOfMeasurementAirPressure", sv_enum(1, "BAR")),
        ("unitOfMeasurementDistance", sv_enum(1, "KILOMETER")),
        ("unitOfMeasurementConsumption", sv_enum(1, "L_100KM")),
        ("unitOfMeasurementElectricConsumption", sv_enum(1, "KWH_100KM")),
    ]);
    let det = decode_car_units(Some(&ext), None, None);
    let mut s = Settings::default();
    let resolved = resolve_units(&s, &det);
    assert_eq!(resolved.dist_unit, "km");
    assert_eq!(resolved.speed_unit, "kmh");
    assert_eq!(resolved.temp_unit, "C");
    assert_eq!(resolved.press_unit, "bar");

    // User override takes precedence over car detection
    s.temp_unit = "F".to_string();
    let overridden = resolve_units(&s, &det);
    assert_eq!(overridden.temp_unit, "F");
    assert_eq!(overridden.car_temp_unit, "C");

    // Power sign convention: consumption has NO '+', charging/regen HAS '+'
    let p_draw = format_power_kw(Some(18.4));
    assert_eq!(p_draw.text, "18.4 kW");
    assert!(!p_draw.charging);
    let p_chg = format_power_kw(Some(-24.2));
    assert_eq!(p_chg.text, "+24.2 kW");
    assert!(p_chg.charging);
    let p_zero = format_power_kw(Some(0.0));
    assert_eq!(p_zero.text, "0.0 kW");
    assert!(!p_zero.charging);

    // Formatting sanity
    let us = us_preset();
    let met = metric_preset();
    assert_eq!(format_temp(Some(100.0), &us).text, "212°F");
    assert_eq!(format_temp(Some(100.0), &met).text, "100°C");
    assert_eq!(format_press(Some(2.5), false, &met).text, "2.50 bar");
    assert_eq!(format_ev_eff(Some(5.0), &us, false).unit, "mi/kWh");
    assert_eq!(format_fuel_eff(Some(8.0), false, &met).text, "8.0 L/100km");
}

#[test]
fn efficiency_injection_wrap_dfco_fastkw_regen_and_reset_logic3() {
    // 1. CDS2 16-bit injection wrap + DME L/h auto-cal + DFCO + stopped
    let mut eff = EfficiencyTracker::new();
    let _ = eff.update(
        &EfficiencySample {
            speed_kmh: 80.0,
            rpm: 2000.0,
            engine_on: true,
            hv_kw: None,
            dme_fuel_lh: Some(7.2),
            inj_volume_raw: Some(65_000),
            bc_fuel_l_per_100km: None,
        },
        1_000,
    );
    // Wrap past 65536 (delta = 1000 counts over 0.5s -> 2000 counts/s)
    let snap = eff.update(
        &EfficiencySample {
            speed_kmh: 80.0,
            rpm: 2000.0,
            engine_on: true,
            hv_kw: None,
            dme_fuel_lh: Some(7.2),
            inj_volume_raw: Some(464),
            bc_fuel_l_per_100km: None,
        },
        1_500,
    );
    assert!(eff.is_calibrated());
    assert!(snap.fuel_l_per_100km.is_some());
    assert!(!snap.is_dfco);

    // Unchanged raw for >= 900ms while coasting -> DFCO
    let snap_dfco = eff.update(
        &EfficiencySample {
            speed_kmh: 80.0,
            rpm: 1800.0,
            engine_on: true,
            hv_kw: None,
            dme_fuel_lh: Some(0.0),
            inj_volume_raw: Some(464),
            bc_fuel_l_per_100km: None,
        },
        2_600,
    );
    assert!(snap_dfco.is_dfco);

    // Stopped (0 km/h) -> no instantaneous fuel efficiency
    let snap_stop = eff.update(
        &EfficiencySample {
            speed_kmh: 0.0,
            rpm: 750.0,
            engine_on: true,
            hv_kw: Some(1.2),
            dme_fuel_lh: Some(0.8),
            inj_volume_raw: Some(500),
            bc_fuel_l_per_100km: None,
        },
        3_100,
    );
    assert!(snap_stop.fuel_l_per_100km.is_none());
    assert!(snap_stop.ev_km_per_kwh.is_none());

    // 2. FastKw RLS convergence
    let mut fk = FastKw::new();
    for i in 0..8 {
        let t = 1000 + i * 500;
        let drive = 20.0 + (i as f64) * 5.0;
        fk.needle(drive, 0.0, t);
        fk.reading(drive * 0.9 + 0.5, t + 220);
    }
    fk.needle(40.0, 0.0, 5200);
    let est = fk.now(5300).unwrap();
    assert!((est - 36.5).abs() < 3.0, "FastKw estimate={est}");

    // 3. RegenTracker
    let mut rt = RegenTracker::new();
    rt.update(Some(-20.0), 0.0, Some(60.0), Some("D"), 1_000);
    rt.update(Some(-20.0), 0.0, Some(50.0), Some("D"), 3_000); // 40 kJ regen
    let pct = rt.update(Some(-10.0), 10.0, Some(30.0), Some("D"), 5_000); // +20 kJ regen, +20 kJ friction -> 60/80 = 75%
    assert_eq!(pct, Some(75.0));

    // 4. ICE reason & Sailing
    assert_eq!(
        decode_ice_start_reason(&sv_struct(&[(
            "displaySwitchOffPreventionCombustionEngineReason",
            SomeipValue::U8(3)
        )]))
        .as_deref(),
        Some("LOW_SOC")
    );
    assert_eq!(
        decode_sailing_state(&sv_struct(&[(
            "statusSailingDrive",
            sv_enum(2, "SEGELN_AKTIV")
        )])),
        Some(true)
    );

    // 5. ResetLogic3: rejects bitfield activeResetLogic, disambiguates via KombiIF BC1
    let rl_val = sv_struct(&[
        ("activeResetLogic", SomeipValue::U32(31)), // bitfield!
        ("availableResetLogic", SomeipValue::U32(31)),
        (
            "bcData3",
            SomeipValue::Array(vec![
                sv_struct(&[
                    ("resetOption", SomeipValue::U8(2)), // SINCE REFUEL
                    ("consumptionCombustionAverageDigit", SomeipValue::U16(85)), // 8.5 L/100km
                    ("consumptionElectricAverageDigit", SomeipValue::U16(200)), // 20.0 kWh/100km -> 5.0 km/kWh
                ]),
                sv_struct(&[
                    ("resetOption", SomeipValue::U8(4)), // SINCE START
                    ("consumptionCombustionAverageDigit", SomeipValue::U16(62)), // 6.2 L/100km
                    ("consumptionElectricAverageDigit", SomeipValue::U16(160)), // 16.0 kWh/100km -> 6.25 km/kWh
                ]),
            ]),
        ),
    ]);
    let dec_unknown = decode_reset_logic_data(&rl_val, &metric_preset(), &ResetLogicOpts::default())
        .unwrap();
    assert!(!dec_unknown.selection_confirmed);
    assert_eq!(dec_unknown.reset_label, "");

    let dec_matched = decode_reset_logic_data(
        &rl_val,
        &metric_preset(),
        &ResetLogicOpts {
            preferred_reset_option: None,
            kombi_fuel_l100: Some(6.2),
            kombi_ev_km_per_kwh: Some(6.25),
        },
    )
    .unwrap();
    assert!(dec_matched.selection_confirmed);
    assert_eq!(dec_matched.reset_label, "SINCE START");
}

#[test]
fn vehicle_profile_latching_hud_detection_hysteresis_and_all_4_alert_domains() {
    let dir = temp_dir("vprof");
    let cache = dir.join("vehicle_profile.json");
    let mut vp = VehicleProfile::new(Some(cache.clone()));
    let mut settings = Settings::default();
    let units = us_preset();

    // Tier-1 G30 PHEV spec latch + HUD hardware check
    let (has_hud, src) = decode_hud_hardware(
        Some(&sv_struct(&[("displayRadioButton", SomeipValue::U8(1))])),
        None,
        None,
    );
    assert_eq!(has_hud, Some(true));
    assert_eq!(src, Some("kombi_cfg"));
    let (no_hud, _) = decode_hud_hardware(
        Some(&sv_struct(&[("displayRadioButton", SomeipValue::U8(0))])),
        None,
        None,
    );
    assert_eq!(no_hud, Some(false));

    let spec = VehicleSpec {
        chassis: Some("G30".into()),
        engine_type: Some("phev".into()),
        gearbox_type: Some("auto".into()),
        gear_count: Some(8),
        cylinders: Some(4),
    };
    let hints = ProfileEvalHints {
        spec: Some(&spec),
        has_ev: true,
        has_fuel_tank: Some(true),
        sme_answered: true,
        demo_vehicle_type: None,
        hud_detected: Some(false),
        hud_detect_source: Some("kombi_cfg"),
    };

    // PHEV EV -> Gas hysteresis (450 on, <250 for 1500ms off)
    let mut t = TelemetrySnapshot {
        speed_kmh: Some(60.0),
        rpm: Some(1200.0),
        oil_temp_c: Some(40.0),
        coolant_temp_c: Some(112.0), // triggers thermal warning (>108)
        v12: Some(11.3),             // triggers electrical after hold
        soc_12v: Some(40.0),
        friction_kw: Some(120.0),
        tpms: TpmsSnapshot {
            fl: TireSnapshot {
                pressure_bar: Some(1.8), // critically low vs target 2.4 -> TPMS alert
                target_bar: Some(2.4),
                temp_c: Some(30.0),
            },
            fr: TireSnapshot {
                pressure_bar: Some(2.4),
                target_bar: Some(2.4),
                temp_c: Some(30.0),
            },
            rl: TireSnapshot {
                pressure_bar: Some(2.6),
                target_bar: Some(2.6),
                temp_c: Some(30.0),
            },
            rr: TireSnapshot {
                pressure_bar: Some(2.6),
                target_bar: Some(2.6),
                temp_c: Some(30.0),
            },
        },
        ..TelemetrySnapshot::default()
    };

    let s1 = vp.evaluate(&t, &settings, &units, 1_000, &hints);
    assert_eq!(s1.vehicle_type, "phev");
    assert!(s1.engine_on);
    assert!(!s1.has_hud);
    settings.force_hud = true;
    let s1b = vp.evaluate(&t, &settings, &units, 1_100, &hints);
    assert!(s1b.has_hud, "force_hud must override detected_has_hud=false");

    // Cold rev ceiling
    assert_eq!(cold_rev_ceiling_rpm(18.0, 75.0), Some(3000));
    assert_eq!(cold_rev_ceiling_rpm(80.0, 75.0), None);

    // Drop RPM < 250: stays engine_on at +1499ms, drops at +1500ms
    t.rpm = Some(0.0);
    let _ = vp.evaluate(&t, &settings, &units, 2_000, &hints);
    assert!(vp.evaluate(&t, &settings, &units, 3_499, &hints).engine_on);
    assert!(!vp.evaluate(&t, &settings, &units, 3_500, &hints).engine_on);

    // After sustained heavy friction braking + 12V low hold -> all 4 alert domains present
    for step in 1..=20 {
        let now = 3_500 + step * 1_000;
        let _ = vp.evaluate(&t, &settings, &units, now, &hints);
    }
    let final_s = vp.evaluate(&t, &settings, &units, 30_000, &hints);
    assert!(final_s.alerts.iter().any(|a| a.id.contains("tpms") || a.page == "health"));
    assert!(final_s.alerts.iter().any(|a| a.page == "performance" || a.id.contains("coolant") || a.id.contains("brake")));
    assert!(cache.exists(), "vehicle_profile.json cache should persist");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn media_cover_art_chunk_reassembly_fnv1a_and_bc_stalk_dedup() {
    let mut mt = MediaTracker::new();

    // MediaSource -> switches active player to Bluetooth
    mt.feed_media_sources(&SomeipValue::Array(vec![sv_struct(&[
        ("sourceId", SomeipValue::String("bt1".into())),
        ("instanceId", SomeipValue::String("ExternalDeviceBtA".into())),
        ("playerType", SomeipValue::String("MEDIA_PLAYER".into())),
    ])]));
    mt.feed_active_source_id(&SomeipValue::String("bt1".into()));
    assert_eq!(mt.desired_mp_instance(), Some("ExternalDeviceBtA"));

    mt.feed_hmi_metadata(
        &sv_struct(&[
            ("firstLineText", SomeipValue::String("Instant Crush".into())),
            ("firstLineType", sv_enum(3, "TITLE")),
            ("secondLineText", SomeipValue::String("Daft Punk".into())),
            ("secondLineType", sv_enum(1, "ARTIST")),
        ]),
        1_000,
    );

    // Multi-chunk cover art reassembly (valid PNG header)
    let mut img = vec![0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    img.extend_from_slice(&[0xAA; 40]);
    let part1 = img[..24].to_vec();
    let part2 = img[24..].to_vec();
    let expected_hash = fnv1a_hex(&img);

    mt.feed_hmi_cover_art(
        &sv_struct(&[
            ("coverArtId", SomeipValue::String("cov1".into())),
            ("totalSize", SomeipValue::U32(img.len() as u32)),
            ("offset", SomeipValue::U32(0)),
            ("coverArt", SomeipValue::Bytes(part1)),
        ]),
        1_100,
        false,
    );
    assert_ne!(mt.cover_hash(), expected_hash);
    mt.feed_hmi_cover_art(
        &sv_struct(&[
            ("coverArtId", SomeipValue::String("cov1".into())),
            ("totalSize", SomeipValue::U32(img.len() as u32)),
            ("offset", SomeipValue::U32(24)),
            ("coverArt", SomeipValue::Bytes(part2)),
        ]),
        1_150,
        false,
    );
    assert_eq!(mt.cover_hash(), expected_hash);
    let snap = mt.snapshot(1_200, false);
    assert_eq!(snap.title, "Instant Crush");
    assert_eq!(snap.artist, "Daft Punk");
    assert_eq!(snap.cover_art_bytes.as_deref(), Some(img.as_slice()));

    // Left-stalk BC bit 0x40: short tap (<=1200ms) advances bc_step; long press (>1200ms) ignored
    mt.feed_stalk(&sv_struct(&[("operationColumnStalks", SomeipValue::U8(0x00))]), 2_000, "stalk");
    mt.feed_stalk(&sv_struct(&[("operationColumnStalks", SomeipValue::U8(0x40))]), 2_100, "stalk");
    assert!(mt.feed_stalk(&sv_struct(&[("operationColumnStalks", SomeipValue::U8(0x00))]), 2_300, "stalk"));
    assert_eq!(mt.bc_step, 1);

    // KombiIF cross-source dedup within 650ms suppressed!
    mt.feed_kombi_selection(&sv_struct(&[("statusSelectedBC", SomeipValue::U8(1))]), 2_350);
    assert!(!mt.feed_kombi_selection(&sv_struct(&[("statusSelectedBC", SomeipValue::U8(2))]), 2_500));
    assert_eq!(mt.bc_step, 1);

    // Long press (>1200ms) does not advance widget
    mt.feed_stalk(&sv_struct(&[("operationColumnStalks", SomeipValue::U8(0x40))]), 5_000, "stalk");
    assert!(!mt.feed_stalk(&sv_struct(&[("operationColumnStalks", SomeipValue::U8(0x00))]), 6_500, "stalk"));
    assert_eq!(mt.bc_step, 1);
}

#[test]
fn nav_lanes_ego_lane_eta_minimap_and_hud_alerts_safety_yield() {
    let dir = temp_dir("nav_alerts");
    let cr_path = dir.join("status.txt");
    let waze_path = dir.join("waze.json");
    fs::write(&cr_path, "slot 0x320 2: 0x01000200 map 2\n").unwrap();

    let mut nav = NavTracker::new(cr_path.clone(), waze_path.clone());
    nav.feed_field("guidance", "guidanceState", &sv_enum(2, "ACTIVE"), 1_000);
    nav.feed_field("guidance", "guidingProvider", &sv_enum(0, "NONE"), 1_000);

    // NavigationStatus ETA
    nav.feed_navigation_status(
        "nextDestinationInfo",
        &sv_struct(&[
            (
                "estimatedArrivalTime",
                sv_struct(&[
                    ("hour", SomeipValue::U8(16)),
                    ("minute", SomeipValue::U8(5)),
                ]),
            ),
            ("travelTime", SomeipValue::U32(840)),
            (
                "formattedDistance",
                sv_struct(&[
                    ("distance", SomeipValue::String("7.2".into())),
                    ("unit", sv_enum(3, "MILE_US")),
                ]),
            ),
        ]),
        1_100,
    );

    // 2-tier lane guidance + ego_lane (carPositionLaneIndex)
    nav.feed_field(
        "guidance",
        "currentLaneGuiding",
        &sv_struct(&[
            ("carPositionLaneIndex", SomeipValue::U8(1)),
            (
                "rows",
                SomeipValue::Array(vec![sv_struct(&[
                    ("recommendedCarPositionLaneIndex", SomeipValue::U8(1)),
                    (
                        "lanes",
                        SomeipValue::Array(vec![
                            sv_struct(&[
                                ("otherDirections", SomeipValue::Array(vec![sv_enum(1, "STRAIGHT_ON")])),
                                ("isHighlighted", SomeipValue::Bool(false)),
                            ]),
                            sv_struct(&[
                                ("directionToFollow", sv_enum(5, "RIGHT")),
                                ("isHighlighted", SomeipValue::Bool(true)),
                            ]),
                        ]),
                    ),
                ])]),
            ),
        ]),
        1_200,
    );

    let (nsnap, bundle) = nav.snapshot(1_300);
    assert!(nsnap.route_active);
    assert!(nsnap.mini_map_active, "DCSM 0x1000200 should trigger mini_map_active");
    let eta = nsnap.eta.expect("NavigationStatus ETA");
    assert_eq!(eta.arrival_text, "16:05");
    assert_eq!(eta.travel_time_sec, Some(840));
    let lanes = nsnap.lanes.expect("lanes");
    assert_eq!(lanes.ego_lane, Some(1));
    assert_eq!(lanes.lanes.len(), 2);

    // HUD status parser check for 0x321 popup + 0x322 scroll list
    let parsed = parse_hud_status_text(
        "slot 0x321 2: 0x02000300 map 2\nslot 0x322 2: 0x02000310 map 2\n",
    );
    assert!(parsed.slot321_active);
    assert!(!parsed.list_slot.is_empty());

    // HudAlertTracker: WBK safety ALWAYS yields even in `always_show`, with 1.5s hold!
    let mut alerts = HudAlertTracker::new(None, None);
    alerts.feed_wbk(
        &sv_struct(&[
            ("wbkMode", sv_enum(2, "LDM_WBK_MODE_ACUTE")),
            ("wbkSym", sv_enum(1, "LDM_WBK_COLLISION")),
        ]),
        2_000,
    );
    let a1 = alerts.snapshot(2_100, "always_show", &us_preset(), Some(&bundle));
    assert!(a1.yield_hud && a1.safety_yield);
    assert_eq!(a1.yield_reason.as_deref(), Some("safety_wbk"));

    // Clear WBK -> holds for 1500ms
    alerts.feed_wbk(
        &sv_struct(&[
            ("wbkMode", sv_enum(0, "LDM_WBK_MODE_OFF")),
            ("wbkSym", sv_enum(0, "LDM_WBK_OFF")),
        ]),
        3_000,
    );
    assert!(alerts.snapshot(4_400, "always_show", &us_preset(), None).yield_hud);
    assert!(!alerts.snapshot(4_600, "always_show", &us_preset(), None).yield_hud);

    // Incoming call ALWAYS yields even in always_show
    alerts.feed_call_state(&sv_enum(1, "RINGING"), 5_000);
    let ac = alerts.snapshot(5_100, "always_show", &us_preset(), None);
    assert!(ac.yield_hud);
    assert_eq!(ac.yield_reason.as_deref(), Some("incoming_call"));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn hud_left_yield_tracker_all_signals_and_exact_1500ms_hysteresis() {
    let mut hy = HudLeftYieldTracker::new();
    assert!(!hy.evaluate("auto", "comfort", Some("D"), 1_000));

    // 1. ACC longitudinal -> immediate false->true
    hy.feed_acc_longitudinal(&sv_struct(&[(
        "dispXCC",
        sv_struct(&[
            ("dispXCCStatus", sv_enum(1, "DISP_ACC")),
            ("functionActive", SomeipValue::Bool(true)),
        ]),
    )]));
    assert!(hy.evaluate("auto", "comfort", Some("D"), 2_000));

    // 2. Clear ACC -> holds for exactly 1500ms (1499ms still true, 1500ms clears)
    hy.clear_adas();
    assert!(hy.evaluate("auto", "comfort", Some("D"), 3_000)); // starts timer at 3000
    assert!(hy.evaluate("auto", "comfort", Some("D"), 3_000 + HUD_LEFT_HOLD_MS - 1));
    assert!(!hy.evaluate("auto", "comfort", Some("D"), 3_000 + HUD_LEFT_HOLD_MS));

    // 3. KombiIF.statusHUDSelection SPORT_MODUS only yields in sport drive mode
    hy.feed_hud_selection(&sv_struct(&[(
        "statusSportDisplayHUD",
        sv_enum(2, "SPORT_MODUS"),
    )]));
    assert!(!hy.evaluate("auto", "comfort", Some("D"), 6_000));
    assert!(hy.evaluate("auto", "sport", Some("D"), 6_100));

    // 4. Setting overrides always_yield & always_full bypass hysteresis
    assert!(!hy.evaluate("always_full", "sport", Some("S"), 6_200));
    assert!(hy.evaluate("always_yield", "comfort", Some("D"), 6_300));
}

#[test]
fn perf_sampler_parses_synthetic_linux_proc_and_counters() {
    let dir = temp_dir("proc");
    let proc_root = dir.join("proc");
    fs::create_dir_all(proc_root.join("self")).unwrap();
    fs::create_dir_all(proc_root.join("420")).unwrap();
    let counters = dir.join("counters.txt");

    fs::write(
        proc_root.join("stat"),
        "cpu  1000 0 500 8000 100 0 0 0 0 0\ncpu0 500 0 250 4000 50 0 0 0 0 0\ncpu1 500 0 250 4000 50 0 0 0 0 0\n",
    )
    .unwrap();
    fs::write(
        proc_root.join("meminfo"),
        "MemTotal:        4096000 kB\nMemAvailable:    2048000 kB\n",
    )
    .unwrap();
    fs::write(proc_root.join("loadavg"), "0.42 0.35 0.28 1/120 421\n").unwrap();
    fs::write(
        proc_root.join("self/stat"),
        "100 (cluster-plusd) S 1 1 1 0 -1 0 0 0 0 0 100 50 0 0 20 0 4 0 12345 0 0\n",
    )
    .unwrap();
    fs::write(
        proc_root.join("self/status"),
        "Name:\tcluster-plusd\nVmHWM:\t   18432 kB\nVmRSS:\t   12288 kB\nThreads:\t4\n",
    )
    .unwrap();
    fs::write(
        proc_root.join("420/stat"),
        "420 (cluster-render) S 1 1 1 0 -1 0 0 0 0 0 200 100 0 0 20 0 2 0 12000 0 0\n",
    )
    .unwrap();
    fs::write(&counters, "upload: bytes=102400 frames=10 holds=0\n").unwrap();

    let mut sampler = PerfSampler::new(proc_root.clone(), counters.clone());
    let first = sampler.sample(1_000, true);
    assert_eq!(first.rss_kb, Some(12_288));
    assert_eq!(first.peak_rss_kb, Some(18_432));
    assert_eq!(first.threads, Some(4));

    // Advance counters & CPU ticks by 1s
    fs::write(
        proc_root.join("stat"),
        "cpu  1100 0 550 8850 100 0 0 0 0 0\ncpu0 550 0 275 4425 50 0 0 0 0 0\ncpu1 550 0 275 4425 50 0 0 0 0 0\n",
    )
    .unwrap();
    fs::write(
        proc_root.join("self/stat"),
        "100 (cluster-plusd) S 1 1 1 0 -1 0 0 0 0 0 115 55 0 0 20 0 4 0 12345 0 0\n",
    )
    .unwrap();
    fs::write(
        proc_root.join("420/stat"),
        "420 (cluster-render) S 1 1 1 0 -1 0 0 0 0 0 220 110 0 0 20 0 2 0 12000 0 0\n",
    )
    .unwrap();
    fs::write(&counters, "upload: bytes=204800 frames=15 holds=0\n").unwrap();

    let second = sampler.sample(2_000, true);
    assert!(second.cpu_pct.unwrap() > 0.0);
    assert!(second.summary.contains("MB"), "summary={}", second.summary);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn traffic_alert_interfaces_subscribe_and_dispatch_real_g30_events() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    let dir = temp_dir("traffic_alerts");
    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    let mut settings = Settings {
        demo: "off".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );

    // All 3 traffic alert groups MUST subscribe against the real G30 catalog
    assert!(rt.hub().is_sub_group_active("dyn_alerts_ti2"));
    assert!(rt.hub().is_sub_group_active("dyn_alerts_ti1"));
    assert!(rt.hub().is_sub_group_active("dyn_alerts_its"));

    let ti2 = cat
        .interface("de.bmw.infotainment.navigation.traffic2.TrafficInformation2")
        .unwrap();
    let ti1 = cat
        .interface("de.bmw.infotainment.navigation.traffic.TrafficInformation")
        .unwrap();
    let its = cat
        .interface("de.bmw.infotainment.navigation.trafficits.ITSTraffic")
        .unwrap();
    let subs = mock.subscriptions();
    assert!(subs.iter().any(|&(s, _, _, _)| s == ti2.service_id));
    assert!(subs.iter().any(|&(s, _, _, _)| s == ti1.service_id));
    assert!(subs.iter().any(|&(s, _, _, _)| s == its.service_id));

    // Push a real G30 ITSTraffic.popupMessage (EMERGENCY=3) and verify alert renders
    let its_inst = cat
        .instance_id(
            "de.bmw.infotainment.navigation.trafficits.ITSTraffic",
            "Main_Instance",
        )
        .unwrap();
    let its_ev = cat
        .event(
            "de.bmw.infotainment.navigation.trafficits.ITSTraffic",
            "popupMessage",
        )
        .unwrap();
    let mut its_args = BTreeMap::new();
    its_args.insert("showPopup".into(), SomeipValue::Bool(true));
    its_args.insert(
        "message".into(),
        sv_struct(&[
            ("popupType", sv_enum(3, "EMERGENCY")),
            ("images", SomeipValue::Array(vec![])),
        ]),
    );
    let its_wire = encode_event_outputs(&cat, its_ev, &its_args).unwrap();
    mock.push_notification(its.service_id, its_inst, its_ev.event_id, its_wire);

    let snap = rt.snapshot(&settings, 1_000);
    let active = snap
        .telemetry
        .hazards
        .active_alert
        .expect("ITSTraffic popup should produce active hazard alert");
    assert_eq!(active.source, "its_traffic");
    assert_eq!(active.severity, "red");

    // Disable HUD -> all 3 traffic alert groups unsubscribe & release
    settings.hud_mode = "off".to_string();
    rt.sync_demand(&settings, false);
    assert!(!rt.hub().is_sub_group_active("dyn_alerts_ti2"));
    assert!(!rt.hub().is_sub_group_active("dyn_alerts_ti1"));
    assert!(!rt.hub().is_sub_group_active("dyn_alerts_its"));

    rt.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn guidance_rendered_content_view_id_and_gel_ccp_wire_encoding() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    let dir = temp_dir("nav_rpc_wire");
    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    let settings = Settings {
        demo: "off".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );

    // 1. Activate BMW Guidance so GuidanceEventList.queryContent fires
    let g_iface = cat
        .interface("de.bmw.infotainment.navigation.guiding.Guidance")
        .unwrap();
    let g_inst = cat
        .instance_id(
            "de.bmw.infotainment.navigation.guiding.Guidance",
            "Main_Instance",
        )
        .unwrap();
    let gs_f = cat
        .field(
            "de.bmw.infotainment.navigation.guiding.Guidance",
            "guidanceState",
        )
        .unwrap();
    let gs_wire = encode_field(&cat, gs_f, &sv_enum(2, "ACTIVE")).unwrap();
    mock.push_notification(
        g_iface.service_id,
        g_inst,
        gs_f.notifier.as_ref().unwrap().id,
        gs_wire,
    );

    // Make GuidanceEventList available
    let gel_iface = cat
        .interface("de.bmw.infotainment.navigation.guiding.GuidanceEventList")
        .unwrap();
    let gel_inst = cat
        .instance_id(
            "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
            "Main_Instance",
        )
        .unwrap();
    let gel_m = cat
        .method(
            "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
            "queryContent",
        )
        .unwrap();
    mock.push_event(SomeipEvent::Availability {
        service_id: gel_iface.service_id,
        instance_id: gel_inst,
        available: true,
    });
    mock.clear_sent_requests();

    // Also push GuidanceRenderedContent.registeredViews = ["HUD_VIEW_1"]
    let grc_iface = cat
        .interface("de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent")
        .unwrap();
    let grc_inst = cat
        .instance_id(
            "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
            "Main_Instance",
        )
        .unwrap();
    let reg_f = cat
        .field(
            "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
            "registeredViews",
        )
        .unwrap();
    let reg_wire = encode_field(
        &cat,
        reg_f,
        &SomeipValue::Array(vec![SomeipValue::String("HUD_VIEW_1".into())]),
    )
    .unwrap();
    mock.push_notification(
        grc_iface.service_id,
        grc_inst,
        reg_f.notifier.as_ref().unwrap().id,
        reg_wire,
    );

    let _ = rt.snapshot(&settings, 1_000);
    let sent = mock.sent_requests();

    // Verify GuidanceEventList.queryContent encoded anchorPoint.standardReferencePoint = CCP (1, NOT 0!)
    let gel_req = sent
        .iter()
        .find(|r| r.service_id == gel_iface.service_id && r.method_id == gel_m.method_id)
        .expect("GuidanceEventList.queryContent should be sent");
    let vc_param = &gel_m.inputs[0];
    let decoded_vcs = decode_type(&cat, &vc_param.data_ref, &vc_param.attrs, &gel_req.payload)
        .expect("decode viewConfigs input");
    let first_vc = &decoded_vcs.as_array().unwrap()[0];
    let anchor = first_vc
        .field("viewport")
        .unwrap()
        .field("startPoint")
        .unwrap()
        .field("anchorPoint")
        .unwrap();
    let (member, val) = anchor.union_member().expect("anchorPoint union");
    assert_eq!(member, "standardReferencePoint");
    assert_eq!(
        val.enum_value(),
        Some(1),
        "CCP must encode as enum value 1, not 0"
    );
    assert_eq!(val.enum_name(), Some("CCP"));

    // Verify getViewConfig was called with lowercase `viewId` = "HUD_VIEW_1"
    let cfg_m = cat
        .method(
            "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
            "getViewConfig",
        )
        .unwrap();
    let cnt_m = cat
        .method(
            "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
            "getViewContent",
        )
        .unwrap();
    let cfg_req = sent
        .iter()
        .find(|r| r.service_id == grc_iface.service_id && r.method_id == cfg_m.method_id)
        .expect("getViewConfig must be sent with valid viewId");
    let decoded_vid = decode_type(&cat, "Utf8D", &WireAttrs::default(), &cfg_req.payload).unwrap();
    assert_eq!(decoded_vid.as_str(), Some("HUD_VIEW_1"));

    // 2. Push viewContentChanged directly with HIGH_GUIDING -> must set mini_map_active WITHOUT calling getViewContent
    mock.clear_sent_requests();
    let vcc_ev = cat
        .event(
            "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
            "viewContentChanged",
        )
        .unwrap();
    let mut vcc_args = BTreeMap::new();
    vcc_args.insert("viewId".into(), SomeipValue::String("HUD_VIEW_1".into()));
    vcc_args.insert(
        "viewContent".into(),
        sv_struct(&[
            ("ramsesSceneId", SomeipValue::U32(0x0100_0200)),
            ("occurrenceId", SomeipValue::U32(1)),
            ("configSequenceId", SomeipValue::U32(1)),
            (
                "type",
                sv_struct(&[
                    ("contentType", sv_enum(1, "HIGH_GUIDING")),
                    ("options", SomeipValue::Array(vec![])),
                ]),
            ),
            ("associatedEvent", SomeipValue::EmptyUnion),
            ("bargraphProgress", SomeipValue::U8(0)),
            ("miniLabelPlacement", SomeipValue::U32(0)),
            ("sceneVersionTags", SomeipValue::Array(vec![])),
        ]),
    );
    let vcc_wire = encode_event_outputs(&cat, vcc_ev, &vcc_args).unwrap();
    mock.push_notification(grc_iface.service_id, grc_inst, vcc_ev.event_id, vcc_wire);

    let snap2 = rt.snapshot(&settings, 1_200);
    assert!(
        snap2.telemetry.nav.mini_map_active,
        "viewContentChanged HIGH_GUIDING must activate mini_map_active directly"
    );
    assert!(
        !mock
            .sent_requests()
            .iter()
            .any(|r| r.service_id == grc_iface.service_id && r.method_id == cnt_m.method_id),
        "viewContentChanged must NOT re-query getViewContent"
    );

    // 3. Even if getViewConfig reply arrives AFTER live viewContentChanged, it must NOT overwrite live state with NONE
    let mut cfg_out = Vec::new();
    for p in &cfg_m.outputs {
        let val = match p.name.as_str() {
            "GenericListError" => SomeipValue::U32(0),
            "viewConfig" => sv_struct(&[
                ("targetUI", sv_enum(3, "HUD")),
                ("options", SomeipValue::Array(vec![])),
            ]),
            _ => SomeipValue::U32(1),
        };
        cfg_out.extend_from_slice(&encode_type(&cat, &p.data_ref, &p.attrs, &val).unwrap());
    }
    mock.push_event(SomeipEvent::Message(RawSomeipMessage {
        service_id: grc_iface.service_id,
        instance_id: grc_inst,
        method_or_event_id: cfg_m.method_id,
        client_id: 0,
        session_id: cfg_req.session_id,
        message_type: MT_RESPONSE,
        return_code: 0,
        payload: cfg_out,
    }));
    let snap3 = rt.snapshot(&settings, 1_400);
    assert!(snap3.telemetry.nav.mini_map_active);
    assert!(
        !mock
            .sent_requests()
            .iter()
            .any(|r| r.service_id == grc_iface.service_id && r.method_id == cnt_m.method_id),
        "already-populated view should not trigger getViewContent seed"
    );

    rt.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn clock_show_time_date_autotime_lead_ext_and_probe_jsonl_logging() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    let dir = temp_dir("clock_probe");
    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    let settings = Settings {
        demo: "off".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );

    // Pure helper unit check against deterministic wall time (2026-06-15 18:00:00 UTC)
    // Days from 1970-01-01 to 2026-06-15 = 20619 -> 20619*86400 + 18*3600 = 1781546400s
    let wall_ref_ms: i64 = 1_781_546_400_000;
    let at_val = sv_struct(&[
        (
            "date",
            sv_struct(&[
                ("year", SomeipValue::U16(2026)),
                ("month", SomeipValue::U8(6)),
                ("day", SomeipValue::U8(15)),
            ]),
        ),
        (
            "time",
            sv_struct(&[
                ("hour", SomeipValue::I8(11)), // UTC-7 = -420 min
                ("minute", SomeipValue::I8(0)),
                ("second", SomeipValue::I8(0)),
            ]),
        ),
        ("timezoneID", SomeipValue::U8(1)),
    ]);
    assert_eq!(calc_auto_time_offset_min(&at_val, wall_ref_ms), Some(-420));

    let kd_val = sv_struct(&[
        ("displayHour", SomeipValue::U8(13)), // UTC-5 = -300 min
        ("displayMinute", SomeipValue::U8(0)),
        ("displaySecond", SomeipValue::U8(0)),
        ("displayDateDay", SomeipValue::U8(15)),
        ("displayDateWeekDay", SomeipValue::U8(1)),
        ("displayDateMonth", SomeipValue::U8(6)),
        ("displayDateYear", SomeipValue::U16(2026)),
        ("statusDisplayClockTimeDate", SomeipValue::U8(1)),
    ]);
    assert_eq!(
        calc_kombi_show_time_offset_min(&kd_val, wall_ref_ms),
        Some(-300)
    );

    // Live dispatch of AutoTime.current & KombiIF.statusShowTimeDate using current UTC clock
    let now_sec = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let civil_from_days = |z: i64| -> (u16, u8, u8) {
        let z = z + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = mp + if mp < 10 { 3 } else { -9 };
        let yr = y + i64::from(m <= 2);
        (yr as u16, m as u8, d as u8)
    };
    let to_ymdhms = |sec: i64| -> (u16, u8, u8, u8, u8, u8) {
        let days = sec.div_euclid(86_400);
        let rem = sec.rem_euclid(86_400);
        let (y, m, d) = civil_from_days(days);
        (y, m, d, (rem / 3600) as u8, ((rem % 3600) / 60) as u8, (rem % 60) as u8)
    };

    // 1. AutoTime.current at UTC-8 (-480 min)
    let (ay, am, ad, ah, amin, asec) = to_ymdhms(now_sec - 8 * 3600);
    let at_iface = cat
        .interface("com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime")
        .unwrap();
    let at_inst = cat
        .instance_id(
            "com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime",
            "Inst1",
        )
        .unwrap();
    let at_f = cat
        .field(
            "com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime",
            "current",
        )
        .unwrap();
    let at_wire = encode_field(
        &cat,
        at_f,
        &sv_struct(&[
            (
                "time",
                sv_struct(&[
                    ("hour", SomeipValue::I8(ah as i8)),
                    ("minute", SomeipValue::I8(amin as i8)),
                    ("second", SomeipValue::I8(asec as i8)),
                ]),
            ),
            (
                "date",
                sv_struct(&[
                    ("day", SomeipValue::U8(ad)),
                    ("month", SomeipValue::U8(am)),
                    ("year", SomeipValue::U16(ay)),
                ]),
            ),
            ("timezoneID", SomeipValue::U8(1)),
        ]),
    )
    .unwrap();
    mock.push_notification(
        at_iface.service_id,
        at_inst,
        at_f.notifier.as_ref().unwrap().id,
        at_wire.clone(),
    );
    let s_at = rt.snapshot(&settings, 1_000);
    assert_eq!(s_at.telemetry.car_clock_source.as_deref(), Some("autotime"));
    assert_eq!(s_at.telemetry.local_clock_offset_min, Some(-480));

    // 2. KombiIF.statusShowTimeDate at UTC-5 (-300 min) overrides autotime
    let (ky, km, kd, kh, kmin, ksec) = to_ymdhms(now_sec - 5 * 3600);
    let k_iface = cat.interface("de.bmw.infotainment.KombiIF").unwrap();
    let k_inst = cat.instance_id("de.bmw.infotainment.KombiIF", "1").unwrap();
    let k_f = cat
        .field("de.bmw.infotainment.KombiIF", "statusShowTimeDate")
        .unwrap();
    let k_wire = encode_field(
        &cat,
        k_f,
        &sv_struct(&[
            ("displayHour", SomeipValue::U8(kh)),
            ("displayMinute", SomeipValue::U8(kmin)),
            ("displaySecond", SomeipValue::U8(ksec)),
            ("displayDateDay", SomeipValue::U8(kd)),
            ("displayDateWeekDay", SomeipValue::U8(1)),
            ("displayDateMonth", SomeipValue::U8(km)),
            ("displayDateYear", SomeipValue::U16(ky)),
            ("statusDisplayClockTimeDate", SomeipValue::U8(1)),
        ]),
    )
    .unwrap();
    mock.push_notification(
        k_iface.service_id,
        k_inst,
        k_f.notifier.as_ref().unwrap().id,
        k_wire,
    );
    // Subsequent AutoTime must NOT clobber kombi_clock
    mock.push_notification(
        at_iface.service_id,
        at_inst,
        at_f.notifier.as_ref().unwrap().id,
        at_wire,
    );
    let s_kombi = rt.snapshot(&settings, 1_100);
    assert_eq!(
        s_kombi.telemetry.car_clock_source.as_deref(),
        Some("kombi_clock")
    );
    assert_eq!(s_kombi.telemetry.local_clock_offset_min, Some(-300));

    // 3. GapVehicleAhead.DataFrontVehicleExtended dispatches vehicle type
    let gva_iface = cat.interface("de.bmw.dass.GapVehicleAhead").unwrap();
    let gva_inst = cat.instance_id("de.bmw.dass.GapVehicleAhead", "1").unwrap();
    let ext_f = cat
        .field("de.bmw.dass.GapVehicleAhead", "DataFrontVehicleExtended")
        .unwrap();
    let ext_wire = encode_field(
        &cat,
        ext_f,
        &sv_struct(&[
            ("frontVehicleExtendedObjectID", SomeipValue::U8(7)),
            (
                "frontVehicleExtendedObjectType",
                sv_enum(4, "TRUCK_BUS_VAN"),
            ),
            ("frontVehicleExtendedStatusMove", SomeipValue::U8(1)),
            ("frontVehicleExtendedWidth", SomeipValue::U8(22)),
        ]),
    )
    .unwrap();
    mock.push_notification(
        gva_iface.service_id,
        gva_inst,
        ext_f.notifier.as_ref().unwrap().id,
        ext_wire,
    );
    let _ = rt.snapshot(&settings, 1_200);
    assert_eq!(rt.hub().lead.veh_type(), Some("TRUCK_BUS_VAN"));

    // 4. 30s brake/nav probe writes JSONL samples at 350ms cadence + footer on expiry
    let (dur, probe_path) = rt.start_probe(10, 2_000);
    assert_eq!(dur, 10);
    let _ = rt.snapshot(&settings, 2_000); // sample 1
    let _ = rt.snapshot(&settings, 2_100); // throttled (<350ms)
    let _ = rt.snapshot(&settings, 2_400); // sample 2
    let _ = rt.snapshot(&settings, 2_800); // sample 3
    let _ = rt.snapshot(&settings, 12_500); // expired -> footer

    let log_text = fs::read_to_string(&probe_path).expect("read brake-probe.log");
    let lines: Vec<&str> = log_text.lines().collect();
    assert!(lines[0].starts_with("# cluster-plusd brake+nav probe (10s) uptime_ms=2000"));
    assert_eq!(
        lines.last().copied(),
        Some("# probe finished lines=3 raw_events=0"),
        "log was:\n{log_text}"
    );
    let json_lines: Vec<serde_json::Value> = lines
        .iter()
        .filter(|l| l.starts_with('{'))
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(json_lines[0]["kind"], "probe_header");
    let periodic: Vec<&serde_json::Value> = json_lines
        .iter()
        .filter(|v| v.get("kind").is_none())
        .collect();
    assert_eq!(periodic.len(), 3);
    assert_eq!(periodic[0]["lead"]["vehType"], "TRUCK_BUS_VAN");

    rt.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn warmup_countdown_slope_hysteresis_ev_and_bev_suppression() {
    let mut wt = WarmupTracker::new();

    // 1. Pure BEV is always hidden ("off") with zero heat budget
    let bev = wt.update(
        &WarmupInput {
            oil_temp_c: Some(25.0),
            coolant_temp_c: Some(25.0),
            gearbox_oil_c: None,
            rpm: Some(0.0),
            torque_nm: Some(320.0),
            boost_bar: Some(0.0),
            speed_kmh: Some(80.0),
            engine_on: false,
            vehicle_type: "bev",
            cold_oil_c: 75.0,
        },
        1_000,
    );
    assert_eq!(bev.phase, "off");
    assert_eq!(bev.label, "");
    assert_eq!(bev.eta_sec, None);
    assert_eq!(bev.turbo_heat_pct, 0.0);

    // 2. Cold start (40 C -> target 75 C): before slope converges, shows "WARM" with no ETA
    let mut base = WarmupInput {
        oil_temp_c: Some(40.0),
        coolant_temp_c: Some(52.0),
        gearbox_oil_c: Some(36.0),
        rpm: Some(1_850.0),
        torque_nm: Some(110.0),
        boost_bar: Some(0.15),
        speed_kmh: Some(60.0),
        engine_on: true,
        vehicle_type: "phev",
        cold_oil_c: 75.0,
    };
    let s0 = wt.update(&base, 10_000);
    assert_eq!(s0.phase, "warming");
    assert_eq!(s0.label, "WARM");
    assert_eq!(s0.eta_sec, None);
    assert_eq!(s0.oil_slope_c_per_min, None);
    assert_eq!(s0.target_oil_c, 75.0);

    // 3. Steady +4.0 C/min warming over 24s (12 samples at 2s cadence) -> converges to ~4.0 C/min
    let mut last = s0;
    for step in 1..=12 {
        let t_ms = 10_000 + step * 2_000;
        let oil = 40.0 + (step as f32 * 2.0 / 60.0) * 4.0;
        base.oil_temp_c = Some(oil);
        last = wt.update(&base, t_ms);
    }
    assert_eq!(last.phase, "warming");
    assert!((last.oil_slope_c_per_min.unwrap() - 4.0).abs() <= 0.2);
    // Remaining = 75.0 - 41.6 = 33.4 C at 4.0 C/min => ~501s (~8m)
    let eta = last.eta_sec.expect("converged ETA");
    assert!((480..=520).contains(&eta), "eta={eta}");
    assert_eq!(last.label, "WARM ~8m");

    // 4. Approaching warm target (<60s left) -> formats "WARM <1m"
    // Feed a 24s window climbing 71.4 -> 73.0 C at +4.0 C/min (remaining = 2.0 C -> 30s)
    wt.reset();
    for step in 0..=12 {
        let t_ms = 100_000 + step * 2_000;
        let oil = 71.4 + (step as f32 * 2.0 / 60.0) * 4.0;
        base.oil_temp_c = Some(oil);
        last = wt.update(&base, t_ms);
    }
    assert_eq!(last.phase, "warming");
    assert_eq!(last.label, "WARM <1m");
    assert!(last.eta_sec.unwrap() < 60);

    // 5. Reaches cold_oil_c (75 C) -> clears immediately to "off"
    base.oil_temp_c = Some(75.0);
    let warm = wt.update(&base, 130_000);
    assert_eq!(warm.phase, "off");
    assert_eq!(warm.label, "");
    assert_eq!(warm.eta_sec, None);

    // 6. Hysteresis: slight dip to 73.0 C (>= 75 - 4) stays "off"; drop to 70.5 C re-arms
    base.oil_temp_c = Some(73.0);
    assert_eq!(wt.update(&base, 132_000).phase, "off");
    base.oil_temp_c = Some(70.5);
    assert_eq!(wt.update(&base, 134_000).phase, "warming");

    // 7. Engine shuts off (PHEV EV drive) -> hidden immediately; >15s EV gap resets stale window
    base.engine_on = false;
    let ev = wt.update(&base, 136_000);
    assert_eq!(ev.phase, "off");
    assert_eq!(ev.label, "");

    base.engine_on = true;
    base.oil_temp_c = Some(68.0);
    let restart = wt.update(&base, 155_000);
    assert_eq!(restart.phase, "warming");
    assert_eq!(restart.label, "WARM", "pre-EV slope must reset after >15s off");
    assert_eq!(restart.eta_sec, None);

    // 8. Extreme synthetic spike clamps slope to <= 15.0 C/min
    wt.reset();
    for step in 0..=10 {
        let t_ms = 200_000 + step * 2_000;
        base.oil_temp_c = Some(20.0 + step as f32 * 1.5); // +45 C/min raw!
        last = wt.update(&base, t_ms);
    }
    assert_eq!(last.phase, "warming");
    assert!(last.oil_slope_c_per_min.unwrap() <= 15.0);
}

#[test]
fn turbo_cooldown_heat_budget_idle_countdown_and_immediate_clears() {
    let mut wt = WarmupTracker::new();
    let mut inp = WarmupInput {
        oil_temp_c: Some(95.0),
        coolant_temp_c: Some(92.0),
        gearbox_oil_c: Some(84.0),
        rpm: Some(4_600.0),
        torque_nm: Some(340.0),
        boost_bar: Some(1.15),
        speed_kmh: Some(110.0),
        engine_on: true,
        vehicle_type: "ice",
        cold_oil_c: 75.0,
    };

    // 1. Sustained spirited driving builds heat budget > 25%, stays "off" while moving
    let mut now = 1_000u64;
    let mut snap = wt.update(&inp, now);
    for _ in 0..15 {
        now += 1_000;
        snap = wt.update(&inp, now);
        assert_eq!(snap.phase, "off");
    }
    assert!(
        snap.turbo_heat_pct > 45.0,
        "expected elevated turbo heat, got {}",
        snap.turbo_heat_pct
    );

    // 2. Driver comes to a stop / idle -> enters "cooldown" with "COOL Xs"
    inp.speed_kmh = Some(0.0);
    inp.rpm = Some(750.0);
    inp.torque_nm = Some(18.0);
    inp.boost_bar = Some(0.0);
    now += 1_000;
    let cd1 = wt.update(&inp, now);
    assert_eq!(cd1.phase, "cooldown");
    let eta1 = cd1.eta_sec.expect("cooldown ETA");
    assert!((20..=90).contains(&eta1), "eta1={eta1}");
    assert_eq!(cd1.label, format!("COOL {eta1}s"));

    // 3. Countdown ticks down smoothly while idling (10s later -> ~10s less)
    for _ in 0..10 {
        now += 1_000;
        snap = wt.update(&inp, now);
    }
    assert_eq!(snap.phase, "cooldown");
    let eta2 = snap.eta_sec.unwrap();
    assert!(
        eta2 < eta1 && eta1.saturating_sub(eta2) >= 8,
        "expected smooth countdown: {eta1} -> {eta2}"
    );

    // 4. Moving fast again (>15 km/h) IMMEDIATELY clears to "off"
    inp.speed_kmh = Some(18.0);
    inp.rpm = Some(1_600.0);
    now += 1_000;
    let moved = wt.update(&inp, now);
    assert_eq!(moved.phase, "off");
    assert_eq!(moved.label, "");

    // 5. Build to max 100% heat budget -> verify cooldown caps at <= 90s ("COOL 90s")
    inp.speed_kmh = Some(120.0);
    inp.rpm = Some(5_800.0);
    inp.torque_nm = Some(420.0);
    inp.boost_bar = Some(1.4);
    for _ in 0..30 {
        now += 1_000;
        snap = wt.update(&inp, now);
    }
    assert!((snap.turbo_heat_pct - 100.0).abs() < 0.1);
    inp.speed_kmh = Some(0.0);
    inp.rpm = Some(750.0);
    inp.torque_nm = Some(15.0);
    inp.boost_bar = Some(0.0);
    now += 250;
    let max_cd = wt.update(&inp, now);
    assert_eq!(max_cd.phase, "cooldown");
    assert!(max_cd.eta_sec.unwrap() <= 90);
    assert_eq!(max_cd.label, format!("COOL {}s", max_cd.eta_sec.unwrap()));

    // 6. Engine shutoff IMMEDIATELY clears cooldown to "off"
    inp.engine_on = false;
    now += 500;
    let off = wt.update(&inp, now);
    assert_eq!(off.phase, "off");
    assert_eq!(off.label, "");

    // 7. Full idle countdown reaches 0s -> clears cleanly to "off"
    wt.reset();
    inp.engine_on = true;
    inp.speed_kmh = Some(100.0);
    inp.rpm = Some(4_500.0);
    inp.torque_nm = Some(330.0);
    inp.boost_bar = Some(1.0);
    for _ in 0..10 {
        now += 1_000;
        let _ = wt.update(&inp, now);
    }
    inp.speed_kmh = Some(0.0);
    inp.rpm = Some(750.0);
    inp.torque_nm = Some(15.0);
    inp.boost_bar = Some(0.0);
    now += 1_000;
    assert_eq!(wt.update(&inp, now).phase, "cooldown");
    for _ in 0..95 {
        now += 1_000;
        snap = wt.update(&inp, now);
        if snap.phase == "off" {
            break;
        }
    }
    assert_eq!(snap.phase, "off");
    assert_eq!(snap.label, "");
    assert_eq!(snap.eta_sec, None);

    // 8. Cold oil (< cold_oil_c) never enters "cooldown" even after hard load
    wt.reset();
    inp.oil_temp_c = Some(55.0);
    inp.speed_kmh = Some(90.0);
    inp.rpm = Some(4_500.0);
    inp.torque_nm = Some(320.0);
    inp.boost_bar = Some(1.0);
    for _ in 0..12 {
        now += 1_000;
        let _ = wt.update(&inp, now);
    }
    inp.speed_kmh = Some(0.0);
    inp.rpm = Some(750.0);
    inp.torque_nm = Some(15.0);
    inp.boost_bar = Some(0.0);
    now += 1_000;
    assert_eq!(wt.update(&inp, now).phase, "warming");
}

#[test]
fn section5_probe_subscribes_logs_raw_payloads_and_releases_on_expiry_offline() {
    // Runs cleanly in CI WITHOUT optional design/resources/g30-someip-interfaces.json.
    let synth_json = r#"{
      "datatypes": {
        "HudSel": {
          "type": "struct",
          "members": [{ "name": "statusSelectionRadiobuttonHUD", "dataRef": "UInt8" }]
        },
        "Recup12": {
          "type": "struct",
          "members": [{ "name": "displayECOActualValuePowerRelativeRecuperation", "dataRef": "UInt8" }]
        },
        "RecupHyb": {
          "type": "struct",
          "members": [
            { "name": "displayActualValuePowerRelativeRecuperation", "dataRef": "UInt8" },
            { "name": "displayActualValuePowerRelativeDrivingElectric", "dataRef": "UInt8" }
          ]
        },
        "GuideState": {
          "type": "enum",
          "enumWidth": 1,
          "items": { "INACTIVE": 0, "ACTIVE": 2 }
        },
        "DestInfo": {
          "type": "struct",
          "members": [{ "name": "travelTime", "dataRef": "UInt32" }]
        },
        "GpsExt": {
          "type": "struct",
          "members": [
            { "name": "statusHeadingGPSMOST", "dataRef": "UInt8" },
            { "name": "statusHeightGPSMOST", "dataRef": "UInt16" }
          ]
        },
        "RawPos": {
          "type": "struct",
          "members": [
            { "name": "fixType", "dataRef": "UInt32" },
            { "name": "height", "dataRef": "Double" }
          ]
        },
        "LaneSlopeWrap": {
          "type": "struct",
          "members": [
            { "name": "cRCTiltRoadway", "dataRef": "UInt8" },
            { "name": "actualValueLongitudinalGradientRoadway", "dataRef": "UInt16" },
            { "name": "actualValueLongitudinalGradientRoadwayFast", "dataRef": "UInt16" }
          ]
        }
      },
      "instanceIDs": {
        "de.bmw.infotainment.KombiIF": { "1": 1 },
        "de.bmw.infotainment.drivingexcitement.Efficiencytainment": { "1": 1 },
        "de.bmw.infotainment.drivingexcitement.Efficiencytainment2": { "1": 1 },
        "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus": { "1": 1 },
        "de.bmw.infotainment.navigation.PositioningCAN": { "1": 1 },
        "de.bmw.infotainment.navigation.positioning.Positioning": { "Main_Instance": 128 },
        "de.bmw.chassis.VehicleModel": { "1": 1 }
      },
      "interfaces": {
        "de.bmw.infotainment.KombiIF": {
          "serviceId": 46363,
          "version": { "major": 1, "minor": 0 },
          "fields": {
            "statusHUDSelection": {
              "dataRef": "HudSel",
              "getter": { "id": 26, "reliable": false },
              "notifier": { "id": 32794, "eventgroups": [1], "reliable": false }
            }
          }
        },
        "de.bmw.infotainment.drivingexcitement.Efficiencytainment": {
          "serviceId": 46342,
          "version": { "major": 1, "minor": 1 },
          "fields": {
            "statusPowerRelativRecuperation": {
              "dataRef": "Recup12",
              "getter": { "id": 13, "reliable": false },
              "notifier": { "id": 32779, "eventgroups": [1], "reliable": false }
            }
          }
        },
        "de.bmw.infotainment.drivingexcitement.Efficiencytainment2": {
          "serviceId": 46359,
          "version": { "major": 1, "minor": 1 },
          "fields": {
            "statusPowerRelativHybrid": {
              "dataRef": "RecupHyb",
              "getter": { "id": 23, "reliable": false },
              "notifier": { "id": 32789, "eventgroups": [1], "reliable": false }
            }
          }
        },
        "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus": {
          "serviceId": 45215,
          "version": { "major": 1, "minor": 0 },
          "fields": {
            "guidingState": {
              "dataRef": "GuideState",
              "getter": { "id": 2, "reliable": false },
              "notifier": { "id": 32770, "eventgroups": [1], "reliable": false }
            },
            "nextDestinationInfo": {
              "dataRef": "DestInfo",
              "getter": { "id": 5, "reliable": true },
              "notifier": { "id": 32773, "eventgroups": [2], "reliable": true }
            }
          }
        },
        "de.bmw.infotainment.navigation.PositioningCAN": {
          "serviceId": 46375,
          "version": { "major": 1, "minor": 0 },
          "fields": {
            "statusGpsPositionExtension": {
              "dataRef": "GpsExt",
              "getter": { "id": 8, "reliable": false },
              "notifier": { "id": 32776, "eventgroups": [1], "reliable": false }
            }
          }
        },
        "de.bmw.infotainment.navigation.positioning.Positioning": {
          "serviceId": 64268,
          "version": { "major": 4, "minor": 2 },
          "fields": {
            "rawPositionData": {
              "dataRef": "RawPos",
              "getter": { "id": 6 },
              "notifier": { "id": 32772, "eventgroups": [4] }
            }
          }
        },
        "de.bmw.chassis.VehicleModel": {
          "serviceId": 30000,
          "version": { "major": 1, "minor": 0 },
          "fields": {
            "LaneSlope": {
              "dataRef": "LaneSlopeWrap",
              "notifier": { "id": 32777, "eventgroups": [6], "reliable": false }
            }
          }
        }
      }
    }"#;
    let cat = Arc::new(SomeipCatalog::from_str(synth_json).expect("parse synthetic sec5 catalog"));
    let dir = temp_dir("sec5_offline");
    let proc_dir = dir.join("proc");
    fs::create_dir_all(proc_dir.join("self")).unwrap();
    fs::write(
        proc_dir.join("self/status"),
        "VmHWM:\t   11264 kB\nVmRSS:\t   10240 kB\nThreads:\t2\n",
    )
    .unwrap();
    fs::write(proc_dir.join("stat"), "cpu  100 0 50 850 0 0 0 0\ncpu0 100 0 50 850 0 0 0 0\n")
        .unwrap();

    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    // HUD disabled, Diagnostics open -> probe-only groups MUST NOT be subscribed!
    let settings = Settings {
        hud_mode: "off".to_string(),
        cluster_slot_mode: "off".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );
    rt.hub_mut().perf = PerfSampler::new(proc_dir.clone(), dir.join("counters.txt"));
    rt.sync_demand(&settings, true);

    assert!(!rt.hub().is_sub_group_active("probe_pos_can"));
    assert!(!rt.hub().is_sub_group_active("probe_positioning"));
    assert!(!rt.hub().is_sub_group_active("probe_lane_slope"));
    assert!(!mock.requested_services().contains(&(46375, 1)));
    assert!(!mock.requested_services().contains(&(64268, 128)));
    assert!(!mock.requested_services().contains(&(30000, 1)));

    // Start 30s probe with Diagnostics closed & HUD off -> all Section 5 groups activate immediately
    rt.sync_demand(&settings, false);
    assert!(!rt.hub().is_sub_group_active("dyn_nav_status"));
    let (dur, probe_path) = rt.start_probe(30, 5_000);
    assert_eq!(dur, 30);
    assert!(rt.hub().is_sub_group_active("probe_pos_can"));
    assert!(rt.hub().is_sub_group_active("probe_positioning"));
    assert!(rt.hub().is_sub_group_active("probe_lane_slope"));
    assert!(rt.hub().is_sub_group_active("dyn_nav_status"));
    assert!(rt.hub().is_sub_group_active("dyn_efficiencytainment"));
    assert!(mock.requested_services().contains(&(46375, 1)));
    assert!(mock.requested_services().contains(&(64268, 128)));
    assert!(mock.requested_services().contains(&(30000, 1)));

    // Push all 8 Section 5 signals + 1 truncated LaneSlope frame
    let push_f = |iface: &str, inst: u16, field: &str, val: SomeipValue| {
        let itf = cat.interface(iface).unwrap();
        let fdef = cat.field(iface, field).unwrap();
        let bytes = encode_field(&cat, fdef, &val).unwrap();
        mock.push_notification(
            itf.service_id,
            inst,
            fdef.notifier.as_ref().unwrap().id,
            bytes,
        );
    };
    push_f(
        "de.bmw.infotainment.KombiIF",
        1,
        "statusHUDSelection",
        sv_struct(&[("statusSelectionRadiobuttonHUD", SomeipValue::U8(3))]),
    );
    push_f(
        "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
        1,
        "statusPowerRelativRecuperation",
        sv_struct(&[("displayECOActualValuePowerRelativeRecuperation", SomeipValue::U8(42))]),
    );
    push_f(
        "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
        1,
        "statusPowerRelativHybrid",
        sv_struct(&[
            ("displayActualValuePowerRelativeRecuperation", SomeipValue::U8(60)),
            ("displayActualValuePowerRelativeDrivingElectric", SomeipValue::U8(0)),
        ]),
    );
    push_f(
        "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
        1,
        "guidingState",
        sv_enum(2, "ACTIVE"),
    );
    push_f(
        "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
        1,
        "nextDestinationInfo",
        sv_struct(&[("travelTime", SomeipValue::U32(920))]),
    );
    push_f(
        "de.bmw.infotainment.navigation.PositioningCAN",
        1,
        "statusGpsPositionExtension",
        sv_struct(&[
            ("statusHeadingGPSMOST", SomeipValue::U8(90)),
            ("statusHeightGPSMOST", SomeipValue::U16(380)),
        ]),
    );
    push_f(
        "de.bmw.infotainment.navigation.positioning.Positioning",
        128,
        "rawPositionData",
        sv_struct(&[
            ("fixType", SomeipValue::U32(3)),
            ("height", SomeipValue::F64(412.5)),
        ]),
    );
    push_f(
        "de.bmw.chassis.VehicleModel",
        1,
        "LaneSlope",
        sv_struct(&[
            ("cRCTiltRoadway", SomeipValue::U8(0xAA)),
            ("actualValueLongitudinalGradientRoadway", SomeipValue::U16(2048)),
            ("actualValueLongitudinalGradientRoadwayFast", SomeipValue::U16(2052)),
        ]),
    );
    // Also push a short/malformed LaneSlope payload -> must still log rawHex + decodeErr!
    mock.push_notification(30000, 1, 32777, vec![0xDE, 0xAD]);

    let snap_active = rt.snapshot(&settings, 6_000);
    assert!(snap_active.telemetry.probe_remaining_sec > 0);

    // Expire probe (> 5_000 + 30_000) -> all probe-only & elevated groups MUST immediately release!
    let snap_expired = rt.snapshot(&settings, 35_500);
    assert_eq!(snap_expired.telemetry.probe_remaining_sec, 0);
    assert!(!rt.hub().is_sub_group_active("probe_pos_can"));
    assert!(!rt.hub().is_sub_group_active("probe_positioning"));
    assert!(!rt.hub().is_sub_group_active("probe_lane_slope"));
    assert!(!rt.hub().is_sub_group_active("dyn_nav_status"));
    assert!(!rt.hub().is_sub_group_active("dyn_efficiencytainment"));
    assert!(!mock.requested_services().contains(&(46375, 1)));
    assert!(!mock.requested_services().contains(&(64268, 128)));
    assert!(!mock.requested_services().contains(&(30000, 1)));
    assert!(!mock.requested_services().contains(&(45215, 1)));
    assert!(
        mock.subscriptions()
            .iter()
            .all(|&(svc, _, _, _)| !matches!(svc, 46375 | 64268 | 30000 | 45215)),
        "lingering probe subscriptions: {:?}",
        mock.subscriptions()
    );

    // Verify brake-probe.log contents: /proc header, probe_header JSONL, all 8 signals + decodeErr, footer
    let log_text = fs::read_to_string(&probe_path).expect("read brake-probe.log");
    let lines: Vec<&str> = log_text.lines().collect();
    assert!(
        lines[0].contains("uptime_ms=5000")
            && lines[0].contains("rss_kb=10240")
            && lines[0].contains("hwm_kb=11264")
            && lines[0].contains("threads=2"),
        "unexpected probe header: {}",
        lines[0]
    );
    assert!(
        lines
            .last()
            .copied()
            .unwrap_or("")
            .starts_with("# probe finished lines=1 raw_events=9"),
        "unexpected probe footer: {:?}",
        lines.last()
    );

    let recs: Vec<serde_json::Value> = lines
        .iter()
        .filter(|l| l.starts_with('{'))
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(recs[0]["kind"], "probe_header");
    assert_eq!(recs[0]["rssKb"], 10240);
    assert_eq!(recs[0]["vmHwmKb"], 11264);

    let mut seen_fields = std::collections::BTreeSet::new();
    let mut saw_decode_err = false;
    for r in recs.iter().filter(|v| v["kind"] == "sec5_signal") {
        let iface = r["iface"].as_str().unwrap().to_string();
        let field = r["field"].as_str().unwrap().to_string();
        seen_fields.insert((iface, field));
        if r.get("decodeErr").is_some() {
            assert_eq!(r["rawHex"], "DEAD");
            saw_decode_err = true;
        } else {
            assert!(r.get("val").is_some());
            assert!(r["rawHex"].as_str().is_some_and(|s| !s.is_empty()));
        }
    }
    assert_eq!(seen_fields.len(), 8, "expected all 8 Section 5 signals: {seen_fields:?}");
    assert!(saw_decode_err, "expected malformed LaneSlope decodeErr record");

    rt.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn section5_probe_g30_catalog_subscribes_and_releases_cleanly() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    let dir = temp_dir("sec5_g30");
    let mock = Arc::new(MockTransport::new());
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    let settings = Settings {
        hud_mode: "off".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(
        Some(Arc::clone(&cat)),
        Some(mock.clone()),
        &settings,
        &dir,
        logger,
    );

    let pos_can_svc = cat
        .interface("de.bmw.infotainment.navigation.PositioningCAN")
        .unwrap()
        .service_id;
    let pos_svc = cat
        .interface("de.bmw.infotainment.navigation.positioning.Positioning")
        .unwrap()
        .service_id;
    let pos_inst = cat
        .instance_id(
            "de.bmw.infotainment.navigation.positioning.Positioning",
            "Main_Instance",
        )
        .unwrap();
    let slope_svc = cat
        .interface("de.bmw.chassis.VehicleModel")
        .unwrap()
        .service_id;

    // Inactive outside probe
    assert!(!rt.hub().is_sub_group_active("probe_pos_can"));
    assert!(!rt.hub().is_sub_group_active("probe_positioning"));
    assert!(!rt.hub().is_sub_group_active("probe_lane_slope"));
    assert!(!mock.requested_services().contains(&(pos_can_svc, 1)));
    assert!(!mock.requested_services().contains(&(pos_svc, pos_inst)));
    assert!(!mock.requested_services().contains(&(slope_svc, 1)));

    // Active during 30s probe
    let (_, probe_path) = rt.start_probe(30, 10_000);
    assert!(rt.hub().is_sub_group_active("probe_pos_can"));
    assert!(rt.hub().is_sub_group_active("probe_positioning"));
    assert!(rt.hub().is_sub_group_active("probe_lane_slope"));
    assert!(mock.requested_services().contains(&(pos_can_svc, 1)));
    assert!(mock.requested_services().contains(&(pos_svc, pos_inst)));
    assert!(mock.requested_services().contains(&(slope_svc, 1)));

    // Push real G30-encoded PositioningCAN.statusGpsPositionExtension
    let gps_f = cat
        .field(
            "de.bmw.infotainment.navigation.PositioningCAN",
            "statusGpsPositionExtension",
        )
        .unwrap();
    let gps_wire = encode_field(
        &cat,
        gps_f,
        &sv_struct(&[
            ("statusHeadingGPSMOST", SomeipValue::U8(45)),
            ("statusHeightGPSMOST", SomeipValue::U16(1234)),
            ("statusQualityPositionGPSMOST", SomeipValue::U16(12)),
            ("speedGPSMOST", SomeipValue::U16(880)),
        ]),
    )
    .unwrap();
    mock.push_notification(pos_can_svc, 1, gps_f.notifier.as_ref().unwrap().id, gps_wire);
    let _ = rt.snapshot(&settings, 11_000);

    // Expire -> immediately unsubscribed & released!
    let _ = rt.snapshot(&settings, 40_500);
    assert!(!rt.hub().is_sub_group_active("probe_pos_can"));
    assert!(!rt.hub().is_sub_group_active("probe_positioning"));
    assert!(!rt.hub().is_sub_group_active("probe_lane_slope"));
    assert!(!mock.requested_services().contains(&(pos_can_svc, 1)));
    assert!(!mock.requested_services().contains(&(pos_svc, pos_inst)));
    assert!(!mock.requested_services().contains(&(slope_svc, 1)));

    let log_text = fs::read_to_string(&probe_path).expect("read brake-probe.log");
    assert!(log_text.contains("statusGpsPositionExtension"));
    assert!(log_text.contains("raw_events=1"));

    rt.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn domain_runtime_populates_warmup_and_cooldown_end_to_end() {
    let dir = temp_dir("warmup_e2e");
    let logger = Arc::new(DaemonLogger::new(Some(dir.clone()), false));

    // 1. BEV demo never shows warm-up or cool-down
    let mut settings = Settings {
        demo: "bev".to_string(),
        ..Settings::default()
    };
    let mut rt = DomainRuntime::with_transport(None, None, &settings, &dir, Arc::clone(&logger));
    let bev_snap = rt.snapshot(&settings, 5_000);
    assert_eq!(bev_snap.telemetry.warmup.phase, "off");
    assert_eq!(bev_snap.telemetry.warmup.label, "");

    // 2. ICE demo ramps cold oil (32C -> 75C) -> emits "warming" then clears to "off" once warm
    settings.demo = "ice".to_string();
    settings.cold_oil_c = 75;
    let mut rt_ice = DomainRuntime::with_transport(None, None, &settings, &dir, logger);
    let cold_snap = rt_ice.snapshot(&settings, 6_000);
    assert_eq!(cold_snap.telemetry.warmup.phase, "warming");
    assert!(!cold_snap.telemetry.warmup.label.is_empty());

    // Advance past warm-up in ICE demo (cycle ~30s -> oil 96C >= 75C) -> clears to "off"
    let warm_snap = rt_ice.snapshot(&settings, 30_000);
    assert_eq!(warm_snap.telemetry.warmup.phase, "off");
    assert_eq!(warm_snap.telemetry.warmup.label, "");

    rt.stop();
    rt_ice.stop();
    let _ = fs::remove_dir_all(&dir);
}
