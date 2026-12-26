//! Runtime SOME/IP interface catalog loader for BMW MGU `/etc/oap/someip/someip-interfaces.json`
//! (and host fixtures such as `design/resources/g30-someip-interfaces.json`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};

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

// --- Streaming zero-DOM serde deserialization types ---

fn is_primitive_type(name: &str) -> bool {
    matches!(
        name,
        "Bool"
            | "Boolean"
            | "Int8"
            | "UInt8"
            | "Int16"
            | "UInt16"
            | "Int32"
            | "UInt32"
            | "Int64"
            | "UInt64"
            | "Float"
            | "Double"
            | "ByteBuffer"
            | "Utf8D"
            | "Utf8F"
            | "Utf16D"
            | "Utf16F"
            | "String"
    )
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn trim_allocator_heap() {
    extern "C" {
        fn malloc_trim(pad: libc::size_t) -> libc::c_int;
    }
    unsafe {
        malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn trim_allocator_heap() {}

struct LenientI64(Option<i64>);

impl<'de> Deserialize<'de> for LenientI64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientI64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("integer enum value")
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(LenientI64(Some(v)))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(LenientI64(Some(v as i64)))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientI64(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientI64(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct LenientU64(Option<u64>);

impl<'de> Deserialize<'de> for LenientU64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientU64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("unsigned integer")
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(LenientU64(Some(v)))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(LenientU64(u64::try_from(v).ok()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientU64(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientU64(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

fn opt_u8(v: Option<LenientU64>) -> Option<u8> {
    v.and_then(|x| x.0).and_then(|n| u8::try_from(n).ok())
}

fn opt_u16(v: Option<LenientU64>) -> Option<u16> {
    v.and_then(|x| x.0).and_then(|n| u16::try_from(n).ok())
}

fn opt_u32(v: Option<LenientU64>) -> Option<u32> {
    v.and_then(|x| x.0).and_then(|n| u32::try_from(n).ok())
}

#[derive(Deserialize)]
struct RawVersion {
    #[serde(default)]
    major: u8,
    #[serde(default)]
    minor: u32,
}

#[derive(Deserialize)]
struct RawEndpoint {
    #[serde(default)]
    id: Option<LenientU64>,
    #[serde(default)]
    reliable: Option<bool>,
}

impl RawEndpoint {
    fn into_def(self) -> Option<EndpointDef> {
        Some(EndpointDef {
            id: opt_u16(self.id)?,
            reliable: self.reliable,
        })
    }
}

#[derive(Deserialize)]
struct RawNotifier {
    #[serde(default)]
    id: Option<LenientU64>,
    #[serde(default)]
    reliable: Option<bool>,
    #[serde(default)]
    eventgroups: Vec<LenientU64>,
}

impl RawNotifier {
    fn into_def(self) -> Option<NotifierDef> {
        Some(NotifierDef {
            id: opt_u16(self.id)?,
            eventgroups: self
                .eventgroups
                .into_iter()
                .filter_map(|x| opt_u16(Some(x)))
                .collect(),
            reliable: self.reliable,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMember {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    data_ref: Option<String>,
    #[serde(default)]
    dimension: Option<LenientU64>,
    #[serde(default)]
    array_length_width: Option<LenientU64>,
    #[serde(default)]
    array_min_length: Option<LenientU64>,
    #[serde(default)]
    array_max_length: Option<LenientU64>,
    #[serde(default)]
    string_encoding: Option<String>,
    #[serde(default)]
    string_length: Option<LenientU64>,
    #[serde(default)]
    string_length_width: Option<LenientU64>,
    #[serde(default)]
    bit_width: Option<LenientU64>,
    #[serde(default)]
    alias: Option<String>,
}

impl RawMember {
    fn into_attrs(self) -> (Option<String>, Option<String>, WireAttrs) {
        let attrs = WireAttrs {
            dimension: opt_u8(self.dimension).unwrap_or(0),
            array_length_width: opt_u8(self.array_length_width),
            array_min_length: opt_u32(self.array_min_length),
            array_max_length: opt_u32(self.array_max_length),
            string_encoding: self.string_encoding,
            string_length: opt_u32(self.string_length),
            string_length_width: opt_u8(self.string_length_width),
            bit_width: opt_u8(self.bit_width),
            alias: self.alias,
        };
        (self.name, self.data_ref, attrs)
    }

    fn into_param(self) -> Option<ParamDef> {
        let (name, data_ref, attrs) = self.into_attrs();
        Some(ParamDef {
            name: name.unwrap_or_default(),
            data_ref: data_ref?,
            attrs,
        })
    }

    fn into_struct_member(self) -> Option<StructMemberDef> {
        let (name, data_ref, attrs) = self.into_attrs();
        Some(StructMemberDef {
            name: name?,
            data_ref: data_ref?,
            attrs,
        })
    }

    fn into_union_member(self) -> Option<UnionMemberDef> {
        let (name, data_ref, attrs) = self.into_attrs();
        Some(UnionMemberDef {
            name: name?,
            data_ref: data_ref?,
            attrs,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawField {
    #[serde(default)]
    data_ref: Option<String>,
    #[serde(default)]
    getter: Option<RawEndpoint>,
    #[serde(default)]
    setter: Option<RawEndpoint>,
    #[serde(default)]
    notifier: Option<RawNotifier>,
    #[serde(default)]
    dimension: Option<LenientU64>,
    #[serde(default)]
    array_length_width: Option<LenientU64>,
    #[serde(default)]
    array_min_length: Option<LenientU64>,
    #[serde(default)]
    array_max_length: Option<LenientU64>,
    #[serde(default)]
    string_encoding: Option<String>,
    #[serde(default)]
    string_length: Option<LenientU64>,
    #[serde(default)]
    string_length_width: Option<LenientU64>,
    #[serde(default)]
    bit_width: Option<LenientU64>,
    #[serde(default)]
    alias: Option<String>,
}

impl RawField {
    fn into_def(self, fname: String) -> Option<FieldDef> {
        let data_ref = self.data_ref?;
        let attrs = WireAttrs {
            dimension: opt_u8(self.dimension).unwrap_or(0),
            array_length_width: opt_u8(self.array_length_width),
            array_min_length: opt_u32(self.array_min_length),
            array_max_length: opt_u32(self.array_max_length),
            string_encoding: self.string_encoding,
            string_length: opt_u32(self.string_length),
            string_length_width: opt_u8(self.string_length_width),
            bit_width: opt_u8(self.bit_width),
            alias: self.alias,
        };
        Some(FieldDef {
            name: fname,
            data_ref,
            attrs,
            getter: self.getter.and_then(RawEndpoint::into_def),
            setter: self.setter.and_then(RawEndpoint::into_def),
            notifier: self.notifier.and_then(RawNotifier::into_def),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMethod {
    #[serde(default)]
    method_id: Option<LenientU64>,
    #[serde(default)]
    fire_and_forget: bool,
    #[serde(default)]
    reliable: Option<bool>,
    #[serde(default)]
    inputs: Vec<RawMember>,
    #[serde(default)]
    outputs: Vec<RawMember>,
}

impl RawMethod {
    fn into_def(self, mname: String) -> Option<MethodDef> {
        Some(MethodDef {
            name: mname,
            method_id: opt_u16(self.method_id)?,
            fire_and_forget: self.fire_and_forget,
            reliable: self.reliable,
            inputs: self
                .inputs
                .into_iter()
                .filter_map(RawMember::into_param)
                .collect(),
            outputs: self
                .outputs
                .into_iter()
                .filter_map(RawMember::into_param)
                .collect(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawEvent {
    #[serde(default)]
    event_id: Option<LenientU64>,
    #[serde(default)]
    eventgroups: Vec<LenientU64>,
    #[serde(default)]
    selective: bool,
    #[serde(default)]
    reliable: Option<bool>,
    #[serde(default)]
    outputs: Vec<RawMember>,
}

impl RawEvent {
    fn into_def(self, ename: String) -> Option<EventDef> {
        Some(EventDef {
            name: ename,
            event_id: opt_u16(self.event_id)?,
            eventgroups: self
                .eventgroups
                .into_iter()
                .filter_map(|x| opt_u16(Some(x)))
                .collect(),
            selective: self.selective,
            reliable: self.reliable,
            outputs: self
                .outputs
                .into_iter()
                .filter_map(RawMember::into_param)
                .collect(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDataType {
    #[serde(rename = "type", default)]
    ty: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    extends: Option<String>,
    #[serde(default)]
    members: Vec<RawMember>,
    #[serde(default)]
    enum_width: Option<LenientU64>,
    #[serde(default)]
    bit_width: Option<LenientU64>,
    #[serde(default)]
    items: BTreeMap<String, LenientI64>,
    #[serde(default)]
    data_ref: Option<String>,
    #[serde(default)]
    key_data_ref: Option<String>,
    #[serde(default)]
    value_data_ref: Option<String>,
    #[serde(default)]
    union_length_width: Option<LenientU64>,
    #[serde(default)]
    union_type_width: Option<LenientU64>,
    #[serde(default)]
    dimension: Option<LenientU64>,
    #[serde(default)]
    array_length_width: Option<LenientU64>,
    #[serde(default)]
    array_min_length: Option<LenientU64>,
    #[serde(default)]
    array_max_length: Option<LenientU64>,
    #[serde(default)]
    string_encoding: Option<String>,
    #[serde(default)]
    string_length: Option<LenientU64>,
    #[serde(default)]
    string_length_width: Option<LenientU64>,
    #[serde(default)]
    alias: Option<String>,
}

impl RawDataType {
    fn into_def(self, full_name: &str) -> Option<DataTypeDef> {
        let ty = self.ty?;
        let name = self
            .name
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| full_name.to_string());
        let attrs = WireAttrs {
            dimension: opt_u8(self.dimension).unwrap_or(0),
            array_length_width: opt_u8(self.array_length_width),
            array_min_length: opt_u32(self.array_min_length),
            array_max_length: opt_u32(self.array_max_length),
            string_encoding: self.string_encoding,
            string_length: opt_u32(self.string_length),
            string_length_width: opt_u8(self.string_length_width),
            bit_width: opt_u8(self.bit_width),
            alias: self.alias,
        };
        let kind = match ty.as_str() {
            "struct" => DataTypeKind::Struct {
                extends: self.extends,
                members: self
                    .members
                    .into_iter()
                    .filter_map(RawMember::into_struct_member)
                    .collect(),
            },
            "enum" => {
                let mut items = BTreeMap::new();
                let mut by_value = HashMap::with_capacity(self.items.len());
                for (k, v) in self.items {
                    if let Some(num) = v.0 {
                        by_value.entry(num).or_insert_with(|| k.clone());
                        items.insert(k, num);
                    }
                }
                DataTypeKind::Enum {
                    extends: self.extends,
                    enum_width: opt_u8(self.enum_width),
                    bit_width: attrs.bit_width,
                    items,
                    by_value,
                }
            }
            "typedef" => DataTypeKind::Typedef {
                data_ref: self.data_ref?,
                attrs,
            },
            "array" => {
                let mut arr_attrs = attrs;
                if arr_attrs.dimension == 0 {
                    arr_attrs.dimension = 1;
                }
                DataTypeKind::Array {
                    data_ref: self.data_ref?,
                    attrs: arr_attrs,
                }
            }
            "union" => DataTypeKind::Union {
                members: self
                    .members
                    .into_iter()
                    .filter_map(RawMember::into_union_member)
                    .collect(),
                union_length_width: opt_u8(self.union_length_width),
                union_type_width: opt_u8(self.union_type_width),
            },
            "map" => DataTypeKind::Map {
                key_data_ref: self.key_data_ref?,
                value_data_ref: self.value_data_ref?,
            },
            _ => return None,
        };
        Some(DataTypeDef { name, kind })
    }
}

/// Optional interface & member filter applied during streaming catalog load.
struct MemberFilter<'a> {
    fields: HashSet<&'a str>,
    methods: HashSet<&'a str>,
    events: HashSet<&'a str>,
}

enum StreamFilter<'a> {
    /// Keep all members of the listed interfaces.
    Interfaces(&'a HashSet<&'a str>),
    /// Keep only interfaces and specific fields/methods/events listed in the map.
    Manifest(HashMap<&'a str, MemberFilter<'a>>),
}

impl<'a> StreamFilter<'a> {
    fn from_manifest(specs: &'a [ClusterInterfaceSpec]) -> Self {
        let mut map: HashMap<&'a str, MemberFilter<'a>> = HashMap::with_capacity(specs.len());
        for spec in specs {
            let entry = map
                .entry(spec.interface)
                .or_insert_with(|| MemberFilter {
                    fields: HashSet::new(),
                    methods: HashSet::new(),
                    events: HashSet::new(),
                });
            entry.fields.extend(spec.fields.iter().copied());
            entry.methods.extend(spec.methods.iter().copied());
            entry.events.extend(spec.events.iter().copied());
        }
        StreamFilter::Manifest(map)
    }

    fn accepts_interface(&self, iface: &str) -> bool {
        match self {
            StreamFilter::Interfaces(set) => set.contains(iface),
            StreamFilter::Manifest(map) => map.contains_key(iface),
        }
    }

    fn member_filter(&self, iface: &str) -> Option<&MemberFilter<'a>> {
        match self {
            StreamFilter::Interfaces(_) => None,
            StreamFilter::Manifest(map) => map.get(iface),
        }
    }
}

// --- Streaming DeserializeSeed helpers ---

struct InstanceIdsSeed<'a> {
    filter: Option<&'a StreamFilter<'a>>,
}

impl<'de, 'a> DeserializeSeed<'de> for InstanceIdsSeed<'a> {
    type Value = HashMap<String, HashMap<String, u16>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            filter: Option<&'a StreamFilter<'a>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, HashMap<String, u16>>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("instanceIDs map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(iface) = map.next_key::<String>()? {
                    let keep = self
                        .filter
                        .map(|f| f.accepts_interface(&iface))
                        .unwrap_or(true);
                    if keep {
                        let insts = map.next_value::<HashMap<String, u16>>()?;
                        out.insert(iface, insts);
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(V {
            filter: self.filter,
        })
    }
}

struct FieldsMapSeed<'a> {
    members: Option<&'a MemberFilter<'a>>,
}

impl<'de, 'a> DeserializeSeed<'de> for FieldsMapSeed<'a> {
    type Value = HashMap<String, FieldDef>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            members: Option<&'a MemberFilter<'a>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, FieldDef>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("interface fields map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(fname) = map.next_key::<String>()? {
                    let keep = self
                        .members
                        .map(|m| m.fields.contains(fname.as_str()))
                        .unwrap_or(true);
                    if keep {
                        if let Some(raw) = map.next_value::<Option<RawField>>()? {
                            if let Some(def) = raw.into_def(fname.clone()) {
                                out.insert(fname, def);
                            }
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(V {
            members: self.members,
        })
    }
}

struct MethodsMapSeed<'a> {
    members: Option<&'a MemberFilter<'a>>,
}

impl<'de, 'a> DeserializeSeed<'de> for MethodsMapSeed<'a> {
    type Value = HashMap<String, MethodDef>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            members: Option<&'a MemberFilter<'a>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, MethodDef>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("interface methods map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(mname) = map.next_key::<String>()? {
                    let keep = self
                        .members
                        .map(|m| m.methods.contains(mname.as_str()))
                        .unwrap_or(true);
                    if keep {
                        if let Some(raw) = map.next_value::<Option<RawMethod>>()? {
                            if let Some(def) = raw.into_def(mname.clone()) {
                                out.insert(mname, def);
                            }
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(V {
            members: self.members,
        })
    }
}

struct EventsMapSeed<'a> {
    members: Option<&'a MemberFilter<'a>>,
}

impl<'de, 'a> DeserializeSeed<'de> for EventsMapSeed<'a> {
    type Value = HashMap<String, EventDef>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            members: Option<&'a MemberFilter<'a>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, EventDef>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("interface events map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(ename) = map.next_key::<String>()? {
                    let keep = self
                        .members
                        .map(|m| m.events.contains(ename.as_str()))
                        .unwrap_or(true);
                    if keep {
                        if let Some(raw) = map.next_value::<Option<RawEvent>>()? {
                            if let Some(def) = raw.into_def(ename.clone()) {
                                out.insert(ename, def);
                            }
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(V {
            members: self.members,
        })
    }
}

struct SingleInterfaceSeed<'a> {
    if_name: String,
    members: Option<&'a MemberFilter<'a>>,
}

impl<'de, 'a> DeserializeSeed<'de> for SingleInterfaceSeed<'a> {
    type Value = InterfaceDef;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            if_name: String,
            members: Option<&'a MemberFilter<'a>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = InterfaceDef;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("interface object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut name = String::new();
                let mut service_id: Option<u16> = None;
                let mut version: Option<RawVersion> = None;
                let mut fields = HashMap::new();
                let mut methods = HashMap::new();
                let mut events = HashMap::new();

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "name" => name = map.next_value::<String>()?,
                        "serviceId" => service_id = Some(map.next_value::<u16>()?),
                        "version" => version = map.next_value::<Option<RawVersion>>()?,
                        "fields" => {
                            fields = map.next_value_seed(FieldsMapSeed {
                                members: self.members,
                            })?;
                        }
                        "methods" => {
                            methods = map.next_value_seed(MethodsMapSeed {
                                members: self.members,
                            })?;
                        }
                        "events" => {
                            events = map.next_value_seed(EventsMapSeed {
                                members: self.members,
                            })?;
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }

                let service_id =
                    service_id.ok_or_else(|| de::Error::missing_field("serviceId"))?;
                let (major_version, minor_version) = match version {
                    Some(v) => (v.major, v.minor),
                    None => (1, 0),
                };
                let iface_name = if name.is_empty() { self.if_name } else { name };
                Ok(InterfaceDef {
                    name: iface_name,
                    service_id,
                    major_version,
                    minor_version,
                    fields,
                    methods,
                    events,
                })
            }
        }
        deserializer.deserialize_map(V {
            if_name: self.if_name,
            members: self.members,
        })
    }
}

struct InterfacesMapSeed<'a> {
    filter: Option<&'a StreamFilter<'a>>,
}

impl<'de, 'a> DeserializeSeed<'de> for InterfacesMapSeed<'a> {
    type Value = HashMap<String, InterfaceDef>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            filter: Option<&'a StreamFilter<'a>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, InterfaceDef>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("interfaces map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(if_name) = map.next_key::<String>()? {
                    let keep = self
                        .filter
                        .map(|f| f.accepts_interface(&if_name))
                        .unwrap_or(true);
                    if keep {
                        let members = self.filter.and_then(|f| f.member_filter(&if_name));
                        let def = map.next_value_seed(SingleInterfaceSeed {
                            if_name: if_name.clone(),
                            members,
                        })?;
                        out.insert(if_name, def);
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(V {
            filter: self.filter,
        })
    }
}

struct DatatypesMapSeed<'a> {
    needed: Option<&'a HashSet<String>>,
}

impl<'de, 'a> DeserializeSeed<'de> for DatatypesMapSeed<'a> {
    type Value = HashMap<String, DataTypeDef>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            needed: Option<&'a HashSet<String>>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, DataTypeDef>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("datatypes map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let cap = self.needed.map(HashSet::len).unwrap_or(0);
                let mut out = HashMap::with_capacity(cap);
                while let Some(dt_name) = map.next_key::<String>()? {
                    let keep = self
                        .needed
                        .map(|set| set.contains(&dt_name))
                        .unwrap_or(true);
                    if keep {
                        if let Some(raw) = map.next_value::<Option<RawDataType>>()? {
                            if let Some(def) = raw.into_def(&dt_name) {
                                out.insert(dt_name, def);
                            }
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(V {
            needed: self.needed,
        })
    }
}

/// Lightweight datatype reference extractor used in Pass 2a (skips `items`, `defaultValue`, etc.).
struct RefOnlyMember(Option<String>);

impl<'de> Deserialize<'de> for RefOnlyMember {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RefOnlyMember;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("member with dataRef")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut data_ref = None;
                while let Some(k) = map.next_key::<String>()? {
                    if k == "dataRef" {
                        data_ref = map.next_value::<Option<String>>()?;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(RefOnlyMember(data_ref))
            }
        }
        deserializer.deserialize_map(V)
    }
}

struct DatatypeOutgoingRefs(Vec<String>);

impl<'de> Deserialize<'de> for DatatypeOutgoingRefs {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = DatatypeOutgoingRefs;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("datatype object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut refs = Vec::new();
                while let Some(k) = map.next_key::<String>()? {
                    match k.as_str() {
                        "extends" | "dataRef" | "keyDataRef" | "valueDataRef" => {
                            if let Some(r) = map.next_value::<Option<String>>()? {
                                if !is_primitive_type(&r) {
                                    refs.push(r);
                                }
                            }
                        }
                        "members" => {
                            let ms = map.next_value::<Vec<RefOnlyMember>>()?;
                            for m in ms {
                                if let Some(r) = m.0 {
                                    if !is_primitive_type(&r) {
                                        refs.push(r);
                                    }
                                }
                            }
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(DatatypeOutgoingRefs(refs))
            }
        }
        deserializer.deserialize_map(V)
    }
}

struct DatatypeEdgesMapSeed;

impl<'de> DeserializeSeed<'de> for DatatypeEdgesMapSeed {
    type Value = HashMap<String, Vec<String>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = HashMap<String, Vec<String>>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("datatypes edge map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut edges = HashMap::new();
                while let Some(dt_name) = map.next_key::<String>()? {
                    let outgoing = map.next_value::<DatatypeOutgoingRefs>()?.0;
                    if !outgoing.is_empty() {
                        edges.insert(dt_name, outgoing);
                    }
                }
                Ok(edges)
            }
        }
        deserializer.deserialize_map(V)
    }
}

/// Top-level single-pass streaming seed for unfiltered loads (zero `serde_json::Value` DOM).
struct UnfilteredRootSeed;

impl<'de> DeserializeSeed<'de> for UnfilteredRootSeed {
    type Value = (
        HashMap<String, DataTypeDef>,
        HashMap<String, InterfaceDef>,
        HashMap<String, HashMap<String, u16>>,
    );

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = (
                HashMap<String, DataTypeDef>,
                HashMap<String, InterfaceDef>,
                HashMap<String, HashMap<String, u16>>,
            );
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("SOME/IP catalog root object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut datatypes = HashMap::new();
                let mut interfaces = HashMap::new();
                let mut instance_ids = HashMap::new();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "datatypes" => {
                            datatypes = map.next_value_seed(DatatypesMapSeed { needed: None })?;
                        }
                        "interfaces" => {
                            interfaces = map.next_value_seed(InterfacesMapSeed { filter: None })?;
                        }
                        "instanceIDs" => {
                            instance_ids = map.next_value_seed(InstanceIdsSeed { filter: None })?;
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok((datatypes, interfaces, instance_ids))
            }
        }
        deserializer.deserialize_map(V)
    }
}

/// Pass 1 of filtered streaming load: skips `"datatypes"` completely (`IgnoredAny`),
/// retaining only filtered `"interfaces"` and `"instanceIDs"`.
struct FilteredPass1Seed<'a> {
    filter: &'a StreamFilter<'a>,
}

impl<'de, 'a> DeserializeSeed<'de> for FilteredPass1Seed<'a> {
    type Value = (
        HashMap<String, InterfaceDef>,
        HashMap<String, HashMap<String, u16>>,
    );

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            filter: &'a StreamFilter<'a>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = (
                HashMap<String, InterfaceDef>,
                HashMap<String, HashMap<String, u16>>,
            );
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("SOME/IP catalog root object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut interfaces = HashMap::new();
                let mut instance_ids = HashMap::new();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "interfaces" => {
                            interfaces = map.next_value_seed(InterfacesMapSeed {
                                filter: Some(self.filter),
                            })?;
                        }
                        "instanceIDs" => {
                            instance_ids = map.next_value_seed(InstanceIdsSeed {
                                filter: Some(self.filter),
                            })?;
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok((interfaces, instance_ids))
            }
        }
        deserializer.deserialize_map(V {
            filter: self.filter,
        })
    }
}

/// Pass 2a of filtered streaming load: scans `"datatypes"` for dependency edges only.
struct FilteredPass2EdgesSeed;

impl<'de> DeserializeSeed<'de> for FilteredPass2EdgesSeed {
    type Value = HashMap<String, Vec<String>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = HashMap<String, Vec<String>>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("SOME/IP catalog root object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut edges = HashMap::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "datatypes" {
                        edges = map.next_value_seed(DatatypeEdgesMapSeed)?;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(edges)
            }
        }
        deserializer.deserialize_map(V)
    }
}

/// Pass 2b of filtered streaming load: materializes ONLY datatypes in `needed`.
struct FilteredPass2DatatypesSeed<'a> {
    needed: &'a HashSet<String>,
}

impl<'de, 'a> DeserializeSeed<'de> for FilteredPass2DatatypesSeed<'a> {
    type Value = HashMap<String, DataTypeDef>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            needed: &'a HashSet<String>,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = HashMap<String, DataTypeDef>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("SOME/IP catalog root object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut datatypes = HashMap::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "datatypes" {
                        datatypes = map.next_value_seed(DatatypesMapSeed {
                            needed: Some(self.needed),
                        })?;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(datatypes)
            }
        }
        deserializer.deserialize_map(V {
            needed: self.needed,
        })
    }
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

/// Locate the byte offset of the root `{` in a catalog file without reading the whole file into RAM.
fn locate_json_start(file: &mut File) -> Result<u64, SchemaError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|e| SchemaError::Io(e.to_string()))?;
    let mut probe = [0u8; 4096];
    let n = file
        .read(&mut probe)
        .map_err(|e| SchemaError::Io(e.to_string()))?;
    let buf = &probe[..n];
    let mut start = if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
        3
    } else {
        0
    };
    while start < buf.len() && buf[start].is_ascii_whitespace() {
        start += 1;
    }
    if start < buf.len() && buf[start] == b'{' {
        return Ok(start as u64);
    }
    if let Some(pos) = buf.windows(2).position(|w| w == b"\n{") {
        return Ok((pos + 1) as u64);
    }
    if let Some(pos) = buf.iter().position(|&b| b == b'{') {
        return Ok(pos as u64);
    }
    Err(SchemaError::Parse(
        "no JSON object root '{' found in SOME/IP catalog".to_string(),
    ))
}

fn run_file_pass<T, S>(
    reader: &mut BufReader<File>,
    json_start: u64,
    seed: S,
) -> Result<T, SchemaError>
where
    S: for<'de> DeserializeSeed<'de, Value = T>,
{
    reader
        .seek(SeekFrom::Start(json_start))
        .map_err(|e| SchemaError::Io(e.to_string()))?;
    let mut de = serde_json::Deserializer::from_reader(reader);
    let val = seed
        .deserialize(&mut de)
        .map_err(|e| SchemaError::Parse(e.to_string()))?;
    de.end().map_err(|e| SchemaError::Parse(e.to_string()))?;
    Ok(val)
}

fn run_str_pass<T, S>(json_slice: &str, seed: S) -> Result<T, SchemaError>
where
    S: for<'de> DeserializeSeed<'de, Value = T>,
{
    let mut de = serde_json::Deserializer::from_str(json_slice);
    let val = seed
        .deserialize(&mut de)
        .map_err(|e| SchemaError::Parse(e.to_string()))?;
    de.end().map_err(|e| SchemaError::Parse(e.to_string()))?;
    Ok(val)
}

fn collect_root_datatypes(interfaces: &HashMap<String, InterfaceDef>) -> HashSet<String> {
    let mut roots = HashSet::new();
    for iface in interfaces.values() {
        for f in iface.fields.values() {
            if !is_primitive_type(&f.data_ref) {
                roots.insert(f.data_ref.clone());
            }
        }
        for m in iface.methods.values() {
            for p in m.inputs.iter().chain(m.outputs.iter()) {
                if !is_primitive_type(&p.data_ref) {
                    roots.insert(p.data_ref.clone());
                }
            }
        }
        for e in iface.events.values() {
            for p in &e.outputs {
                if !is_primitive_type(&p.data_ref) {
                    roots.insert(p.data_ref.clone());
                }
            }
        }
    }
    roots
}

fn compute_reachable_datatypes(
    roots: HashSet<String>,
    edges: &HashMap<String, Vec<String>>,
) -> HashSet<String> {
    let mut needed = HashSet::with_capacity(roots.len() * 4);
    let mut queue = VecDeque::with_capacity(roots.len());
    for r in roots {
        if needed.insert(r.clone()) {
            queue.push_back(r);
        }
    }
    while let Some(cur) = queue.pop_front() {
        if let Some(neighbors) = edges.get(&cur) {
            for nxt in neighbors {
                if needed.insert(nxt.clone()) {
                    queue.push_back(nxt.clone());
                }
            }
        }
    }
    needed
}

fn finalize_catalog(
    mut datatypes: HashMap<String, DataTypeDef>,
    mut interfaces: HashMap<String, InterfaceDef>,
    mut instance_ids: HashMap<String, HashMap<String, u16>>,
) -> SomeipCatalog {
    let mut by_service_id: HashMap<u16, Vec<String>> = HashMap::with_capacity(interfaces.len());
    let mut dispatch: HashMap<(u16, u16), DispatchTarget> = HashMap::new();

    for (if_name, iface) in &interfaces {
        let service_id = iface.service_id;
        by_service_id
            .entry(service_id)
            .or_default()
            .push(if_name.clone());
        for (fname, fdef) in &iface.fields {
            if let Some(ref n) = fdef.notifier {
                dispatch.insert(
                    (service_id, n.id),
                    DispatchTarget::FieldNotifier {
                        iface: if_name.clone(),
                        field: fname.clone(),
                    },
                );
            }
            if let Some(ref g) = fdef.getter {
                dispatch.insert(
                    (service_id, g.id),
                    DispatchTarget::FieldGetterReply {
                        iface: if_name.clone(),
                        field: fname.clone(),
                    },
                );
            }
        }
        for (mname, mdef) in &iface.methods {
            dispatch.insert(
                (service_id, mdef.method_id),
                DispatchTarget::MethodReply {
                    iface: if_name.clone(),
                    method: mname.clone(),
                },
            );
        }
        for (ename, edef) in &iface.events {
            dispatch.insert(
                (service_id, edef.event_id),
                DispatchTarget::Event {
                    iface: if_name.clone(),
                    event: ename.clone(),
                },
            );
        }
    }

    datatypes.shrink_to_fit();
    interfaces.shrink_to_fit();
    instance_ids.shrink_to_fit();
    by_service_id.shrink_to_fit();
    dispatch.shrink_to_fit();

    trim_allocator_heap();

    SomeipCatalog {
        datatypes,
        interfaces,
        instance_ids,
        by_service_id,
        dispatch,
    }
}

impl SomeipCatalog {
    /// Load and index the full BMW MGU `someip-interfaces.json` catalog via streaming parse.
    pub fn from_file(path: &Path) -> Result<Self, SchemaError> {
        Self::from_file_with_stream_filter(path, None)
    }

    /// Stream-load a catalog retaining only interfaces in `filter` (and their transitive datatypes),
    /// or the full catalog when `filter` is `None`.
    pub fn from_file_filtered(
        path: &Path,
        filter: Option<&HashSet<&str>>,
    ) -> Result<Self, SchemaError> {
        let sf = filter.map(StreamFilter::Interfaces);
        Self::from_file_with_stream_filter(path, sf.as_ref())
    }

    /// Production low-RAM loader: streams the catalog retaining ONLY the 59 interfaces,
    /// manifest fields/methods/events, and transitive datatypes required by `CLUSTER_PLUS_MANIFEST`.
    pub fn from_file_for_manifest(path: &Path) -> Result<Self, SchemaError> {
        let sf = StreamFilter::from_manifest(CLUSTER_PLUS_MANIFEST);
        Self::from_file_with_stream_filter(path, Some(&sf))
    }

    fn from_file_with_stream_filter(
        path: &Path,
        filter: Option<&StreamFilter<'_>>,
    ) -> Result<Self, SchemaError> {
        let mut file = File::open(path)
            .map_err(|e| SchemaError::Io(format!("{}: {e}", path.display())))?;
        let json_start = locate_json_start(&mut file)?;
        let mut reader = BufReader::with_capacity(64 * 1024, file);

        match filter {
            None => {
                let (datatypes, interfaces, instance_ids) =
                    run_file_pass(&mut reader, json_start, UnfilteredRootSeed)?;
                drop(reader);
                Ok(finalize_catalog(datatypes, interfaces, instance_ids))
            }
            Some(sf) => {
                let (interfaces, instance_ids) =
                    run_file_pass(&mut reader, json_start, FilteredPass1Seed { filter: sf })?;
                let roots = collect_root_datatypes(&interfaces);
                let datatypes = if roots.is_empty() {
                    HashMap::new()
                } else {
                    let edges =
                        run_file_pass(&mut reader, json_start, FilteredPass2EdgesSeed)?;
                    let needed = compute_reachable_datatypes(roots, &edges);
                    drop(edges);
                    run_file_pass(
                        &mut reader,
                        json_start,
                        FilteredPass2DatatypesSeed { needed: &needed },
                    )?
                };
                drop(reader);
                Ok(finalize_catalog(datatypes, interfaces, instance_ids))
            }
        }
    }

    /// Parse and index a full SOME/IP catalog from raw text (tolerating leading preamble lines).
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(raw: &str) -> Result<Self, SchemaError> {
        Self::from_str_with_stream_filter(raw, None)
    }

    /// Stream-parse a SOME/IP catalog from raw text retaining only interfaces in `filter`
    /// (and their transitive datatypes), or the full catalog when `filter` is `None`.
    pub fn from_str_filtered(
        raw: &str,
        filter: Option<&HashSet<&str>>,
    ) -> Result<Self, SchemaError> {
        let sf = filter.map(StreamFilter::Interfaces);
        Self::from_str_with_stream_filter(raw, sf.as_ref())
    }

    /// Production low-RAM parser for raw text retaining ONLY `CLUSTER_PLUS_MANIFEST` interfaces,
    /// members, and transitive datatypes.
    pub fn from_str_for_manifest(raw: &str) -> Result<Self, SchemaError> {
        let sf = StreamFilter::from_manifest(CLUSTER_PLUS_MANIFEST);
        Self::from_str_with_stream_filter(raw, Some(&sf))
    }

    fn from_str_with_stream_filter(
        raw: &str,
        filter: Option<&StreamFilter<'_>>,
    ) -> Result<Self, SchemaError> {
        let json_slice = strip_json_preamble(raw)?;
        match filter {
            None => {
                let (datatypes, interfaces, instance_ids) =
                    run_str_pass(json_slice, UnfilteredRootSeed)?;
                Ok(finalize_catalog(datatypes, interfaces, instance_ids))
            }
            Some(sf) => {
                let (interfaces, instance_ids) =
                    run_str_pass(json_slice, FilteredPass1Seed { filter: sf })?;
                let roots = collect_root_datatypes(&interfaces);
                let datatypes = if roots.is_empty() {
                    HashMap::new()
                } else {
                    let edges = run_str_pass(json_slice, FilteredPass2EdgesSeed)?;
                    let needed = compute_reachable_datatypes(roots, &edges);
                    drop(edges);
                    run_str_pass(
                        json_slice,
                        FilteredPass2DatatypesSeed { needed: &needed },
                    )?
                };
                Ok(finalize_catalog(datatypes, interfaces, instance_ids))
            }
        }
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

/// All 59 SOME/IP interfaces (123+ fields, plus methods & broadcasts) used by Cluster+
/// (all 54 from `app.json` + `Lifecycle` sleep guard + `NavigationStatus` ETA + v9 HUD signals
/// + Section 5 car-return probe-only Positioning/LaneSlope interfaces).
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
        interface: "de.bmw.infotainment.navigation.PositioningCAN",
        instance: "1",
        fields: &["statusGpsPositionExtension"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.infotainment.navigation.positioning.Positioning",
        instance: "Main_Instance",
        fields: &["rawPositionData"],
        methods: &[],
        events: &[],
    },
    ClusterInterfaceSpec {
        interface: "de.bmw.chassis.VehicleModel",
        instance: "1",
        fields: &["LaneSlope"],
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
