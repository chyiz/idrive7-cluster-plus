//! Runtime SOME/IP interface catalog loader for BMW MGU `/etc/oap/someip/someip-interfaces.json`
//! (and host fixtures such as `design/resources/g30-someip-interfaces.json`).

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs;
use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

pub const DEFAULT_MGU_CATALOG_PATH: &str = "/etc/oap/someip/someip-interfaces.json";

#[derive(Debug, Clone)]
pub enum SchemaError {
    Io(String),
    Parse(String),
    UnknownInterface(String),
    UnknownInstance { iface: String, instance: String },
    UnknownMember { iface: String, member: String },
    UnknownDataType(String),
}

impl fmt::Display for SchemaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SchemaError::Io(e) => write!(f, "schema io error: {e}"),
            SchemaError::Parse(e) => write!(f, "schema parse error: {e}"),
            SchemaError::UnknownInterface(i) => write!(f, "unknown SOME/IP interface: {i}"),
            SchemaError::UnknownInstance { iface, instance } => {
                write!(f, "unknown instance '{instance}' for interface {iface}")
            }
            SchemaError::UnknownMember { iface, member } => {
                write!(f, "unknown member '{member}' on interface {iface}")
            }
            SchemaError::UnknownDataType(t) => write!(f, "unknown SOME/IP datatype: {t}"),
        }
    }
}

impl std::error::Error for SchemaError {}

/// Optional wire-level attribute overrides attached to a field, struct member, or method arg.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WireAttrs {
    pub dimension: u8,
    pub array_length_width: Option<u8>,
    pub array_min_length: Option<u32>,
    pub array_max_length: Option<u32>,
    pub string_encoding: Option<String>,
    pub string_length: Option<u32>,
    pub string_length_width: Option<u8>,
    pub bit_width: Option<u8>,
    pub alias: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StructMemberDef {
    pub name: String,
    pub data_ref: String,
    pub attrs: WireAttrs,
}

#[derive(Debug, Clone)]
pub struct UnionMemberDef {
    pub name: String,
    pub data_ref: String,
    pub attrs: WireAttrs,
}

#[derive(Debug, Clone)]
pub enum DataTypeKind {
    Struct {
        extends: Option<String>,
        members: Vec<StructMemberDef>,
    },
    Enum {
        extends: Option<String>,
        enum_width: Option<u8>,
        bit_width: Option<u8>,
        items: BTreeMap<String, i64>,
        by_value: HashMap<i64, String>,
    },
    Typedef {
        data_ref: String,
        attrs: WireAttrs,
    },
    Array {
        data_ref: String,
        attrs: WireAttrs,
    },
    Union {
        members: Vec<UnionMemberDef>,
        union_length_width: Option<u8>,
        union_type_width: Option<u8>,
    },
    Map {
        key_data_ref: String,
        value_data_ref: String,
    },
}

#[derive(Debug, Clone)]
pub struct DataTypeDef {
    pub name: String,
    pub kind: DataTypeKind,
}

#[derive(Debug, Clone)]
pub struct EndpointDef {
    pub id: u16,
    pub reliable: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct NotifierDef {
    pub id: u16,
    pub eventgroups: Vec<u16>,
    pub reliable: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct FieldDef {
    pub name: String,
    pub data_ref: String,
    pub attrs: WireAttrs,
    pub getter: Option<EndpointDef>,
    pub setter: Option<EndpointDef>,
    pub notifier: Option<NotifierDef>,
}

#[derive(Debug, Clone)]
pub struct ParamDef {
    pub name: String,
    pub data_ref: String,
    pub attrs: WireAttrs,
}

#[derive(Debug, Clone)]
pub struct MethodDef {
    pub name: String,
    pub method_id: u16,
    pub fire_and_forget: bool,
    pub reliable: Option<bool>,
    pub inputs: Vec<ParamDef>,
    pub outputs: Vec<ParamDef>,
}

#[derive(Debug, Clone)]
pub struct EventDef {
    pub name: String,
    pub event_id: u16,
    pub eventgroups: Vec<u16>,
    pub selective: bool,
    pub reliable: Option<bool>,
    pub outputs: Vec<ParamDef>,
}

#[derive(Debug, Clone)]
pub struct InterfaceDef {
    pub name: String,
    pub service_id: u16,
    pub major_version: u8,
    pub minor_version: u32,
    pub fields: HashMap<String, FieldDef>,
    pub methods: HashMap<String, MethodDef>,
    pub events: HashMap<String, EventDef>,
}

/// Resolved target for an incoming SOME/IP notification/response ID on a service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchTarget {
    FieldNotifier { iface: String, field: String },
    FieldGetterReply { iface: String, field: String },
    Event { iface: String, event: String },
    MethodReply { iface: String, method: String },
}

/// Runtime SOME/IP catalog parsed from BMW MGU's `someip-interfaces.json`.
#[derive(Debug, Clone, Default)]
pub struct SomeipCatalog {
    pub datatypes: HashMap<String, DataTypeDef>,
    pub interfaces: HashMap<String, InterfaceDef>,
    pub instance_ids: HashMap<String, HashMap<String, u16>>,
    by_service_id: HashMap<u16, Vec<String>>,
    dispatch: HashMap<(u16, u16), DispatchTarget>,
}

// --- Raw JSON deserialization types ---

#[derive(Deserialize)]
struct RawCatalog {
    #[serde(default)]
    datatypes: HashMap<String, Value>,
    #[serde(default)]
    interfaces: HashMap<String, RawInterface>,
    #[serde(default, rename = "instanceIDs")]
    instance_ids: HashMap<String, HashMap<String, u16>>,
}

#[derive(Deserialize)]
struct RawVersion {
    #[serde(default)]
    major: u8,
    #[serde(default)]
    minor: u32,
}

#[derive(Deserialize)]
struct RawInterface {
    #[serde(default)]
    name: String,
    #[serde(rename = "serviceId")]
    service_id: u16,
    #[serde(default)]
    version: Option<RawVersion>,
    #[serde(default)]
    fields: HashMap<String, Value>,
    #[serde(default)]
    methods: HashMap<String, Value>,
    #[serde(default)]
    events: HashMap<String, Value>,
}

fn parse_u8(v: Option<&Value>) -> Option<u8> {
    v.and_then(Value::as_u64).and_then(|n| u8::try_from(n).ok())
}

fn parse_u16(v: Option<&Value>) -> Option<u16> {
    v.and_then(Value::as_u64).and_then(|n| u16::try_from(n).ok())
}

fn parse_u32(v: Option<&Value>) -> Option<u32> {
    v.and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok())
}

fn parse_attrs(obj: &serde_json::Map<String, Value>) -> WireAttrs {
    WireAttrs {
        dimension: parse_u8(obj.get("dimension")).unwrap_or(0),
        array_length_width: parse_u8(obj.get("arrayLengthWidth")),
        array_min_length: parse_u32(obj.get("arrayMinLength")),
        array_max_length: parse_u32(obj.get("arrayMaxLength")),
        string_encoding: obj
            .get("stringEncoding")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        string_length: parse_u32(obj.get("stringLength")),
        string_length_width: parse_u8(obj.get("stringLengthWidth")),
        bit_width: parse_u8(obj.get("bitWidth")),
        alias: obj
            .get("alias")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    }
}

fn parse_params(arr: Option<&Value>) -> Vec<ParamDef> {
    let Some(list) = arr.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(data_ref) = obj.get("dataRef").and_then(Value::as_str) else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        out.push(ParamDef {
            name,
            data_ref: data_ref.to_string(),
            attrs: parse_attrs(obj),
        });
    }
    out
}

fn parse_datatype(full_name: &str, val: &Value) -> Option<DataTypeDef> {
    let obj = val.as_object()?;
    let ty = obj.get("type").and_then(Value::as_str)?;
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(full_name)
        .to_string();
    let kind = match ty {
        "struct" => {
            let extends = obj
                .get("extends")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut members = Vec::new();
            if let Some(list) = obj.get("members").and_then(Value::as_array) {
                for m in list {
                    let Some(mo) = m.as_object() else {
                        continue;
                    };
                    let Some(mname) = mo.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(data_ref) = mo.get("dataRef").and_then(Value::as_str) else {
                        continue;
                    };
                    members.push(StructMemberDef {
                        name: mname.to_string(),
                        data_ref: data_ref.to_string(),
                        attrs: parse_attrs(mo),
                    });
                }
            }
            DataTypeKind::Struct { extends, members }
        }
        "enum" => {
            let extends = obj
                .get("extends")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let enum_width = parse_u8(obj.get("enumWidth"));
            let bit_width = parse_u8(obj.get("bitWidth"));
            let mut items = BTreeMap::new();
            let mut by_value = HashMap::new();
            if let Some(map) = obj.get("items").and_then(Value::as_object) {
                for (k, v) in map {
                    if let Some(num) = v.as_i64() {
                        items.insert(k.clone(), num);
                        by_value.entry(num).or_insert_with(|| k.clone());
                    } else if let Some(u) = v.as_u64() {
                        let num = u as i64;
                        items.insert(k.clone(), num);
                        by_value.entry(num).or_insert_with(|| k.clone());
                    }
                }
            }
            DataTypeKind::Enum {
                extends,
                enum_width,
                bit_width,
                items,
                by_value,
            }
        }
        "typedef" => {
            let data_ref = obj.get("dataRef").and_then(Value::as_str)?.to_string();
            DataTypeKind::Typedef {
                data_ref,
                attrs: parse_attrs(obj),
            }
        }
        "array" => {
            let data_ref = obj.get("dataRef").and_then(Value::as_str)?.to_string();
            let mut attrs = parse_attrs(obj);
            if attrs.dimension == 0 {
                attrs.dimension = 1;
            }
            DataTypeKind::Array { data_ref, attrs }
        }
        "union" => {
            let union_length_width = parse_u8(obj.get("unionLengthWidth"));
            let union_type_width = parse_u8(obj.get("unionTypeWidth"));
            let mut members = Vec::new();
            if let Some(list) = obj.get("members").and_then(Value::as_array) {
                for m in list {
                    let Some(mo) = m.as_object() else {
                        continue;
                    };
                    let Some(mname) = mo.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(data_ref) = mo.get("dataRef").and_then(Value::as_str) else {
                        continue;
                    };
                    members.push(UnionMemberDef {
                        name: mname.to_string(),
                        data_ref: data_ref.to_string(),
                        attrs: parse_attrs(mo),
                    });
                }
            }
            DataTypeKind::Union {
                members,
                union_length_width,
                union_type_width,
            }
        }
        "map" => {
            let key_data_ref = obj.get("keyDataRef").and_then(Value::as_str)?.to_string();
            let value_data_ref = obj.get("valueDataRef").and_then(Value::as_str)?.to_string();
            DataTypeKind::Map {
                key_data_ref,
                value_data_ref,
            }
        }
        _ => return None,
    };
    Some(DataTypeDef { name, kind })
}

fn parse_endpoint(val: Option<&Value>) -> Option<EndpointDef> {
    let obj = val?.as_object()?;
    let id = parse_u16(obj.get("id"))?;
    let reliable = obj.get("reliable").and_then(Value::as_bool);
    Some(EndpointDef { id, reliable })
}

fn parse_notifier(val: Option<&Value>) -> Option<NotifierDef> {
    let obj = val?.as_object()?;
    let id = parse_u16(obj.get("id"))?;
    let reliable = obj.get("reliable").and_then(Value::as_bool);
    let eventgroups = obj
        .get("eventgroups")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| parse_u16(Some(x)))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(NotifierDef {
        id,
        eventgroups,
        reliable,
    })
}

/// Strip UTF-8 BOM and any non-JSON preamble line (e.g. captured `ssh ...` command banner
/// in host fixture `g30-someip-interfaces.json`) so parsing always begins at the root `{`.
fn strip_json_preamble(raw: &str) -> Result<&str, SchemaError> {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if trimmed.trim_start().starts_with('{') {
        return Ok(trimmed);
    }
    if let Some(pos) = trimmed.find("\n{") {
        return Ok(&trimmed[pos + 1..]);
    }
    if let Some(pos) = trimmed.find('{') {
        return Ok(&trimmed[pos..]);
    }
    Err(SchemaError::Parse(
        "no JSON object root '{' found in SOME/IP catalog".to_string(),
    ))
}

impl SomeipCatalog {
    /// Load and index a BMW MGU `someip-interfaces.json` catalog from disk.
    pub fn from_file(path: &Path) -> Result<Self, SchemaError> {
        let raw = fs::read_to_string(path)
            .map_err(|e| SchemaError::Io(format!("{}: {e}", path.display())))?;
        Self::from_str(&raw)
    }

    /// Parse and index a SOME/IP catalog from raw text (tolerating leading preamble lines).
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(raw: &str) -> Result<Self, SchemaError> {
        let json_slice = strip_json_preamble(raw)?;
        let parsed: RawCatalog = serde_json::from_str(json_slice)
            .map_err(|e| SchemaError::Parse(e.to_string()))?;

        let mut datatypes = HashMap::with_capacity(parsed.datatypes.len());
        for (k, v) in &parsed.datatypes {
            if let Some(dt) = parse_datatype(k, v) {
                datatypes.insert(k.clone(), dt);
            }
        }

        let mut interfaces = HashMap::with_capacity(parsed.interfaces.len());
        let mut by_service_id: HashMap<u16, Vec<String>> = HashMap::new();
        let mut dispatch: HashMap<(u16, u16), DispatchTarget> = HashMap::new();

        for (if_name, raw_if) in parsed.interfaces {
            let service_id = raw_if.service_id;
            let (major_version, minor_version) = match raw_if.version {
                Some(v) => (v.major, v.minor),
                None => (1, 0),
            };
            let mut fields = HashMap::with_capacity(raw_if.fields.len());
            for (fname, fval) in &raw_if.fields {
                let Some(fobj) = fval.as_object() else {
                    continue;
                };
                let Some(data_ref) = fobj.get("dataRef").and_then(Value::as_str) else {
                    continue;
                };
                let getter = parse_endpoint(fobj.get("getter"));
                let setter = parse_endpoint(fobj.get("setter"));
                let notifier = parse_notifier(fobj.get("notifier"));
                if let Some(ref n) = notifier {
                    dispatch.insert(
                        (service_id, n.id),
                        DispatchTarget::FieldNotifier {
                            iface: if_name.clone(),
                            field: fname.clone(),
                        },
                    );
                }
                if let Some(ref g) = getter {
                    dispatch.insert(
                        (service_id, g.id),
                        DispatchTarget::FieldGetterReply {
                            iface: if_name.clone(),
                            field: fname.clone(),
                        },
                    );
                }
                fields.insert(
                    fname.clone(),
                    FieldDef {
                        name: fname.clone(),
                        data_ref: data_ref.to_string(),
                        attrs: parse_attrs(fobj),
                        getter,
                        setter,
                        notifier,
                    },
                );
            }

            let mut methods = HashMap::with_capacity(raw_if.methods.len());
            for (mname, mval) in &raw_if.methods {
                let Some(mobj) = mval.as_object() else {
                    continue;
                };
                let Some(method_id) = parse_u16(mobj.get("methodId")) else {
                    continue;
                };
                let fire_and_forget = mobj
                    .get("fireAndForget")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let reliable = mobj.get("reliable").and_then(Value::as_bool);
                let inputs = parse_params(mobj.get("inputs"));
                let outputs = parse_params(mobj.get("outputs"));
                dispatch.insert(
                    (service_id, method_id),
                    DispatchTarget::MethodReply {
                        iface: if_name.clone(),
                        method: mname.clone(),
                    },
                );
                methods.insert(
                    mname.clone(),
                    MethodDef {
                        name: mname.clone(),
                        method_id,
                        fire_and_forget,
                        reliable,
                        inputs,
                        outputs,
                    },
                );
            }

            let mut events = HashMap::with_capacity(raw_if.events.len());
            for (ename, eval) in &raw_if.events {
                let Some(eobj) = eval.as_object() else {
                    continue;
                };
                let Some(event_id) = parse_u16(eobj.get("eventId")) else {
                    continue;
                };
                let selective = eobj
                    .get("selective")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let reliable = eobj.get("reliable").and_then(Value::as_bool);
                let eventgroups = eobj
                    .get("eventgroups")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| parse_u16(Some(x)))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let outputs = parse_params(eobj.get("outputs"));
                dispatch.insert(
                    (service_id, event_id),
                    DispatchTarget::Event {
                        iface: if_name.clone(),
                        event: ename.clone(),
                    },
                );
                events.insert(
                    ename.clone(),
                    EventDef {
                        name: ename.clone(),
                        event_id,
                        eventgroups,
                        selective,
                        reliable,
                        outputs,
                    },
                );
            }

            by_service_id
                .entry(service_id)
                .or_default()
                .push(if_name.clone());
            let iface_name = if raw_if.name.is_empty() {
                if_name.clone()
            } else {
                raw_if.name
            };
            interfaces.insert(
                if_name,
                InterfaceDef {
                    name: iface_name,
                    service_id,
                    major_version,
                    minor_version,
                    fields,
                    methods,
                    events,
                },
            );
        }

        Ok(Self {
            datatypes,
            interfaces,
            instance_ids: parsed.instance_ids,
            by_service_id,
            dispatch,
        })
    }

    pub fn interface(&self, name: &str) -> Result<&InterfaceDef, SchemaError> {
        self.interfaces
            .get(name)
            .ok_or_else(|| SchemaError::UnknownInterface(name.to_string()))
    }

    pub fn datatype(&self, name: &str) -> Result<&DataTypeDef, SchemaError> {
        self.datatypes
            .get(name)
            .ok_or_else(|| SchemaError::UnknownDataType(name.to_string()))
    }

    pub fn field(&self, iface: &str, field_name: &str) -> Result<&FieldDef, SchemaError> {
        let def = self.interface(iface)?;
        def.fields
            .get(field_name)
            .ok_or_else(|| SchemaError::UnknownMember {
                iface: iface.to_string(),
                member: field_name.to_string(),
            })
    }

    pub fn method(&self, iface: &str, method_name: &str) -> Result<&MethodDef, SchemaError> {
        let def = self.interface(iface)?;
        def.methods
            .get(method_name)
            .ok_or_else(|| SchemaError::UnknownMember {
                iface: iface.to_string(),
                member: method_name.to_string(),
            })
    }

    pub fn event(&self, iface: &str, event_name: &str) -> Result<&EventDef, SchemaError> {
        let def = self.interface(iface)?;
        def.events
            .get(event_name)
            .ok_or_else(|| SchemaError::UnknownMember {
                iface: iface.to_string(),
                member: event_name.to_string(),
            })
    }

    /// Resolve a symbolic instance name (e.g. `"1"`, `"Main_Instance"`, `"HMI_CID"`,
    /// `"SystemFunctionsInternalTasuInst1"`) or numeric instance string into its `u16` ID.
    pub fn instance_id(&self, iface: &str, instance_name: &str) -> Result<u16, SchemaError> {
        if let Some(map) = self.instance_ids.get(iface) {
            if let Some(&id) = map.get(instance_name) {
                return Ok(id);
            }
            if instance_name == "*" {
                if let Some(&first) = map.values().next() {
                    return Ok(first);
                }
            }
        }
        if let Ok(num) = instance_name.parse::<u16>() {
            return Ok(num);
        }
        Err(SchemaError::UnknownInstance {
            iface: iface.to_string(),
            instance: instance_name.to_string(),
        })
    }

    /// Return all known `(instance_name, instance_id)` entries for an interface.
    pub fn instances(&self, iface: &str) -> Vec<(String, u16)> {
        let Some(map) = self.instance_ids.get(iface) else {
            return Vec::new();
        };
        let mut out: Vec<(String, u16)> = map.iter().map(|(k, &v)| (k.clone(), v)).collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    /// Look up interface names registered under a SOME/IP service ID.
    pub fn interfaces_for_service(&self, service_id: u16) -> &[String] {
        self.by_service_id
            .get(&service_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Look up the field/event/method handler target for `(service_id, method_or_event_id)`.
    pub fn dispatch_target(&self, service_id: u16, member_id: u16) -> Option<&DispatchTarget> {
        self.dispatch.get(&(service_id, member_id))
    }

    /// Resolve effective enum width (in bytes: 1, 2, or 4) walking any `extends` chain.
    pub fn resolve_enum_width(&self, type_name: &str) -> u8 {
        let mut cur = Some(type_name);
        let mut depth = 0;
        while let Some(name) = cur {
            if depth >= 16 {
                break;
            }
            depth += 1;
            let Some(dt) = self.datatypes.get(name) else {
                break;
            };
            match &dt.kind {
                DataTypeKind::Enum {
                    extends,
                    enum_width,
                    ..
                } => {
                    if let Some(w) = enum_width {
                        return *w;
                    }
                    cur = extends.as_deref();
                }
                DataTypeKind::Typedef { data_ref, .. } => {
                    cur = Some(data_ref.as_str());
                }
                _ => break,
            }
        }
        4
    }

    /// Resolve enum item name from integer value across an `extends` chain.
    pub fn resolve_enum_name(&self, type_name: &str, value: i64) -> Option<String> {
        let mut cur = Some(type_name);
        let mut depth = 0;
        while let Some(name) = cur {
            if depth >= 16 {
                break;
            }
            depth += 1;
            let dt = self.datatypes.get(name)?;
            match &dt.kind {
                DataTypeKind::Enum {
                    extends, by_value, ..
                } => {
                    if let Some(label) = by_value.get(&value) {
                        return Some(label.clone());
                    }
                    cur = extends.as_deref();
                }
                DataTypeKind::Typedef { data_ref, .. } => {
                    cur = Some(data_ref.as_str());
                }
                _ => return None,
            }
        }
        None
    }

    /// Resolve enum integer value from item name across an `extends` chain.
    pub fn resolve_enum_value(&self, type_name: &str, item_name: &str) -> Option<i64> {
        let mut cur = Some(type_name);
        let mut depth = 0;
        while let Some(name) = cur {
            if depth >= 16 {
                break;
            }
            depth += 1;
            let dt = self.datatypes.get(name)?;
            match &dt.kind {
                DataTypeKind::Enum { extends, items, .. } => {
                    if let Some(&val) = items.get(item_name) {
                        return Some(val);
                    }
                    cur = extends.as_deref();
                }
                DataTypeKind::Typedef { data_ref, .. } => {
                    cur = Some(data_ref.as_str());
                }
                _ => return None,
            }
        }
        None
    }

    /// Collect all struct members in wire order (base `extends` members first, then derived).
    pub fn resolve_struct_members(
        &self,
        type_name: &str,
    ) -> Result<Vec<StructMemberDef>, SchemaError> {
        let mut chain = Vec::new();
        let mut cur = Some(type_name);
        while let Some(name) = cur {
            if chain.len() >= 32 {
                return Err(SchemaError::Parse(format!(
                    "struct inheritance cycle on {type_name}"
                )));
            }
            let dt = self.datatype(name)?;
            match &dt.kind {
                DataTypeKind::Struct { extends, members } => {
                    chain.push(members.clone());
                    cur = extends.as_deref();
                }
                _ => {
                    return Err(SchemaError::Parse(format!(
                        "expected struct while resolving extends chain for {type_name}, found {name}"
                    )))
                }
            }
        }
        chain.reverse();
        let mut flat = Vec::new();
        for group in chain {
            flat.extend(group);
        }
        Ok(flat)
    }
}

/// Complete manifest entry describing a Cluster+ SOME/IP interface and its required members.
pub struct ClusterInterfaceSpec {
    pub interface: &'static str,
    pub instance: &'static str,
    pub fields: &'static [&'static str],
    pub methods: &'static [&'static str],
    pub events: &'static [&'static str],
}

/// All 56 SOME/IP interfaces (120+ fields, plus methods & broadcasts) used by Cluster+
/// (all 54 from `app.json` + `Lifecycle` sleep guard + `NavigationStatus` ETA + v9 HUD signals).
pub const CLUSTER_PLUS_MANIFEST: &[ClusterInterfaceSpec] = &[
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.vehicle.CDS",
        instance: "1",
        fields: &[
            "statusEngineSpeed2",
            "statusEngineTemperature",
            "statusBattery2",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.vehicle.CDS2",
        instance: "1",
        fields: &[
            "statusLongitudinalAccelerationMassCenter",
            "statusLateralAccelerationMassCenter",
            "statusInjectionVolume",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.vehicle.Vehicle",
        instance: "1",
        fields: &[
            "statusNewCurrentUnitsStatusExt",
            "chargingStatus2",
            "displayChargingCurrentLimit2",
            "lastStateCallCharging",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.vehicle.Charging",
        instance: "1",
        fields: &[
            "statusChargingCable",
            "displayChargingStatus",
            "lastStateCallCharging",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.vehicle.Vehicle2",
        instance: "1",
        fields: &[
            "statusCarSpeed2",
            "highVoltageStorageInfoToExternal",
            "statusMaxCapacityHVBattery",
            "statusVehiclePartType",
            "statusVehicleMass",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.chassis.VehicleStabilizationManagement",
        instance: "1",
        fields: &["StabilizationManagement"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.powertrain.AcceleratorPedal",
        instance: "1",
        fields: &["AngleAcceleratorPedal"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.powertrain.Powertrain",
        instance: "1",
        fields: &["WheelMomentDrive4", "dataDisplayGearboxSecure"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.drivingexcitement.FES",
        instance: "1",
        fields: &[
            "statusFESVehicleDynamicSwitchHMI",
            "statusSwitchDriveDynamicSport2",
            "statusActualValueTorque2",
            "displaySportPowertrain",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.drivingexcitement.Efficiencytainment",
        instance: "1",
        fields: &[
            "statusReasonPowerUpCombustionEngine",
            "statusPowerTrainSailing",
            "statusPowerRelativRecuperation",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.drivingexcitement.Efficiencytainment2",
        instance: "1",
        fields: &[
            "statusBatteryTemperature",
            "statusPowerRelativHybrid",
            "statusChargeOfBatteryHybrid",
            "statusOperatingModeHybrid",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.lsc.LSCDataSink",
        instance: "1",
        fields: &["statusHighVoltageStorage"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infrastructure.VehicleCondition",
        instance: "1",
        fields: &["VehicleCondition", "vehicleConditionNoCrc"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.lifecycle.lifecycle.Lifecycle",
        instance: "Front",
        fields: &["powerStateDetailed"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.guiding.Guidance",
        instance: "Main_Instance",
        fields: &[
            "guidanceState",
            "guidingProvider",
            "conclusiveDart",
            "currentLaneGuiding",
            "nextIntersection",
            "currentTrafficSituation",
            "nextDestinationInfo",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.navigationstatus.NavigationStatus",
        instance: "1",
        fields: &["guidingState", "nextDestinationInfo"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.guiding.GuidanceEventList",
        instance: "Main_Instance",
        fields: &[],
        methods: &["queryContent"],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent",
        instance: "Main_Instance",
        fields: &["registeredViews"],
        methods: &["getViewConfig", "getViewContent"],
        events: &["viewContentChanged"],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding",
        instance: "Main_Instance",
        fields: &["currentLaneGuiding"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.a4a.carplay.CarPlayManager",
        instance: "CarPlayManagerInst1",
        fields: &["projectedGuidanceActive"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface:
            "de.bmw.infotainment.sdi.aap.androidautoprojectedmanager.AndroidAutoProjectedManager",
        instance: "AndroidAutoProjectedManagerInst1",
        fields: &["projectedGuidanceActive"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infrastructure.VehicleInformation",
        instance: "1",
        fields: &["statusGearboxDrive", "DataPowerTrain2", "VehicleType"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.misc.MDrive",
        instance: "1",
        fields: &["dataDisplayGearbox"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infrastructure.analytics.BasicDataSet",
        instance: "1",
        fields: &["basicDataSet"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infrastructure.EnvironmentalInformation",
        instance: "1",
        fields: &["ExteriorTemperature", "UnitBN2020"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.KombiIF",
        instance: "1",
        fields: &[
            "statusRangeTankStatus",
            "displayRangeElectricVehicle",
            "statusBordcomputerAverage",
            "statusBordcomputerTravelData",
            "statusBordcomputerElectricData",
            "statusConsumptionAverageElectricVehicle",
            "statusKombiSelection",
            "statusDisplayElectricalPowerDistribution",
            "statusShowTimeDate",
            "timeDateUTC",
            "statusActiveCCMessage",
            "configurationHUD",
            "configurationHUD2",
            "statusHUDSelection",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.resetlogic.ResetLogic3",
        instance: "1",
        fields: &["bcDataAll"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.resetlogic.ResetLogic",
        instance: "1",
        fields: &["bcDataAll", "averageConsumption"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.ConsumptionHistory3",
        instance: "1",
        fields: &["resetOption"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "com.harman.infotainment.systeminfrastructure.autotime.autotime.AutoTime",
        instance: "Inst1",
        fields: &["current"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.hmi.hmicontext.HMIContext",
        instance: "HMI_CID",
        fields: &["currentTimeZone", "currentDisplayLanguage"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.hmi.hmicontext2.HMIContext2",
        instance: "1",
        fields: &["currentDisplayLanguage"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.hmi.hmimediastate.HmiMediaState",
        instance: "HMI_CID",
        fields: &[
            "menu",
            "playerMetadata",
            "mainMenuMetadata",
            "trackProgress",
            "coverArt",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.entertainment.mediasource.MediaSource",
        instance: "1",
        fields: &["activeSourceId", "sources"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer",
        instance: "*",
        fields: &["currentItemMetadata", "currentItemTime", "playerState"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.tuner.fmamdab.tunerfmamdab.TunerFmAmDab",
        instance: "*",
        fields: &["currentStationFmDabAm", "currentStationFmDab"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.tuner.sdars.tunersdars.TunerSdars",
        instance: "*",
        fields: &["currentStationSdars"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.body.Light",
        instance: "1",
        fields: &[
            "IndicatorSteeringColumn",
            "IndicatorSteeringColumnComplete",
            "StatusFunctionsIndicators",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.vehicle.TPMS",
        instance: "1",
        fields: &[
            "statusTyreTemperature",
            "statusTyrePressure",
            "statusTargetTyrePressure",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.climate.Climate2",
        instance: "1",
        fields: &[
            "statusTemperatureInside",
            "statusACFront",
            "statusACFrontFunctions",
            "statusAirConditionDRStatus",
            "statusActualValuePowerACCompressor",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.climate.climatemaster.ClimateMaster",
        instance: "1",
        fields: &[
            "statusClimateSystemOn",
            "statusAirCondAC",
            "statusAirCondMaxAC",
            "statusTemperature",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.dass.GapVehicleAhead",
        instance: "1",
        fields: &[
            "GapVehicleDrivingAhead",
            "DataFrontVehicle",
            "DataFrontVehicleExtended",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.dass.DisplayForesight",
        instance: "1",
        fields: &["displayForesight"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl",
        instance: "1",
        fields: &["displayForesight", "displayDriverAssistanceLongitudinal"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface:
            "de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated",
        instance: "1",
        fields: &[
            "displaySteeringWheel",
            "displayLaneMarkings",
            "displayHooSymbol",
            "displayArrows",
        ],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.dass.driverassistanceapplications.StatusDisplayXADAndSpeed",
        instance: "1",
        fields: &["statusDisplayXAD"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.traffic2.TrafficInformation2",
        instance: "Main_Instance",
        fields: &[],
        methods: &[],
        events: &["warningPopup"],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.traffic.TrafficInformation",
        instance: "Main_Instance",
        fields: &[],
        methods: &[],
        events: &["tiDisplayPopup"],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.trafficits.ITSTraffic",
        instance: "Main_Instance",
        fields: &[],
        methods: &[],
        events: &["popupMessage"],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.trafficwidget.TrafficWidget",
        instance: "Main_Instance",
        fields: &["trafficLineForActiveGuidedRoute", "trafficWidgetPanel"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.foresight.connected.ConnectedForesight",
        instance: "1",
        fields: &[],
        methods: &[],
        events: &["backendDataRoadCondition"],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.displaydata.DisplayDataServer2",
        instance: "1",
        fields: &["functionalLibraryData"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.displaydataserver.DisplayDataServer",
        instance: "1",
        fields: &["functionalLibraryData"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator",
        instance: "1",
        fields: &["aggregatedCallState"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.personalization.SessionManager",
        instance: "*",
        fields: &["currentUserAccountReference"],
        methods: &[],
        events: &["currentUserOnChange"],
    },
    ClusterInterfaceSpec {
        interface: "com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu",
        instance: "SystemFunctionsInternalTasuInst1",
        fields: &[],
        methods: &["sendTasuRequest"],
        events: &["sendTasuResponse"],
    },
];

impl SomeipCatalog {
    /// Validate that every interface, instance, field, method, and event in
    /// `CLUSTER_PLUS_MANIFEST` resolves cleanly against this catalog.
    pub fn verify_cluster_plus_manifest(&self) -> Result<(usize, usize), Vec<String>> {
        let mut errors = Vec::new();
        let mut if_count = 0usize;
        let mut field_count = 0usize;

        for spec in CLUSTER_PLUS_MANIFEST {
            match self.interface(spec.interface) {
                Err(e) => {
                    errors.push(e.to_string());
                    continue;
                }
                Ok(_) => {
                    if_count += 1;
                }
            }
            if let Err(e) = self.instance_id(spec.interface, spec.instance) {
                errors.push(e.to_string());
            }
            for &fname in spec.fields {
                field_count += 1;
                if let Err(e) = self.field(spec.interface, fname) {
                    errors.push(e.to_string());
                }
            }
            for &mname in spec.methods {
                if let Err(e) = self.method(spec.interface, mname) {
                    errors.push(e.to_string());
                }
            }
            for &ename in spec.events {
                if let Err(e) = self.event(spec.interface, ename) {
                    errors.push(e.to_string());
                }
            }
        }
        if errors.is_empty() {
            Ok((if_count, field_count))
        } else {
            Err(errors)
        }
    }
}
