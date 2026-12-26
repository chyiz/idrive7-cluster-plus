//! End-to-end FFI `dlopen` (`libvsomeip_standin`) + `catch_unwind` panic-safety tests
//! AND strict compile-time + transport-boundary Read-Only `0x22` UDS security gate tests.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cluster_plusd::someip::codec::{encode_event_outputs, SomeipValue};
use cluster_plusd::someip::ffi::VsomeipTransport;
use cluster_plusd::someip::schema::SomeipCatalog;
use cluster_plusd::someip::transport::{
    EventType, MockTransport, Reliability, SomeipEvent, SomeipTransport, ANY_MINOR, MT_RESPONSE,
};
use cluster_plusd::someip::uds::{
    build_tasu_response_bytes, decode_dsc_pedal, decode_dsc_pressure, decode_dsc_regen,
    parse_tasu_response_bytes, validate_raw_uds_frame, ReadDidRequest, ReadOnlyUdsClient,
    StandardDidTables, TasuResponseFrame, UdsError, BUSY_NRC_BACKOFF_MS, ECU_DME, ECU_DSC,
    ECU_EGS, ECU_SME, FUNCTIONAL_ALL_ECUS, TASU_INTERFACE,
};

static STANDIN_SEQ: AtomicU64 = AtomicU64::new(0);

fn g30_catalog() -> SomeipCatalog {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../design/resources/g30-someip-interfaces.json");
    if path.exists() {
        return SomeipCatalog::from_file(&path).expect("load g30 catalog");
    }
    // Minimal synthetic InternalTasu catalog for clean CI checkouts where
    // gitignored `design/resources/g30-someip-interfaces.json` is not present.
    let synthetic = r#"{
      "datatypes": {
        "TasuErrorEnum": {
          "type": "enum",
          "enumWidth": 1,
          "items": { "NO_ERROR": 0, "ERROR": 1 }
        }
      },
      "instanceIDs": {
        "com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu": {
          "SystemFunctionsInternalTasuInst1": 1
        }
      },
      "interfaces": {
        "com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu": {
          "serviceId": 46363,
          "version": { "major": 1, "minor": 0 },
          "fields": {},
          "methods": {
            "sendTasuRequest": {
              "methodId": 1,
              "reliable": true,
              "inputs": [
                { "name": "sourceAddress", "dataRef": "UInt8" },
                { "name": "targetAddress", "dataRef": "UInt8" },
                { "name": "serviceID", "dataRef": "UInt8" },
                { "name": "subroutineID", "dataRef": "UInt8" },
                { "name": "udsDataLength", "dataRef": "UInt16" },
                { "name": "udsData", "dataRef": "ByteBuffer" },
                { "name": "deadlockTime", "dataRef": "UInt32" }
              ],
              "outputs": [
                { "name": "TasuErrorEnum", "dataRef": "TasuErrorEnum" }
              ]
            }
          },
          "events": {
            "sendTasuResponse": {
              "eventId": 32798,
              "eventgroups": [1],
              "selective": true,
              "outputs": [
                { "name": "udsResponse", "dataRef": "ByteBuffer" },
                { "name": "udsResponseLength", "dataRef": "UInt16" },
                { "name": "errorCode", "dataRef": "TasuErrorEnum" }
              ]
            }
          }
        }
      }
    }"#;
    SomeipCatalog::from_str(synthetic).expect("load synthetic TASU catalog")
}

fn compile_standin_lib() -> (PathBuf, PathBuf) {
    let seq = STANDIN_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "cluster_plusd_ffi_test_{}_{}",
        std::process::id(),
        seq
    ));
    fs::create_dir_all(&dir).unwrap();
    let src_path = dir.join("standin.c");
    let ext = if cfg!(target_os = "macos") {
        "dylib"
    } else {
        "so"
    };
    let lib_path = dir.join(format!("libvsomeip_standin.{ext}"));
    let inc_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("cpp");

    let standin_c = r#"
#include "vsomeip_bridge.h"
#include <stdlib.h>

typedef struct {
    cluster_vsomeip_callbacks_t cbs;
    uint16_t next_session;
} standin_ctx_t;

static void *s_open(const char *app_name, const cluster_vsomeip_callbacks_t *cbs, char *err, size_t err_len) {
    (void)app_name; (void)err; (void)err_len;
    standin_ctx_t *s = (standin_ctx_t *)calloc(1, sizeof(standin_ctx_t));
    if (!s) return NULL;
    s->cbs = *cbs;
    s->next_session = 42;
    return s;
}
static void s_close(void *h) { free(h); }
static int s_req_svc(void *h, uint16_t svc, uint16_t inst, uint8_t major, uint32_t minor) {
    (void)major; (void)minor;
    standin_ctx_t *s = (standin_ctx_t *)h;
    if (s->cbs.on_avail) s->cbs.on_avail(s->cbs.ctx, svc, inst, 1);
    return 0;
}
static int s_rel_svc(void *h, uint16_t svc, uint16_t inst) {
    standin_ctx_t *s = (standin_ctx_t *)h;
    if (s->cbs.on_avail) s->cbs.on_avail(s->cbs.ctx, svc, inst, 0);
    return 0;
}
static int s_req_ev(void *h, uint16_t svc, uint16_t inst, uint16_t ev, uint16_t eg, uint8_t et, uint8_t rel) {
    (void)h; (void)svc; (void)inst; (void)ev; (void)eg; (void)et; (void)rel;
    return 0;
}
static int s_rel_ev(void *h, uint16_t svc, uint16_t inst, uint16_t ev) { (void)h; (void)svc; (void)inst; (void)ev; return 0; }
static int s_sub(void *h, uint16_t svc, uint16_t inst, uint16_t eg, uint8_t major, uint16_t ev) {
    (void)major;
    standin_ctx_t *s = (standin_ctx_t *)h;
    if (s->cbs.on_sub_status) s->cbs.on_sub_status(s->cbs.ctx, svc, inst, eg, ev, 0);
    return 0;
}
static int s_unsub(void *h, uint16_t svc, uint16_t inst, uint16_t eg, uint16_t ev) {
    (void)h; (void)svc; (void)inst; (void)eg; (void)ev;
    return 0;
}
static int s_send(void *h, uint16_t svc, uint16_t inst, uint16_t method_id, uint8_t major,
                  uint8_t reliable, uint8_t expect_reply, const uint8_t *payload, size_t len, uint16_t *out_sess) {
    (void)major; (void)reliable; (void)expect_reply;
    standin_ctx_t *s = (standin_ctx_t *)h;
    uint16_t sess = s->next_session++;
    if (out_sess) *out_sess = sess;
    if (s->cbs.on_msg) s->cbs.on_msg(s->cbs.ctx, svc, inst, method_id, 0x2222, sess, 0x80, 0x00, payload, len);
    return 0;
}

static const cluster_vsomeip_standin_api_t kApi = {
    CLUSTER_VSOMEIP_STANDIN_ABI_VERSION,
    s_open, s_close, s_req_svc, s_rel_svc, s_req_ev, s_rel_ev, s_sub, s_unsub, s_send
};

__attribute__((visibility("default")))
const cluster_vsomeip_standin_api_t *cluster_vsomeip_standin_get(void) {
    return &kApi;
}
"#;
    fs::write(&src_path, standin_c).unwrap();
    let status = Command::new("cc")
        .arg("-shared")
        .arg("-fPIC")
        .arg("-I")
        .arg(&inc_dir)
        .arg(&src_path)
        .arg("-o")
        .arg(&lib_path)
        .status()
        .expect("invoke cc");
    assert!(status.success(), "failed compiling libvsomeip_standin");
    (dir, lib_path)
}

#[test]
fn ffi_vsomeip_transport_dlopen_marshals_callbacks_and_catches_panics() {
    let (dir, lib_path) = compile_standin_lib();

    let tr = VsomeipTransport::open("cluster-plusd-ffi", Some(lib_path.to_str().unwrap()))
        .expect("open stand-in libvsomeip");

    // 1. Normal request_service -> request_event -> subscribe -> send_request roundtrip
    tr.request_service(0xB51B, 0x0001, 1, ANY_MINOR).unwrap();
    tr.request_event(
        0xB51B,
        0x0001,
        0x801E,
        1,
        EventType::Field,
        Reliability::Unreliable,
    )
    .unwrap();
    tr.subscribe(0xB51B, 0x0001, 1, 1, 0x801E).unwrap();
    let sess = tr
        .send_request(0xB51B, 0x0001, 0x0001, 1, true, true, &[0xCA, 0xFE, 0xBA, 0xBE])
        .unwrap();
    assert_eq!(sess, 42);

    let ev1 = tr.recv_event_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(
        ev1,
        SomeipEvent::Availability {
            service_id: 0xB51B,
            instance_id: 0x0001,
            available: true
        }
    );
    let ev2 = tr.recv_event_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(
        ev2,
        SomeipEvent::SubscriptionStatus {
            service_id: 0xB51B,
            instance_id: 0x0001,
            eventgroup_id: 1,
            event_id: 0x801E,
            error_code: 0
        }
    );
    let ev3 = tr.recv_event_timeout(Duration::from_secs(1)).unwrap();
    match ev3 {
        SomeipEvent::Message(m) => {
            assert_eq!(m.service_id, 0xB51B);
            assert_eq!(m.method_or_event_id, 0x0001);
            assert_eq!(m.session_id, 42);
            assert_eq!(m.message_type, MT_RESPONSE);
            assert_eq!(m.payload, vec![0xCA, 0xFE, 0xBA, 0xBE]);
        }
        other => panic!("expected Message, got {other:?}"),
    }

    // 2. Panic injection across ALL 3 C callbacks must be caught cleanly by std::panic::catch_unwind
    assert_eq!(tr.caught_panic_count(), 0);
    tr.set_test_panic_injection(true);
    tr.request_service(0x1111, 0x0001, 1, ANY_MINOR).unwrap();
    tr.subscribe(0x1111, 0x0001, 1, 1, 0x8001).unwrap();
    let _ = tr.send_request(0x1111, 0x0001, 0x0002, 1, true, true, &[1, 2]);
    assert_eq!(
        tr.caught_panic_count(),
        3,
        "catch_unwind must catch panics in on_avail, on_sub_status, and on_msg"
    );

    // 3. Clean teardown
    tr.set_test_panic_injection(false);
    tr.unsubscribe(0xB51B, 0x0001, 1, 0x801E).unwrap();
    tr.release_event(0xB51B, 0x0001, 0x801E).unwrap();
    tr.release_service(0xB51B, 0x0001).unwrap();
    tr.shutdown();
    drop(tr);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn uds_gate_hard_rejects_every_forbidden_service_at_transport_boundary() {
    let cat = g30_catalog();
    let mock = MockTransport::new();
    let mut uds = ReadOnlyUdsClient::from_catalog(&cat).unwrap();
    uds.attach(&mock).unwrap();
    uds.set_available(true);

    // Every non-0x22 UDS/OBD service MUST be blocked before touching transport!
    let forbidden_services: &[u8] = &[
        0x10, // DiagnosticSessionControl
        0x11, // ECUReset
        0x14, // ClearDiagnosticInformation
        0x19, // ReadDTCInformation
        0x23, // ReadMemoryByAddress
        0x27, // SecurityAccess
        0x28, // CommunicationControl
        0x2C, // DynamicallyDefineDataIdentifier
        0x2E, // WriteDataByIdentifier
        0x2F, // InputOutputControlByIdentifier
        0x31, // RoutineControl
        0x34, // RequestDownload
        0x35, // RequestUpload
        0x36, // TransferData
        0x37, // RequestTransferExit
        0x3D, // WriteMemoryByAddress
        0x3E, // TesterPresent
        0x85, // ControlDTCSetting
        0x01, // OBD Mode 01 (not 0x22)
        0x04, // OBD Clear DTC
        0x09, // OBD Mode 09
    ];

    for &sid in forbidden_services {
        let res = uds.send_checked_raw(&cat, &mock, ECU_DME, sid, &[0xF1, 0x50], false, false, 1000);
        assert!(
            matches!(res, Err(UdsError::ForbiddenService { service_id, .. }) if service_id == sid),
            "service 0x{sid:02X} MUST be rejected, got {res:?}"
        );
    }

    // Physical request to functional broadcast 0xDF rejected
    assert!(ReadDidRequest::physical(FUNCTIONAL_ALL_ECUS, &[0xF150]).is_err());
    assert!(uds
        .send_checked_raw(&cat, &mock, FUNCTIONAL_ALL_ECUS, 0x22, &[0xF1, 0x50], false, false, 1000)
        .is_err());

    // Functional broadcast with non-F150 DID rejected
    assert!(uds
        .send_checked_raw(&cat, &mock, FUNCTIONAL_ALL_ECUS, 0x22, &[0xDD, 0x69], true, false, 1000)
        .is_err());
    assert!(uds
        .send_checked_raw(
            &cat,
            &mock,
            FUNCTIONAL_ALL_ECUS,
            0x22,
            &[0xF1, 0x50, 0xF1, 0x90],
            true,
            false,
            1000
        )
        .is_err());

    // Empty DIDs, >8 DIDs, and odd-byte payload rejected
    assert!(ReadDidRequest::physical(ECU_SME, &[]).is_err());
    assert!(ReadDidRequest::physical(ECU_SME, &[1, 2, 3, 4, 5, 6, 7, 8, 9]).is_err());
    assert!(validate_raw_uds_frame(ECU_SME, 0x22, &[0xDD], false).is_err());
    assert!(validate_raw_uds_frame(ECU_SME, 0x22, &[0xDD, 0xBC, 0x01], false).is_err());

    // Verify ZERO packets ever reached the transport!
    assert!(
        mock.sent_requests().is_empty(),
        "forbidden UDS requests must NEVER reach transport"
    );
    assert!(uds.stats().blocked >= forbidden_services.len() as u64 + 3);

    // Valid physical 0x22 and functional 22 F1 50 succeed
    let req = ReadDidRequest::single(ECU_SME, 0xDDBC).unwrap();
    uds.send_read(&cat, &mock, &req, false, 2000).unwrap();
    let disc = ReadDidRequest::discover();
    uds.send_read(&cat, &mock, &disc, false, 2050).unwrap();
    assert_eq!(mock.sent_requests().len(), 2);

    // Sleep guard blocks valid 0x22 too
    let res_sleep = uds.send_read(&cat, &mock, &req, true, 2100);
    assert_eq!(res_sleep, Err(UdsError::SleepGuardActive));
    assert_eq!(mock.sent_requests().len(), 2);
}

#[test]
fn uds_nrc_busy_backoff_silence_wake_and_did_decoders() {
    let cat = g30_catalog();
    let mock = MockTransport::new();
    let mut uds = ReadOnlyUdsClient::from_catalog(&cat).unwrap();
    uds.attach(&mock).unwrap();
    uds.set_available(true);
    uds.set_silent_after(3);

    // NRC 0x21 triggers 1000ms backoff
    let ev_def = cat.event(TASU_INTERFACE, "sendTasuResponse").unwrap();
    let mut nrc_out = BTreeMap::new();
    let nrc_bytes = build_tasu_response_bytes(ECU_SME, &[0x7F, 0x22, 0x21]);
    nrc_out.insert(
        "udsResponse".into(),
        SomeipValue::Bytes(nrc_bytes.clone()),
    );
    nrc_out.insert(
        "udsResponseLength".into(),
        SomeipValue::U16(nrc_bytes.len() as u16),
    );
    nrc_out.insert(
        "errorCode".into(),
        SomeipValue::Enum {
            value: 0,
            name: Some("NO_ERROR".into()),
        },
    );
    let nrc_wire = encode_event_outputs(&cat, ev_def, &nrc_out).unwrap();
    let frame = uds.on_response_event(&cat, &nrc_wire, 5000).unwrap();
    assert_eq!(
        frame,
        TasuResponseFrame::UdsReply {
            ecu: ECU_SME,
            uds: vec![0x7F, 0x22, 0x21]
        }
    );
    assert!(!uds.can_send_at(5000 + BUSY_NRC_BACKOFF_MS - 1));
    assert!(uds.can_send_at(5000 + BUSY_NRC_BACKOFF_MS));

    // Silence after 3 misses -> blocked until wake()
    uds.record_miss(ECU_EGS);
    uds.record_miss(ECU_EGS);
    assert!(!uds.is_silent(ECU_EGS));
    uds.record_miss(ECU_EGS);
    assert!(uds.is_silent(ECU_EGS));
    let egs_req = ReadDidRequest::single(ECU_EGS, 0x6000).unwrap();
    assert_eq!(
        uds.send_read(&cat, &mock, &egs_req, false, 7000),
        Err(UdsError::EcuSilent(ECU_EGS))
    );
    uds.wake(Some(ECU_EGS));
    assert!(!uds.is_silent(ECU_EGS));
    assert!(uds.send_read(&cat, &mock, &egs_req, false, 7000).is_ok());

    // StandardDidTables decoders
    // SME HV voltage 365.40V -> 36540 = 0x8EBC
    let hv_v = StandardDidTables::sme_hv_voltage()[0]
        .decode_reply(&[0x62, 0xDD, 0xB4, 0x8E, 0xBC])
        .unwrap();
    assert!((hv_v - 365.4).abs() < 0.01);

    // SME HV current signed -45.50A -> -4550 = 0xFFFFEE3A
    let hv_i = StandardDidTables::sme_hv_current()[0]
        .decode_reply(&[0x62, 0xDD, 0x69, 0xFF, 0xFF, 0xEE, 0x3A])
        .unwrap();
    assert!((hv_i - (-45.5)).abs() < 0.01);

    // SME SoC 68.5% -> 685 = 0x02AD
    let soc = StandardDidTables::sme_soc()[0]
        .decode_reply(&[0x62, 0xDD, 0xBC, 0x02, 0xAD])
        .unwrap();
    assert!((soc - 68.5).abs() < 0.05);

    // EGS gearbox oil 82 C -> 122 = 0x7A
    let gbx = StandardDidTables::egs_gearbox_oil()[0]
        .decode_reply(&[0x62, 0x60, 0x00, 0x7A])
        .unwrap();
    assert!((gbx - 82.0).abs() < 0.01);

    // DSC 0xDBE5 6-channel pressure (k1=12.0, k2=11.5, ch4=18.5 bar)
    let dsc_e5 = decode_dsc_pressure(
        0xDBE5,
        &[
            0x62, 0xDB, 0xE5, 0x00, 0x78, 0x00, 0x73, 0x00, 0xB9, 0x00, 0x00, 0x00, 0xB0, 0x00,
            0x00,
        ],
    )
    .unwrap();
    assert_eq!(dsc_e5.did_hex, "DBE5");
    assert!((dsc_e5.wheel_max - 18.5).abs() < 0.05);
    assert!((dsc_e5.master_max - 12.0).abs() < 0.05);

    // DSC 0xDB29 2-channel pressure + 0xDBF5 pedal + 0xDBF6 regen
    let dsc_29 = decode_dsc_pressure(0xDB29, &[0x62, 0xDB, 0x29, 0x00, 0x64, 0x00, 0xC8]).unwrap();
    assert!((dsc_29.wheel_max - 20.0).abs() < 0.05);
    let ped = decode_dsc_pedal(&[0x62, 0xDB, 0xF5, 0x05, 0xDC, 0x00, 0x00, 0x00, 0x10, 0x00, 0x64])
        .unwrap();
    assert!((ped.weg_ist_mm.unwrap() - 15.0).abs() < 0.05);
    let reg = decode_dsc_regen(&[0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0xA8]).unwrap();
    assert_eq!(reg.regen_soll_nm, Some(-400.0));
    assert_eq!(reg.regen_ist_nm, Some(-344.0));

    // TASU response framing roundtrip
    let raw = build_tasu_response_bytes(ECU_DSC, &[0x62, 0xF1, 0x50, 0x01, 0x02, 0x03]);
    assert_eq!(
        parse_tasu_response_bytes(&raw),
        TasuResponseFrame::UdsReply {
            ecu: ECU_DSC,
            uds: vec![0x62, 0xF1, 0x50, 0x01, 0x02, 0x03],
        }
    );
}
