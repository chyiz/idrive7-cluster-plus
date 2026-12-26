//! Strict Read-Only UDS (`0x22` ReadDataByIdentifier ONLY) over `InternalTasu` (`tester 0xF2`).
//!
//! Security contract (matching `vendor/mgu-kit/runtime/readonly-diag.js` and Roadmap §2.4/4.3):
//! - **Type-enforced**: `ReadDidRequest` has private fields and can ONLY represent UDS service `0x22`
//!   ReadDataByIdentifier (`1..=8` DIDs to a single ECU `target != 0xDF`, or functional `22 F1 50`
//!   to `0xDF`). It is compile-time impossible to construct write, session, reset, security-access,
//!   routine-control, I/O-control, clear-DTC, or download services (`0x10`, `0x11`, `0x14`, `0x27`,
//!   `0x28`, `0x2C`, `0x2E`, `0x2F`, `0x31`, `0x34..=0x37`, `0x3E`, `0x85`).
//! - **Transport-boundary allowlist**: `validate_raw_uds_frame()` additionally hard-rejects ANY
//!   service ID != `0x22` (and any non-`F150` functional request) before bytes can ever leave
//!   `InternalTasuClient`, incrementing `stats.blocked`.
//! - **Sleep-guard & pacing**: honors monotonic sleep guard (refuses to send when parked/asleep),
//!   25ms minimum gap, 1s NRC `0x21` busy backoff, and per-ECU `silent_after` skip until `wake()`.

use std::collections::{BTreeMap, HashMap};
use std::fmt;

use crate::someip::codec::{
    decode_event_outputs, decode_method_outputs, encode_method_inputs, SomeipValue,
};
use crate::someip::schema::SomeipCatalog;
use crate::someip::transport::{EventType, Reliability, SomeipTransport};
use crate::types::UdsStatsDiag;

pub const TASU_INTERFACE: &str =
    "com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu";
pub const TASU_INSTANCE: &str = "SystemFunctionsInternalTasuInst1";
pub const TESTER_ADDRESS: u8 = 0xF2;
pub const FUNCTIONAL_ALL_ECUS: u8 = 0xDF;
pub const SERVICE_READ_DATA_BY_ID: u8 = 0x22;
pub const DISCOVER_DID: u16 = 0xF150;
pub const MAX_DIDS_PER_REQUEST: usize = 8;

pub const ECU_SME: u8 = 0x07;
pub const ECU_DME: u8 = 0x12;
pub const ECU_EGS: u8 = 0x18;
pub const ECU_DSC: u8 = 0x29;

pub const DEFAULT_GAP_MS: u64 = 25;
pub const BUSY_NRC_BACKOFF_MS: u64 = 1000;
pub const DEFAULT_SILENT_AFTER: u32 = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UdsError {
    ForbiddenService { service_id: u8, reason: &'static str },
    InvalidRequest(String),
    SleepGuardActive,
    EcuSilent(u8),
    NotAvailable,
    Transport(String),
    Codec(String),
}

impl fmt::Display for UdsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            UdsError::ForbiddenService { service_id, reason } => {
                write!(
                    f,
                    "read-only UDS gate blocked service 0x{service_id:02X}: {reason}"
                )
            }
            UdsError::InvalidRequest(m) => write!(f, "invalid read-only UDS request: {m}"),
            UdsError::SleepGuardActive => {
                write!(f, "sleep guard active: UDS requests held so vehicle can sleep")
            }
            UdsError::EcuSilent(ecu) => write!(f, "ECU 0x{ecu:02X} marked silent"),
            UdsError::NotAvailable => write!(f, "InternalTasu service not available"),
            UdsError::Transport(m) => write!(f, "TASU transport error: {m}"),
            UdsError::Codec(m) => write!(f, "TASU codec error: {m}"),
        }
    }
}

impl std::error::Error for UdsError {}

/// Transport-boundary security validator: strictly allows ONLY `0x22` ReadDataByIdentifier.
/// Rejects ALL write/session/reset/routine/security/download/non-0x22 services unconditionally.
pub fn validate_raw_uds_frame(
    target: u8,
    service_id: u8,
    data: &[u8],
    functional: bool,
) -> Result<(), UdsError> {
    if service_id != SERVICE_READ_DATA_BY_ID {
        return Err(UdsError::ForbiddenService {
            service_id,
            reason: "only service 0x22 ReadDataByIdentifier is permitted",
        });
    }
    if data.len() < 2 || data.len() > MAX_DIDS_PER_REQUEST * 2 || !data.len().is_multiple_of(2) {
        return Err(UdsError::InvalidRequest(format!(
            "0x22 requires 1..={MAX_DIDS_PER_REQUEST} 2-byte DIDs, got {} bytes",
            data.len()
        )));
    }
    if functional != (target == FUNCTIONAL_ALL_ECUS) {
        return Err(UdsError::InvalidRequest(
            "0xDF may only be used as a functional broadcast request".to_string(),
        ));
    }
    if functional {
        let did = u16::from_be_bytes([data[0], data[1]]);
        if data.len() != 2 || did != DISCOVER_DID {
            return Err(UdsError::ForbiddenService {
                service_id,
                reason: "only functional 22 F1 50 discovery is permitted on 0xDF",
            });
        }
    }
    Ok(())
}

/// Compile-time read-only UDS request (`0x22` ReadDataByIdentifier ONLY).
/// Because all fields are private, callers cannot forge any forbidden UDS service ID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadDidRequest {
    target: u8,
    dids: Vec<u16>,
    functional: bool,
}

impl ReadDidRequest {
    /// Build a physical `0x22` request for 1..=8 DIDs to a single ECU (`ecu != 0xDF`).
    pub fn physical(ecu: u8, dids: &[u16]) -> Result<Self, UdsError> {
        if ecu == FUNCTIONAL_ALL_ECUS {
            return Err(UdsError::InvalidRequest(
                "physical ReadDidRequest cannot target functional broadcast 0xDF".to_string(),
            ));
        }
        if dids.is_empty() || dids.len() > MAX_DIDS_PER_REQUEST {
            return Err(UdsError::InvalidRequest(format!(
                "expected 1..={MAX_DIDS_PER_REQUEST} DIDs, got {}",
                dids.len()
            )));
        }
        Ok(Self {
            target: ecu,
            dids: dids.to_vec(),
            functional: false,
        })
    }

    /// Build a single-DID physical `0x22` request.
    pub fn single(ecu: u8, did: u16) -> Result<Self, UdsError> {
        Self::physical(ecu, &[did])
    }

    /// Build the sole allowed functional broadcast request (`0xDF`: `22 F1 50` ECU discovery).
    pub fn discover() -> Self {
        Self {
            target: FUNCTIONAL_ALL_ECUS,
            dids: vec![DISCOVER_DID],
            functional: true,
        }
    }

    pub fn target(&self) -> u8 {
        self.target
    }

    pub const fn service_id(&self) -> u8 {
        SERVICE_READ_DATA_BY_ID
    }

    pub fn dids(&self) -> &[u16] {
        &self.dids
    }

    pub fn is_functional(&self) -> bool {
        self.functional
    }

    pub fn data_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.dids.len() * 2);
        for &did in &self.dids {
            out.extend_from_slice(&did.to_be_bytes());
        }
        out
    }
}

/// Parsed `InternalTasu.sendTasuResponse` event frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TasuResponseFrame {
    UdsReply { ecu: u8, uds: Vec<u8> },
    TransportReject { code: u8 },
    TasuError(String),
    ShortFrame(Vec<u8>),
}

/// Parse the raw 9-byte BMW TASU frame header (`[2] == 0x7F` reject, `[6]` = ECU addr, `[9..]` = UDS).
pub fn parse_tasu_response_bytes(bytes: &[u8]) -> TasuResponseFrame {
    if bytes.len() >= 5 && bytes[2] == 0x7F {
        return TasuResponseFrame::TransportReject { code: bytes[4] };
    }
    if bytes.len() < 10 {
        return TasuResponseFrame::ShortFrame(bytes.to_vec());
    }
    TasuResponseFrame::UdsReply {
        ecu: bytes[6],
        uds: bytes[9..].to_vec(),
    }
}

/// Build a synthetic 9-byte TASU response frame wrapping an ECU's UDS reply (useful for replay tests).
pub fn build_tasu_response_bytes(ecu: u8, uds: &[u8]) -> Vec<u8> {
    let mut frame = vec![0u8; 9 + uds.len()];
    frame[6] = ecu;
    frame[7] = TESTER_ADDRESS;
    frame[9..].copy_from_slice(uds);
    frame
}

pub fn nrc_description(nrc: u8) -> &'static str {
    match nrc {
        0x10 => "general reject",
        0x11 => "service not supported",
        0x12 => "sub-function not supported",
        0x13 => "bad length",
        0x21 => "busy",
        0x22 => "conditions not correct",
        0x31 => "out of range",
        0x33 => "security access denied",
        0x72 => "programming failure",
        0x78 => "pending",
        0x7E | 0x7F => "not supported in session",
        _ => "unknown",
    }
}

/// A single UDS `0x22` candidate DID with scaling and plausibility bounds (matching `app.json`).
#[derive(Debug, Clone)]
pub struct DidCandidate {
    pub ecu: u8,
    pub did: u16,
    pub bytes: usize,
    pub at: usize,
    pub factor: f64,
    pub offset: f64,
    pub signed: bool,
    pub bit: Option<u8>,
    pub min: Option<f64>,
    pub max: Option<f64>,
}

impl DidCandidate {
    /// Decode a positive `0x62` UDS reply for this candidate, validating DID echo and bounds.
    pub fn decode_reply(&self, uds: &[u8]) -> Option<f64> {
        if !is_positive_did(uds, self.did) {
            return None;
        }
        let start = 3 + self.at;
        if self.bytes == 0 || self.bytes > 8 || uds.len() < start + self.bytes {
            return None;
        }
        let mut raw_u: u64 = 0;
        for &b in &uds[start..start + self.bytes] {
            raw_u = (raw_u << 8) | u64::from(b);
        }
        let mut raw_i: i64 = if self.signed {
            let bits = (self.bytes * 8) as u32;
            if bits < 64 && (raw_u & (1u64 << (bits - 1))) != 0 {
                (raw_u as i64) - (1i64 << bits)
            } else {
                raw_u as i64
            }
        } else {
            raw_u as i64
        };
        if let Some(bit_idx) = self.bit {
            raw_i = (raw_i >> bit_idx) & 1;
        }
        let val = (raw_i as f64) * self.factor + self.offset;
        if !val.is_finite() {
            return None;
        }
        if let Some(lo) = self.min {
            if val < lo {
                return None;
            }
        }
        if let Some(hi) = self.max {
            if val > hi {
                return None;
            }
        }
        Some(val)
    }
}

pub fn is_positive_did(uds: &[u8], did: u16) -> bool {
    uds.len() >= 4
        && uds[0] == 0x62
        && uds[1] == ((did >> 8) as u8)
        && uds[2] == (did as u8)
}

fn s16_at_did(uds: &[u8], byte_offset: usize) -> Option<i16> {
    let idx = 3 + byte_offset;
    if uds.len() < idx + 2 {
        return None;
    }
    let u = u16::from_be_bytes([uds[idx], uds[idx + 1]]);
    if u == 0x7FFF || u == 0x8000 {
        return None;
    }
    Some(u as i16)
}

pub fn hex_upper(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0F) as usize] as char);
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedDscPressure {
    pub did_hex: &'static str,
    pub k1: Option<f32>,
    pub k2: Option<f32>,
    pub ch4: Option<f32>,
    pub ch6: Option<f32>,
    pub ch8: Option<f32>,
    pub ch10: Option<f32>,
    pub wheel_max: f32,
    pub master_max: f32,
    pub raw_hex: String,
}

/// Decode DSC `0x29` hydraulic pressure DIDs (`0xDBE5` 6-channel or `0xDB29` 2-channel).
pub fn decode_dsc_pressure(did: u16, uds: &[u8]) -> Option<DecodedDscPressure> {
    if !is_positive_did(uds, did) {
        return None;
    }
    let clamp_bar = |raw: Option<i16>| -> Option<f32> {
        let b = f32::from(raw?) * 0.1;
        if (-5.0..=250.0).contains(&b) {
            Some(b.max(0.0))
        } else {
            None
        }
    };
    match did {
        0xDBE5 => {
            let k1 = clamp_bar(s16_at_did(uds, 0));
            let k2 = clamp_bar(s16_at_did(uds, 2));
            let ch4 = clamp_bar(s16_at_did(uds, 4));
            let ch6 = clamp_bar(s16_at_did(uds, 6));
            let ch8 = clamp_bar(s16_at_did(uds, 8));
            let ch10 = clamp_bar(s16_at_did(uds, 10));
            let wheel_max = [ch4, ch6, ch8, ch10]
                .into_iter()
                .flatten()
                .fold(0.0f32, f32::max);
            let master_max = [k1, k2].into_iter().flatten().fold(0.0f32, f32::max);
            Some(DecodedDscPressure {
                did_hex: "DBE5",
                k1,
                k2,
                ch4,
                ch6,
                ch8,
                ch10,
                wheel_max,
                master_max,
                raw_hex: hex_upper(uds),
            })
        }
        0xDB29 => {
            let tmc = clamp_bar(s16_at_did(uds, 0));
            let sys = clamp_bar(s16_at_did(uds, 2));
            Some(DecodedDscPressure {
                did_hex: "DB29",
                k1: tmc,
                k2: sys,
                ch4: sys,
                ch6: None,
                ch8: None,
                ch10: None,
                wheel_max: sys.unwrap_or(0.0),
                master_max: tmc.unwrap_or(0.0),
                raw_hex: hex_upper(uds),
            })
        }
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedDscPedal {
    pub weg_ist_mm: Option<f32>,
    pub weg_null_mm: Option<f32>,
    pub weg_leer_mm: Option<f32>,
    pub raw_hex: String,
}

pub fn decode_dsc_pedal(uds: &[u8]) -> Option<DecodedDscPedal> {
    if !is_positive_did(uds, 0xDBF5) {
        return None;
    }
    Some(DecodedDscPedal {
        weg_ist_mm: s16_at_did(uds, 0).map(|v| f32::from(v) * 0.01),
        weg_null_mm: s16_at_did(uds, 4).map(|v| f32::from(v) * 0.01),
        weg_leer_mm: s16_at_did(uds, 6).map(|v| f32::from(v) * 0.01),
        raw_hex: hex_upper(uds),
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedDscRegen {
    pub regen_soll_nm: Option<f32>,
    pub regen_ist_nm: Option<f32>,
    pub raw_hex: String,
}

pub fn decode_dsc_regen(uds: &[u8]) -> Option<DecodedDscRegen> {
    if !is_positive_did(uds, 0xDBF6) {
        return None;
    }
    Some(DecodedDscRegen {
        regen_soll_nm: s16_at_did(uds, 0).map(f32::from),
        regen_ist_nm: s16_at_did(uds, 2).map(f32::from),
        raw_hex: hex_upper(uds),
    })
}

/// Built-in BMW G30/ID7 read-only `0x22` DID candidate tables (matching `app.json` `config.dids`).
pub struct StandardDidTables;

impl StandardDidTables {
    pub fn sme_hv_voltage() -> Vec<DidCandidate> {
        vec![
            DidCandidate {
                ecu: ECU_SME,
                did: 0xDDB4,
                bytes: 2,
                at: 0,
                factor: 0.01,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(150.0),
                max: Some(500.0),
            },
            DidCandidate {
                ecu: ECU_SME,
                did: 0xDD68,
                bytes: 2,
                at: 0,
                factor: 0.01,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(150.0),
                max: Some(500.0),
            },
            DidCandidate {
                ecu: ECU_SME,
                did: 0xDD66,
                bytes: 2,
                at: 0,
                factor: 0.01,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(150.0),
                max: Some(500.0),
            },
            DidCandidate {
                ecu: ECU_SME,
                did: 0xDDEF,
                bytes: 2,
                at: 0,
                factor: 1.0,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(150.0),
                max: Some(500.0),
            },
        ]
    }

    pub fn sme_hv_current() -> Vec<DidCandidate> {
        vec![DidCandidate {
            ecu: ECU_SME,
            did: 0xDD69,
            bytes: 4,
            at: 0,
            factor: 0.01,
            offset: 0.0,
            signed: true,
            bit: None,
            min: Some(-800.0),
            max: Some(800.0),
        }]
    }

    pub fn sme_soc() -> Vec<DidCandidate> {
        vec![DidCandidate {
            ecu: ECU_SME,
            did: 0xDDBC,
            bytes: 2,
            at: 0,
            factor: 0.1,
            offset: 0.0,
            signed: false,
            bit: None,
            min: Some(0.0),
            max: Some(100.0),
        }]
    }

    pub fn sme_cell_temp() -> Vec<DidCandidate> {
        vec![DidCandidate {
            ecu: ECU_SME,
            did: 0xDDC0,
            bytes: 2,
            at: 4,
            factor: 0.01,
            offset: 0.0,
            signed: true,
            bit: None,
            min: Some(-40.0),
            max: Some(80.0),
        }]
    }

    pub fn dme_fuel_rate() -> Vec<DidCandidate> {
        vec![
            DidCandidate {
                ecu: ECU_DME,
                did: 0x5656,
                bytes: 2,
                at: 0,
                factor: 0.00429153,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(0.0),
                max: Some(150.0),
            },
            DidCandidate {
                ecu: ECU_DME,
                did: 0xF45E,
                bytes: 2,
                at: 0,
                factor: 0.05,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(0.0),
                max: Some(150.0),
            },
            DidCandidate {
                ecu: ECU_DME,
                did: 0x4521,
                bytes: 2,
                at: 0,
                factor: 0.134228,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(0.0),
                max: Some(150.0),
            },
        ]
    }

    pub fn dme_v12() -> Vec<DidCandidate> {
        vec![
            DidCandidate {
                ecu: ECU_DME,
                did: 0xF442,
                bytes: 2,
                at: 0,
                factor: 0.001,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(5.0),
                max: Some(18.0),
            },
            DidCandidate {
                ecu: ECU_SME,
                did: 0xF442,
                bytes: 2,
                at: 0,
                factor: 0.001,
                offset: 0.0,
                signed: false,
                bit: None,
                min: Some(5.0),
                max: Some(18.0),
            },
        ]
    }

    pub fn dme_iat() -> Vec<DidCandidate> {
        vec![DidCandidate {
            ecu: ECU_DME,
            did: 0xF40F,
            bytes: 1,
            at: 0,
            factor: 1.0,
            offset: -40.0,
            signed: false,
            bit: None,
            min: Some(-40.0),
            max: Some(150.0),
        }]
    }

    pub fn dme_oil_temp() -> Vec<DidCandidate> {
        vec![DidCandidate {
            ecu: ECU_DME,
            did: 0xF45C,
            bytes: 1,
            at: 0,
            factor: 1.0,
            offset: -40.0,
            signed: false,
            bit: None,
            min: Some(-40.0),
            max: Some(170.0),
        }]
    }

    pub fn egs_gearbox_oil() -> Vec<DidCandidate> {
        vec![DidCandidate {
            ecu: ECU_EGS,
            did: 0x6000,
            bytes: 1,
            at: 0,
            factor: 1.0,
            offset: -40.0,
            signed: false,
            bit: None,
            min: Some(-40.0),
            max: Some(160.0),
        }]
    }
}

/// Strictly read-only `InternalTasu` UDS client (`0x22` only).
pub struct ReadOnlyUdsClient {
    service_id: u16,
    instance_id: u16,
    major_version: u8,
    send_method_id: u16,
    send_reliable: bool,
    resp_event_id: u16,
    resp_eventgroup: u16,
    resp_selective: bool,
    available: bool,
    subscribed: bool,
    gap_ms: u64,
    silent_after: u32,
    next_allowed_ms: u64,
    misses: HashMap<u8, u32>,
    stats: UdsStatsDiag,
}

impl ReadOnlyUdsClient {
    /// Construct from loaded `SomeipCatalog` (resolving exact `InternalTasu` IDs at runtime).
    pub fn from_catalog(catalog: &SomeipCatalog) -> Result<Self, UdsError> {
        let iface = catalog
            .interface(TASU_INTERFACE)
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let inst_id = catalog
            .instance_id(TASU_INTERFACE, TASU_INSTANCE)
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let method = catalog
            .method(TASU_INTERFACE, "sendTasuRequest")
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let event = catalog
            .event(TASU_INTERFACE, "sendTasuResponse")
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        Ok(Self {
            service_id: iface.service_id,
            instance_id: inst_id,
            major_version: iface.major_version,
            send_method_id: method.method_id,
            send_reliable: method.reliable.unwrap_or(true),
            resp_event_id: event.event_id,
            resp_eventgroup: event.eventgroups.first().copied().unwrap_or(1),
            resp_selective: event.selective,
            available: false,
            subscribed: false,
            gap_ms: DEFAULT_GAP_MS,
            silent_after: DEFAULT_SILENT_AFTER,
            next_allowed_ms: 0,
            misses: HashMap::new(),
            stats: UdsStatsDiag::default(),
        })
    }

    pub fn service_id(&self) -> u16 {
        self.service_id
    }

    pub fn instance_id(&self) -> u16 {
        self.instance_id
    }

    pub fn response_event_id(&self) -> u16 {
        self.resp_event_id
    }

    pub fn send_method_id(&self) -> u16 {
        self.send_method_id
    }

    pub fn is_available(&self) -> bool {
        self.available
    }

    pub fn is_subscribed(&self) -> bool {
        self.subscribed
    }

    pub fn stats(&self) -> UdsStatsDiag {
        let mut s = self.stats.clone();
        s.sme_silent = self.is_silent(ECU_SME);
        s
    }

    pub fn set_available(&mut self, avail: bool) {
        self.available = avail;
    }

    pub fn set_silent_after(&mut self, threshold: u32) {
        self.silent_after = threshold.max(1);
    }

    pub fn is_silent(&self, ecu: u8) -> bool {
        self.misses.get(&ecu).copied().unwrap_or(0) >= self.silent_after
    }

    pub fn wake(&mut self, ecu: Option<u8>) {
        match ecu {
            Some(addr) => {
                self.misses.remove(&addr);
            }
            None => self.misses.clear(),
        }
    }

    pub fn can_send_at(&self, now_ms: u64) -> bool {
        now_ms >= self.next_allowed_ms
    }

    /// Subscribe to `InternalTasu` service + `sendTasuResponse` selective event.
    pub fn attach(&mut self, transport: &dyn SomeipTransport) -> Result<(), UdsError> {
        if self.subscribed {
            return Ok(());
        }
        transport
            .request_service(
                self.service_id,
                self.instance_id,
                self.major_version,
                crate::someip::transport::ANY_MINOR,
            )
            .map_err(|e| UdsError::Transport(e.to_string()))?;
        let ev_type = if self.resp_selective {
            EventType::SelectiveEvent
        } else {
            EventType::Event
        };
        transport
            .request_event(
                self.service_id,
                self.instance_id,
                self.resp_event_id,
                self.resp_eventgroup,
                ev_type,
                Reliability::Unknown,
            )
            .map_err(|e| UdsError::Transport(e.to_string()))?;
        transport
            .subscribe(
                self.service_id,
                self.instance_id,
                self.resp_eventgroup,
                self.major_version,
                self.resp_event_id,
            )
            .map_err(|e| UdsError::Transport(e.to_string()))?;
        self.subscribed = true;
        Ok(())
    }

    /// Unsubscribe & release `InternalTasu` (used when demand drops to zero or shutting down).
    pub fn detach(&mut self, transport: &dyn SomeipTransport) -> Result<(), UdsError> {
        if !self.subscribed {
            return Ok(());
        }
        let _ = transport.unsubscribe(
            self.service_id,
            self.instance_id,
            self.resp_eventgroup,
            self.resp_event_id,
        );
        let _ = transport.release_event(self.service_id, self.instance_id, self.resp_event_id);
        let _ = transport.release_service(self.service_id, self.instance_id);
        self.subscribed = false;
        self.available = false;
        Ok(())
    }

    /// Send a type-enforced read-only `0x22` request over `InternalTasu.sendTasuRequest`.
    pub fn send_read(
        &mut self,
        catalog: &SomeipCatalog,
        transport: &dyn SomeipTransport,
        req: &ReadDidRequest,
        sleep_guard_active: bool,
        now_ms: u64,
    ) -> Result<u16, UdsError> {
        let data = req.data_bytes();
        self.send_checked_raw(
            catalog,
            transport,
            req.target(),
            req.service_id(),
            &data,
            req.is_functional(),
            sleep_guard_active,
            now_ms,
        )
    }

    /// Transport-boundary security gate. Exported so integration tests can verify directly
    /// that ANY forbidden service (`0x10`, `0x11`, `0x2E`, `0x31`, etc.) is hard-rejected
    /// BEFORE encoding or touching `SomeipTransport`, incrementing `stats.blocked`.
    #[allow(clippy::too_many_arguments)]
    pub fn send_checked_raw(
        &mut self,
        catalog: &SomeipCatalog,
        transport: &dyn SomeipTransport,
        target: u8,
        service_id: u8,
        data: &[u8],
        functional: bool,
        sleep_guard_active: bool,
        now_ms: u64,
    ) -> Result<u16, UdsError> {
        if let Err(err) = validate_raw_uds_frame(target, service_id, data, functional) {
            self.stats.blocked += 1;
            return Err(err);
        }
        if sleep_guard_active {
            return Err(UdsError::SleepGuardActive);
        }
        if !self.available {
            return Err(UdsError::NotAvailable);
        }
        if !functional && self.is_silent(target) {
            return Err(UdsError::EcuSilent(target));
        }

        let method = catalog
            .method(TASU_INTERFACE, "sendTasuRequest")
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let mut args = BTreeMap::new();
        args.insert("sourceAddress".to_string(), SomeipValue::U8(TESTER_ADDRESS));
        args.insert("targetAddress".to_string(), SomeipValue::U8(target));
        args.insert("serviceID".to_string(), SomeipValue::U8(service_id));
        args.insert("subroutineID".to_string(), SomeipValue::U8(0));
        args.insert(
            "udsDataLength".to_string(),
            SomeipValue::U16(data.len() as u16),
        );
        args.insert("udsData".to_string(), SomeipValue::Bytes(data.to_vec()));
        args.insert("deadlockTime".to_string(), SomeipValue::U32(0));

        let payload =
            encode_method_inputs(catalog, method, &args).map_err(|e| UdsError::Codec(e.to_string()))?;

        let session = transport
            .send_request(
                self.service_id,
                self.instance_id,
                self.send_method_id,
                self.major_version,
                self.send_reliable,
                true,
                &payload,
            )
            .map_err(|e| UdsError::Transport(e.to_string()))?;

        self.stats.sent += 1;
        self.next_allowed_ms = self.next_allowed_ms.max(now_ms.saturating_add(self.gap_ms));
        Ok(session)
    }

    /// Decode a `sendTasuRequest` method reply verdict string (e.g. `"NO_ERROR"`).
    pub fn decode_send_verdict(
        &self,
        catalog: &SomeipCatalog,
        payload: &[u8],
    ) -> Result<String, UdsError> {
        let method = catalog
            .method(TASU_INTERFACE, "sendTasuRequest")
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let outputs = decode_method_outputs(catalog, method, payload)
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let verdict = outputs
            .get("TasuErrorEnum")
            .and_then(|v| {
                v.enum_name()
                    .map(ToOwned::to_owned)
                    .or_else(|| v.enum_value().map(|n| n.to_string()))
            })
            .unwrap_or_else(|| "NO_ERROR".to_string());
        Ok(verdict)
    }

    /// Decode a `sendTasuResponse` event payload into a `TasuResponseFrame`, updating stats/pacing.
    pub fn on_response_event(
        &mut self,
        catalog: &SomeipCatalog,
        payload: &[u8],
        now_ms: u64,
    ) -> Result<TasuResponseFrame, UdsError> {
        let event = catalog
            .event(TASU_INTERFACE, "sendTasuResponse")
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        let outputs = decode_event_outputs(catalog, event, payload)
            .map_err(|e| UdsError::Codec(e.to_string()))?;
        if let Some(err_val) = outputs.get("errorCode") {
            let err_num = err_val.enum_value().unwrap_or(0);
            let err_name = err_val.enum_name().unwrap_or("NO_ERROR");
            if err_num != 0 && err_name != "NO_ERROR" {
                return Ok(TasuResponseFrame::TasuError(err_name.to_string()));
            }
        }
        let bytes = outputs
            .get("udsResponse")
            .and_then(SomeipValue::as_bytes)
            .unwrap_or(&[]);
        let frame = parse_tasu_response_bytes(bytes);
        if let TasuResponseFrame::UdsReply { ecu, ref uds } = frame {
            self.misses.insert(ecu, 0);
            self.stats.replies += 1;
            if uds.len() >= 3 && uds[0] == 0x7F && uds[2] == 0x21 {
                self.next_allowed_ms = self
                    .next_allowed_ms
                    .max(now_ms.saturating_add(BUSY_NRC_BACKOFF_MS));
            }
        }
        Ok(frame)
    }

    /// Record a missed/timed-out request for an ECU, marking it silent after `silent_after` misses.
    pub fn record_miss(&mut self, ecu: u8) {
        self.stats.missed += 1;
        let count = self.misses.entry(ecu).or_insert(0);
        *count = count.saturating_add(1);
        if *count == self.silent_after {
            self.stats.silent += 1;
        }
    }
}
