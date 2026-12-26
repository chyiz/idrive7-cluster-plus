//! Schema-driven SOME/IP CommonAPI 3.1.12 codec & real G30 catalog replay tests.

use std::collections::BTreeMap;
use std::path::PathBuf;

use cluster_plusd::someip::codec::{
    decode_event_outputs, decode_field, decode_method_outputs, decode_type, encode_event_outputs,
    encode_field, encode_method_inputs, encode_type, SomeipValue,
};
use cluster_plusd::someip::schema::{SomeipCatalog, WireAttrs, CLUSTER_PLUS_MANIFEST};

fn try_g30_catalog() -> Option<SomeipCatalog> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../design/resources/g30-someip-interfaces.json");
    if !path.exists() {
        eprintln!(
            "skipping G30 catalog test: optional local fixture {} not present",
            path.display()
        );
        return None;
    }
    Some(SomeipCatalog::from_file(&path).expect("load g30-someip-interfaces.json"))
}

#[test]
fn synthetic_catalog_roundtrips_struct_enum_utf8d_and_rejects_malformed() {
    let raw = r#"// preamble line tolerated by parser
    {
      "datatypes": {
        "ModeEnum": {
          "type": "enum",
          "enumWidth": 1,
          "items": { "OFF": 0, "ACTIVE": 2 }
        },
        "SamplePayload": {
          "type": "struct",
          "members": [
            { "name": "speed", "dataRef": "UInt16" },
            { "name": "mode", "dataRef": "ModeEnum" },
            { "name": "label", "dataRef": "Utf8D" }
          ]
        }
      },
      "instanceIDs": {
        "test.cluster.Demo": { "Main": 1 }
      },
      "interfaces": {
        "test.cluster.Demo": {
          "serviceId": 4660,
          "version": { "major": 1, "minor": 0 },
          "fields": {
            "sample": {
              "dataRef": "SamplePayload",
              "notifier": { "id": 32769, "eventgroups": [1] }
            }
          },
          "methods": {},
          "events": {}
        }
      }
    }"#;
    let cat = SomeipCatalog::from_str(raw).expect("parse synthetic catalog");
    let field = cat.field("test.cluster.Demo", "sample").unwrap();
    let mut m = BTreeMap::new();
    m.insert("speed".to_string(), SomeipValue::U16(5120));
    m.insert(
        "mode".to_string(),
        SomeipValue::Enum {
            value: 2,
            name: Some("ACTIVE".to_string()),
        },
    );
    m.insert("label".to_string(), SomeipValue::String("OK".to_string()));
    let encoded = encode_field(&cat, field, &SomeipValue::Struct(m)).unwrap();
    let decoded = decode_field(&cat, field, &encoded).unwrap();
    assert_eq!(decoded.field("speed").and_then(SomeipValue::as_u64), Some(5120));
    assert_eq!(decoded.field("mode").and_then(SomeipValue::enum_name), Some("ACTIVE"));
    assert_eq!(decoded.field("label").and_then(SomeipValue::as_str), Some("OK"));

    // Truncated struct & malicious 0xFFFF_FFFF prefix must return Err without panic/OOM.
    assert!(decode_field(&cat, field, &[0x12]).is_err());
    let def_attrs = WireAttrs::default();
    let bogus_len = [0xFF, 0xFF, 0xFF, 0xFF, 0x41, 0x42];
    assert!(decode_type(&cat, "Utf8D", &def_attrs, &bogus_len).is_err());
    assert!(decode_type(&cat, "ByteBuffer", &def_attrs, &bogus_len).is_err());
}

#[test]
fn g30_catalog_parses_with_preamble_and_verifies_full_cluster_plus_manifest() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };
    assert!(
        cat.interfaces.len() > 200,
        "expected full G30 catalog, got {} interfaces",
        cat.interfaces.len()
    );
    assert!(
        cat.datatypes.len() > 1000,
        "expected full G30 datatypes, got {}",
        cat.datatypes.len()
    );

    let (ifaces, fields) = cat
        .verify_cluster_plus_manifest()
        .expect("every interface, instance, field, method, and event in CLUSTER_PLUS_MANIFEST must resolve");
    assert_eq!(ifaces, CLUSTER_PLUS_MANIFEST.len());
    assert!(
        ifaces >= 54 && fields >= 117,
        "expected >=54 interfaces & >=117 fields, got {ifaces}/{fields}"
    );
}

#[test]
fn replay_cds_engine_speed_and_vehicle2_speed_big_endian() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };

    // CDS.statusEngineSpeed2 -> EngineSpeed2Wrapper { actualValueRPMEngineCrankshaft: UInt16, ... }
    let rpm_field = cat
        .field("de.bmw.infotainment.vehicle.CDS", "statusEngineSpeed2")
        .unwrap();
    let mut m = BTreeMap::new();
    // 2400 RPM * 4 = 9600 (0x2580)
    m.insert(
        "actualValueRPMEngineCrankshaft".to_string(),
        SomeipValue::U16(9600),
    );
    let encoded = encode_field(&cat, rpm_field, &SomeipValue::Struct(m)).unwrap();
    let decoded = decode_field(&cat, rpm_field, &encoded).unwrap();
    assert_eq!(
        decoded
            .field("actualValueRPMEngineCrankshaft")
            .and_then(SomeipValue::as_u64),
        Some(9600)
    );

    // Vehicle2.statusCarSpeed2 -> 100 km/h * 64 = 6400 (0x1900)
    let spd_field = cat
        .field("de.bmw.infotainment.vehicle.Vehicle2", "statusCarSpeed2")
        .unwrap();
    let mut sm = BTreeMap::new();
    sm.insert(
        "speedVehicleCentreOfGravity".to_string(),
        SomeipValue::U16(6400),
    );
    let spd_bytes = encode_field(&cat, spd_field, &SomeipValue::Struct(sm)).unwrap();
    let spd_dec = decode_field(&cat, spd_field, &spd_bytes).unwrap();
    assert_eq!(
        spd_dec
            .field("speedVehicleCentreOfGravity")
            .and_then(SomeipValue::as_u64),
        Some(6400)
    );
}

#[test]
fn replay_exact_wire_sizes_for_kombi_clock_and_vehicle_units() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };

    // KombiIF.statusShowTimeDate: exact 9-byte struct (verified against DCSM.md / G30)
    let clock_field = cat
        .field("de.bmw.infotainment.KombiIF", "statusShowTimeDate")
        .unwrap();
    let mut cm = BTreeMap::new();
    cm.insert("displayHour".to_string(), SomeipValue::U8(14));
    cm.insert("displayMinute".to_string(), SomeipValue::U8(35));
    cm.insert("displaySecond".to_string(), SomeipValue::U8(12));
    cm.insert("displayDateDay".to_string(), SomeipValue::U8(26));
    cm.insert("displayDateWeekDay".to_string(), SomeipValue::U8(6));
    cm.insert("displayDateMonth".to_string(), SomeipValue::U8(12));
    cm.insert("displayDateYear".to_string(), SomeipValue::U16(2026));
    cm.insert("statusDisplayClockTimeDate".to_string(), SomeipValue::U8(1));
    let clock_bytes = encode_field(&cat, clock_field, &SomeipValue::Struct(cm)).unwrap();
    assert_eq!(clock_bytes.len(), 9, "KombiIF.statusShowTimeDate must be 9B");
    let clock_dec = decode_field(&cat, clock_field, &clock_bytes).unwrap();
    assert_eq!(
        clock_dec.field("displayHour").and_then(SomeipValue::as_u64),
        Some(14)
    );
    assert_eq!(
        clock_dec
            .field("displayDateYear")
            .and_then(SomeipValue::as_u64),
        Some(2026)
    );

    // Vehicle.statusNewCurrentUnitsStatusExt: exact 11-byte struct of 11 x 1-byte enums
    let units_field = cat
        .field(
            "de.bmw.infotainment.vehicle.Vehicle",
            "statusNewCurrentUnitsStatusExt",
        )
        .unwrap();
    // 11 bytes: temp=2 (Fahrenheit), airPressure=3 (PSI), distance=2 (miles), ...
    let raw_units = [2u8, 2, 1, 2, 1, 2, 3, 2, 3, 2, 1];
    let units_dec = decode_field(&cat, units_field, &raw_units).unwrap();
    let reenc = encode_field(&cat, units_field, &units_dec).unwrap();
    assert_eq!(reenc.len(), 11, "statusNewCurrentUnitsStatusExt must be 11B");
    assert_eq!(reenc, raw_units);
}

#[test]
fn replay_guidance_event_list_unions_inheritance_and_utf8d_bom_nul() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };

    // Check Guidance.guidanceState enum width (4B): INACTIVE=0, CALCULATING_ROUTE=1, ACTIVE=2
    let gs_field = cat
        .field(
            "de.bmw.infotainment.navigation.guiding.Guidance",
            "guidanceState",
        )
        .unwrap();
    let gs_bytes = encode_field(
        &cat,
        gs_field,
        &SomeipValue::Enum {
            value: 2,
            name: Some("ACTIVE".into()),
        },
    )
    .unwrap();
    assert_eq!(gs_bytes.len(), 4, "Guidance.guidanceState is 4-byte enum");
    assert_eq!(gs_bytes, [0, 0, 0, 2]);
    let gs_dec = decode_field(&cat, gs_field, &gs_bytes).unwrap();
    assert_eq!(gs_dec.enum_name(), Some("ACTIVE"));

    // Build a CommonAPI 3.1.12 Utf8D string directly and verify BOM (EF BB BF) + NUL (00)
    let def_attrs = WireAttrs::default();
    let utf8_wire = encode_type(
        &cat,
        "Utf8D",
        &def_attrs,
        &SomeipValue::String("I-280 North".to_string()),
    )
    .unwrap();
    assert_eq!(&utf8_wire[0..4], &(15u32.to_be_bytes())); // 3 BOM + 11 ASCII + 1 NUL = 15
    assert_eq!(&utf8_wire[4..7], &[0xEF, 0xBB, 0xBF]);
    assert_eq!(&utf8_wire[7..18], b"I-280 North");
    assert_eq!(utf8_wire[18], 0x00);
    let utf8_dec = decode_type(&cat, "Utf8D", &def_attrs, &utf8_wire).unwrap();
    assert_eq!(utf8_dec.as_str(), Some("I-280 North"));

    // Build a Utf16D string and verify roundtrip
    let utf16_wire = encode_type(
        &cat,
        "Utf16D",
        &def_attrs,
        &SomeipValue::String("München".to_string()),
    )
    .unwrap();
    let utf16_dec = decode_type(&cat, "Utf16D", &def_attrs, &utf16_wire).unwrap();
    assert_eq!(utf16_dec.as_str(), Some("München"));

    // Build a REAL GuidanceEventList.queryContent reply with an Intersection union variant
    // (1-indexed tag 2, inheriting GuidancePanel -> GuidanceEvent via two levels of `extends`!)
    let mdef = cat
        .method(
            "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
            "queryContent",
        )
        .unwrap();

    let mut fdist = BTreeMap::new();
    fdist.insert("distance".to_string(), SomeipValue::String("400".into()));
    fdist.insert("unit".to_string(), SomeipValue::U32(6)); // FEET
    fdist.insert("rawDistance".to_string(), SomeipValue::F64(122.0));

    let mut desc = BTreeMap::new();
    desc.insert("elements".to_string(), SomeipValue::Array(vec![]));

    let mut tsi = BTreeMap::new();
    tsi.insert("overview".to_string(), SomeipValue::Array(vec![]));
    tsi.insert("segments".to_string(), SomeipValue::Array(vec![]));

    let mut inter = BTreeMap::new();
    // GuidanceEvent base members
    inter.insert("uid".to_string(), SomeipValue::U64(9001));
    inter.insert("distanceToDestination".to_string(), SomeipValue::F64(5400.0));
    inter.insert("unreliable".to_string(), SomeipValue::Bool(false));
    let mut simple_id = BTreeMap::new();
    simple_id.insert("id".to_string(), SomeipValue::U64(1));
    inter.insert(
        "sourceId".to_string(),
        SomeipValue::Union {
            tag: 1,
            member: Some("simpleId".into()),
            value: Box::new(SomeipValue::Struct(simple_id)),
        },
    );
    // GuidancePanel base members
    inter.insert("formattedDistance".to_string(), SomeipValue::Struct(fdist));
    inter.insert("description".to_string(), SomeipValue::Struct(desc));
    inter.insert("travelTime".to_string(), SomeipValue::U32(180));
    inter.insert("travelTimeDelay".to_string(), SomeipValue::U32(0));
    inter.insert("trafficSegmentsInfo".to_string(), SomeipValue::Struct(tsi));
    inter.insert("guidingStep".to_string(), SomeipValue::U32(2));
    inter.insert(
        "speedLimitAssistInfo".to_string(),
        SomeipValue::Union {
            tag: 1,
            member: Some("nil".into()),
            value: Box::new(SomeipValue::U32(0)),
        },
    );
    inter.insert("combinedManeuverType".to_string(), SomeipValue::U32(0));
    inter.insert("maneuverRestriction".to_string(), SomeipValue::U32(0));
    // Intersection own members
    inter.insert("direction".to_string(), SomeipValue::U32(5)); // RIGHT
    inter.insert(
        "roadlinks".to_string(),
        SomeipValue::Union {
            tag: 1,
            member: Some("nil".into()),
            value: Box::new(SomeipValue::U32(0)),
        },
    );
    inter.insert("detailedGeometry".to_string(), SomeipValue::U32(0));

    let union_val = SomeipValue::Union {
        member: Some("intersection".to_string()),
        tag: 2,
        value: Box::new(SomeipValue::Struct(inter)),
    };

    let mut idx_pos = BTreeMap::new();
    idx_pos.insert("valid".to_string(), SomeipValue::Bool(true));
    idx_pos.insert("ccpOffset".to_string(), SomeipValue::I32(0));
    idx_pos.insert("totalElementCount".to_string(), SomeipValue::U32(1));

    let mut vc = BTreeMap::new();
    vc.insert("configSequenceId".to_string(), SomeipValue::U32(1));
    vc.insert("indexedPosition".to_string(), SomeipValue::Struct(idx_pos));
    vc.insert(
        "eventsInView".to_string(),
        SomeipValue::Array(vec![union_val]),
    );

    let mut cur_dist = BTreeMap::new();
    cur_dist.insert(
        "carDistanceToFinalDestination".to_string(),
        SomeipValue::F64(5400.0),
    );
    cur_dist.insert(
        "carDistanceToNextDestination".to_string(),
        SomeipValue::F64(5400.0),
    );
    cur_dist.insert(
        "travelledDistanceSinceTripStart".to_string(),
        SomeipValue::F64(1200.0),
    );
    cur_dist.insert(
        "travelledDistanceSinceLastDestination".to_string(),
        SomeipValue::F64(1200.0),
    );

    let mut out_map = BTreeMap::new();
    out_map.insert("GuidanceEventListError".to_string(), SomeipValue::U32(0));
    out_map.insert(
        "viewContent".to_string(),
        SomeipValue::Array(vec![SomeipValue::Struct(vc)]),
    );
    out_map.insert(
        "currentDistances".to_string(),
        SomeipValue::Struct(cur_dist),
    );

    let mut payload = Vec::new();
    for p in &mdef.outputs {
        let val = out_map.get(&p.name).expect("output param");
        payload.extend_from_slice(&encode_type(&cat, &p.data_ref, &p.attrs, val).unwrap());
    }

    let decoded = decode_method_outputs(&cat, mdef, &payload).unwrap();
    let views = decoded
        .get("viewContent")
        .and_then(SomeipValue::as_array)
        .expect("viewContent array");
    assert_eq!(views.len(), 1);
    let events = views[0]
        .field("eventsInView")
        .and_then(SomeipValue::as_array)
        .expect("eventsInView");
    assert_eq!(events.len(), 1);
    let (member_name, inner) = events[0].union_member().expect("union member");
    assert_eq!(member_name, "intersection");
    assert_eq!(
        inner.field("uid").and_then(SomeipValue::as_u64),
        Some(9001)
    );
    assert_eq!(
        inner
            .field("formattedDistance")
            .and_then(|d| d.field("distance"))
            .and_then(SomeipValue::as_str),
        Some("400")
    );
}

#[test]
fn replay_hmi_cover_art_byte_buffer_and_tasu_request_response() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };

    // HmiMediaState.coverArt (contains 1D UInt8 array decoded directly as SomeipValue::Bytes)
    let cov_field = cat
        .field(
            "de.bmw.infotainment.hmi.hmimediastate.HmiMediaState",
            "coverArt",
        )
        .unwrap();
    let fake_png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
    let mut cm = BTreeMap::new();
    cm.insert("sink".to_string(), SomeipValue::U8(0));
    cm.insert("menuEntry".to_string(), SomeipValue::I64(10));
    cm.insert("trackId".to_string(), SomeipValue::I64(20));
    cm.insert("coverArt".to_string(), SomeipValue::Bytes(fake_png.clone()));
    cm.insert("coverArtId".to_string(), SomeipValue::I64(30));
    cm.insert("totalSize".to_string(), SomeipValue::I32(fake_png.len() as i32));
    cm.insert("offset".to_string(), SomeipValue::I32(0));
    let enc = encode_field(&cat, cov_field, &SomeipValue::Struct(cm)).unwrap();
    let dec = decode_field(&cat, cov_field, &enc).unwrap();
    assert_eq!(
        dec.field("coverArt").and_then(SomeipValue::as_bytes),
        Some(fake_png.as_slice())
    );
    let reenc = encode_field(&cat, cov_field, &dec).unwrap();
    assert_eq!(enc, reenc);

    // InternalTasu.sendTasuRequest input encoding + sendTasuResponse event roundtrip
    let tasu_req = cat
        .method(
            "com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu",
            "sendTasuRequest",
        )
        .unwrap();
    let mut req_args = BTreeMap::new();
    req_args.insert("sourceAddress".into(), SomeipValue::U8(0xF2));
    req_args.insert("targetAddress".into(), SomeipValue::U8(0x07));
    req_args.insert("serviceID".into(), SomeipValue::U8(0x22));
    req_args.insert("subroutineID".into(), SomeipValue::U8(0x00));
    req_args.insert("udsDataLength".into(), SomeipValue::U16(2));
    req_args.insert("udsData".into(), SomeipValue::Bytes(vec![0xDD, 0xBC]));
    req_args.insert("deadlockTime".into(), SomeipValue::U32(0));
    let req_wire = encode_method_inputs(&cat, tasu_req, &req_args).unwrap();
    // 1(src) + 1(tgt) + 1(sid) + 1(sub) + 2(len) + 4(buf_len) + 2(data) + 1(TimeoutType=UInt8) = 13B
    assert_eq!(req_wire.len(), 13);
    assert_eq!(req_wire[0], 0xF2);
    assert_eq!(req_wire[1], 0x07);
    assert_eq!(req_wire[2], 0x22);

    let tasu_ev = cat
        .event(
            "com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu",
            "sendTasuResponse",
        )
        .unwrap();
    let mut ev_args = BTreeMap::new();
    let resp_bytes = vec![0x07, 0xF2, 0x62, 0xDD, 0xBC, 0x02, 0x94];
    ev_args.insert("udsResponse".into(), SomeipValue::Bytes(resp_bytes.clone()));
    ev_args.insert(
        "udsResponseLength".into(),
        SomeipValue::U16(resp_bytes.len() as u16),
    );
    ev_args.insert(
        "errorCode".into(),
        SomeipValue::Enum {
            value: 0,
            name: Some("NO_ERROR".into()),
        },
    );
    let ev_wire = encode_event_outputs(&cat, tasu_ev, &ev_args).unwrap();
    let ev_dec = decode_event_outputs(&cat, tasu_ev, &ev_wire).unwrap();
    assert_eq!(
        ev_dec.get("udsResponse").and_then(SomeipValue::as_bytes),
        Some(&[0x07, 0xF2, 0x62, 0xDD, 0xBC, 0x02, 0x94][..])
    );
}

#[test]
fn replay_kombi_hud_selection_and_navigation_status_eta() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };

    // KombiIF.statusHUDSelection
    let hud_field = cat
        .field("de.bmw.infotainment.KombiIF", "statusHUDSelection")
        .unwrap();
    let mut hm = BTreeMap::new();
    hm.insert(
        "statusBacklightHUD3".to_string(),
        SomeipValue::Enum {
            value: 2,
            name: Some("HUD_ANZEIGEBEREIT".into()),
        },
    );
    hm.insert("statusBrightnessOffsetHUD3".to_string(), SomeipValue::U8(10));
    hm.insert("statusHeightAdjustmentHUD3".to_string(), SomeipValue::U8(10));
    hm.insert(
        "statusSelectionRadiobuttonHUD".to_string(),
        SomeipValue::Enum {
            value: 3,
            name: Some("BEDIENUNG_RADIOBUTTON_M_ANSICHT".into()),
        },
    );
    hm.insert("statusRotationAdjustmentHUD".to_string(), SomeipValue::U8(10));
    hm.insert("statusStandscreenHUD".to_string(), SomeipValue::U8(0));
    hm.insert("statusSelectionDisplayHUD3".to_string(), SomeipValue::U32(1));
    hm.insert("statusSportDisplayHUD".to_string(), SomeipValue::U8(1));
    hm.insert("statusAdditionalDisplayHUD".to_string(), SomeipValue::U8(0));
    let enc = encode_field(&cat, hud_field, &SomeipValue::Struct(hm)).unwrap();
    let dec = decode_field(&cat, hud_field, &enc).unwrap();
    assert_eq!(
        dec.field("statusSelectionRadiobuttonHUD")
            .and_then(SomeipValue::enum_value),
        Some(3)
    );

    // NavigationStatus.nextDestinationInfo
    let eta_field = cat
        .field(
            "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
            "nextDestinationInfo",
        )
        .unwrap();
    let mut arr_time = BTreeMap::new();
    arr_time.insert("invalid".to_string(), SomeipValue::Bool(false));
    arr_time.insert("year".to_string(), SomeipValue::U16(2026));
    arr_time.insert("month".to_string(), SomeipValue::U8(12));
    arr_time.insert("day".to_string(), SomeipValue::U8(26));
    arr_time.insert("hour".to_string(), SomeipValue::U8(15));
    arr_time.insert("minute".to_string(), SomeipValue::U8(42));
    arr_time.insert("secound".to_string(), SomeipValue::U8(0));
    let mut fdist = BTreeMap::new();
    fdist.insert("distance".to_string(), SomeipValue::String("8.6".into()));
    fdist.insert("unit".to_string(), SomeipValue::U32(3));
    fdist.insert("rawDistance".to_string(), SomeipValue::F64(13840.0));
    let mut em = BTreeMap::new();
    em.insert(
        "estimatedArrivalTime".to_string(),
        SomeipValue::Struct(arr_time),
    );
    em.insert("travelTime".to_string(), SomeipValue::U32(920));
    em.insert("formattedDistance".to_string(), SomeipValue::Struct(fdist));
    let eta_wire = encode_field(&cat, eta_field, &SomeipValue::Struct(em)).unwrap();
    let eta_dec = decode_field(&cat, eta_field, &eta_wire).unwrap();
    assert_eq!(
        eta_dec
            .field("estimatedArrivalTime")
            .and_then(|t| t.field("hour"))
            .and_then(SomeipValue::as_u64),
        Some(15)
    );
    assert_eq!(
        eta_dec
            .field("estimatedArrivalTime")
            .and_then(|t| t.field("minute"))
            .and_then(SomeipValue::as_u64),
        Some(42)
    );
}

#[test]
fn malformed_and_truncated_payloads_return_clean_errors_without_panic() {
    let Some(cat) = try_g30_catalog() else {
        return;
    };

    // Truncated 11-byte struct
    let units_field = cat
        .field(
            "de.bmw.infotainment.vehicle.Vehicle",
            "statusNewCurrentUnitsStatusExt",
        )
        .unwrap();
    assert!(decode_field(&cat, units_field, &[1, 2, 3]).is_err());

    // Malicious 0xFFFF_FFFF length prefix on Utf8D must return Err, never OOM/panic
    let def_attrs = WireAttrs::default();
    let bogus_len = [0xFF, 0xFF, 0xFF, 0xFF, 0x41, 0x42];
    assert!(decode_type(&cat, "Utf8D", &def_attrs, &bogus_len).is_err());
    assert!(decode_type(&cat, "ByteBuffer", &def_attrs, &bogus_len).is_err());

    // Malicious huge union length prefix
    let gel_m = cat
        .method(
            "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
            "queryContent",
        )
        .unwrap();
    assert!(decode_method_outputs(&cat, gel_m, &[0xFF, 0xFF, 0xFF, 0xFF]).is_err());
}
