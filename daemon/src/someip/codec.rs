//! Schema-driven CommonAPI SOME/IP 3.1.12 big-endian wire serializer & deserializer.
//!
//! Verified wire rules (`DCSM.md`, `route_box.cpp`, `arrival.h`, `cluster_nav_view.h`):
//! - Big-endian, zero alignment padding.
//! - Structs: bare concatenation of members in order (recursive `extends` base first), no length field.
//! - Enums: big-endian integer of `enumWidth` bytes (1, 2, or 4; default 4).
//! - Dynamic arrays (`dimension >= 1` or `type == "array"`): `u32` (or `arrayLengthWidth`) **byte** length,
//!   followed by elements consuming exactly that byte span. Fixed arrays (`arrayLengthWidth == 0`) omit length.
//! - Unions: length field (`unionLengthWidth`, default 4) = variant body byte length, then 1-based type tag
//!   (`unionTypeWidth`, default 4; `0` = empty), then variant payload bounded to length bytes.
//! - Strings (`Utf8D`): `u32` byte length over `[0xEF, 0xBB, 0xBF]` BOM + UTF-8 bytes + `0x00` NUL.
//! - Strings (`Utf16D`): `u32` byte length over `[0xFE, 0xFF]` (BE) or `[0xFF, 0xFE]` (LE) BOM + UTF-16 units + `0x0000` NUL.
//! - `ByteBuffer`: `u32` byte length + raw bytes.
//! - `Map`: `u32` byte length + repeated `(key, value)` pairs.

use std::collections::BTreeMap;
use std::fmt;

use crate::someip::schema::{
    DataTypeKind, EventDef, FieldDef, MethodDef, ParamDef, SchemaError, SomeipCatalog, WireAttrs,
};

const MAX_RECURSION_DEPTH: usize = 32;
const MAX_ARRAY_BYTES: usize = 16 * 1024 * 1024;
const UTF8_BOM: &[u8; 3] = &[0xEF, 0xBB, 0xBF];
const UTF16_BE_BOM: &[u8; 2] = &[0xFE, 0xFF];
const UTF16_LE_BOM: &[u8; 2] = &[0xFF, 0xFE];

#[derive(Debug, Clone, PartialEq)]
pub enum SomeipValue {
    Bool(bool),
    I8(i8),
    U8(u8),
    I16(i16),
    U16(u16),
    I32(i32),
    U32(u32),
    I64(i64),
    U64(u64),
    F32(f32),
    F64(f64),
    String(String),
    Bytes(Vec<u8>),
    Enum {
        value: i64,
        name: Option<String>,
    },
    Struct(BTreeMap<String, SomeipValue>),
    Array(Vec<SomeipValue>),
    Map(Vec<(SomeipValue, SomeipValue)>),
    Union {
        tag: u32,
        member: Option<String>,
        value: Box<SomeipValue>,
    },
    EmptyUnion,
}

impl SomeipValue {
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            SomeipValue::Bool(b) => Some(*b),
            SomeipValue::U8(v) => Some(*v != 0),
            SomeipValue::U32(v) => Some(*v != 0),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            SomeipValue::U8(v) => Some(u64::from(*v)),
            SomeipValue::U16(v) => Some(u64::from(*v)),
            SomeipValue::U32(v) => Some(u64::from(*v)),
            SomeipValue::U64(v) => Some(*v),
            SomeipValue::I8(v) if *v >= 0 => Some(*v as u64),
            SomeipValue::I16(v) if *v >= 0 => Some(*v as u64),
            SomeipValue::I32(v) if *v >= 0 => Some(*v as u64),
            SomeipValue::I64(v) if *v >= 0 => Some(*v as u64),
            SomeipValue::Enum { value, .. } if *value >= 0 => Some(*value as u64),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            SomeipValue::I8(v) => Some(i64::from(*v)),
            SomeipValue::I16(v) => Some(i64::from(*v)),
            SomeipValue::I32(v) => Some(i64::from(*v)),
            SomeipValue::I64(v) => Some(*v),
            SomeipValue::U8(v) => Some(i64::from(*v)),
            SomeipValue::U16(v) => Some(i64::from(*v)),
            SomeipValue::U32(v) => Some(i64::from(*v)),
            SomeipValue::U64(v) => i64::try_from(*v).ok(),
            SomeipValue::Enum { value, .. } => Some(*value),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            SomeipValue::F32(v) => Some(f64::from(*v)),
            SomeipValue::F64(v) => Some(*v),
            other => other.as_i64().map(|n| n as f64),
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            SomeipValue::String(s) => Some(s.as_str()),
            SomeipValue::Enum { name: Some(n), .. } => Some(n.as_str()),
            _ => None,
        }
    }

    pub fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            SomeipValue::Bytes(b) => Some(b.as_slice()),
            _ => None,
        }
    }

    pub fn as_struct(&self) -> Option<&BTreeMap<String, SomeipValue>> {
        match self {
            SomeipValue::Struct(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[SomeipValue]> {
        match self {
            SomeipValue::Array(v) => Some(v.as_slice()),
            _ => None,
        }
    }

    pub fn field(&self, name: &str) -> Option<&SomeipValue> {
        self.as_struct()?.get(name)
    }

    pub fn enum_name(&self) -> Option<&str> {
        match self {
            SomeipValue::Enum { name, .. } => name.as_deref(),
            SomeipValue::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn enum_value(&self) -> Option<i64> {
        match self {
            SomeipValue::Enum { value, .. } => Some(*value),
            other => other.as_i64(),
        }
    }

    pub fn union_member(&self) -> Option<(&str, &SomeipValue)> {
        match self {
            SomeipValue::Union {
                member: Some(name),
                value,
                ..
            } => Some((name.as_str(), value.as_ref())),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    Truncated { need: usize, rem: usize },
    InvalidLength(String),
    DepthExceeded,
    Schema(String),
    TypeMismatch { expected: String, got: String },
    InvalidWidth(u8),
}

impl fmt::Display for CodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CodecError::Truncated { need, rem } => {
                write!(f, "truncated SOME/IP payload: need {need} bytes, have {rem}")
            }
            CodecError::InvalidLength(m) => write!(f, "invalid length: {m}"),
            CodecError::DepthExceeded => write!(f, "SOME/IP datatype nesting depth exceeded"),
            CodecError::Schema(m) => write!(f, "schema error: {m}"),
            CodecError::TypeMismatch { expected, got } => {
                write!(f, "type mismatch: expected {expected}, got {got}")
            }
            CodecError::InvalidWidth(w) => write!(f, "unsupported integer width: {w}"),
        }
    }
}

impl std::error::Error for CodecError {}

impl From<SchemaError> for CodecError {
    fn from(e: SchemaError) -> Self {
        CodecError::Schema(e.to_string())
    }
}

struct WireReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> WireReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], CodecError> {
        let rem = self.remaining();
        if n > rem {
            return Err(CodecError::Truncated { need: n, rem });
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    fn read_u8(&mut self) -> Result<u8, CodecError> {
        Ok(self.take(1)?[0])
    }

    fn read_i8(&mut self) -> Result<i8, CodecError> {
        Ok(self.read_u8()? as i8)
    }

    fn read_u16(&mut self) -> Result<u16, CodecError> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn read_i16(&mut self) -> Result<i16, CodecError> {
        let b = self.take(2)?;
        Ok(i16::from_be_bytes([b[0], b[1]]))
    }

    fn read_u32(&mut self) -> Result<u32, CodecError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_i32(&mut self) -> Result<i32, CodecError> {
        let b = self.take(4)?;
        Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_u64(&mut self) -> Result<u64, CodecError> {
        let b = self.take(8)?;
        Ok(u64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_i64(&mut self) -> Result<i64, CodecError> {
        let b = self.take(8)?;
        Ok(i64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_f32(&mut self) -> Result<f32, CodecError> {
        let b = self.take(4)?;
        Ok(f32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_f64(&mut self) -> Result<f64, CodecError> {
        let b = self.take(8)?;
        Ok(f64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_uint_width(&mut self, width: u8) -> Result<u64, CodecError> {
        match width {
            1 => Ok(u64::from(self.read_u8()?)),
            2 => Ok(u64::from(self.read_u16()?)),
            4 => Ok(u64::from(self.read_u32()?)),
            8 => self.read_u64(),
            other => Err(CodecError::InvalidWidth(other)),
        }
    }
}

struct WireWriter {
    buf: Vec<u8>,
}

impl WireWriter {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn write_uint_width(&mut self, width: u8, val: u64) -> Result<(), CodecError> {
        match width {
            1 => self.buf.push(val as u8),
            2 => self.buf.extend_from_slice(&(val as u16).to_be_bytes()),
            4 => self.buf.extend_from_slice(&(val as u32).to_be_bytes()),
            8 => self.buf.extend_from_slice(&val.to_be_bytes()),
            other => return Err(CodecError::InvalidWidth(other)),
        }
        Ok(())
    }
}

fn decode_utf8_bytes(raw: &[u8]) -> String {
    let mut s = raw;
    if s.starts_with(UTF8_BOM) {
        s = &s[3..];
    }
    while s.last() == Some(&0) {
        s = &s[..s.len() - 1];
    }
    String::from_utf8_lossy(s).into_owned()
}

fn decode_utf16_bytes(raw: &[u8], encoding_hint: Option<&str>) -> String {
    let (big_endian, body) = if raw.starts_with(UTF16_BE_BOM) {
        (true, &raw[2..])
    } else if raw.starts_with(UTF16_LE_BOM) {
        (false, &raw[2..])
    } else {
        let is_le = encoding_hint
            .map(|h| h.eq_ignore_ascii_case("utf16le"))
            .unwrap_or(false);
        (!is_le, raw)
    };
    let mut units = Vec::with_capacity(body.len() / 2);
    for chunk in body.as_chunks::<2>().0 {
        let u = if big_endian {
            u16::from_be_bytes([chunk[0], chunk[1]])
        } else {
            u16::from_le_bytes([chunk[0], chunk[1]])
        };
        units.push(u);
    }
    while units.last() == Some(&0) {
        units.pop();
    }
    String::from_utf16_lossy(&units)
}

fn encode_utf8_dynamic(w: &mut WireWriter, s: &str, length_width: u8) -> Result<(), CodecError> {
    let raw = s.as_bytes();
    let total = 3 + raw.len() + 1;
    w.write_uint_width(length_width, total as u64)?;
    w.buf.extend_from_slice(UTF8_BOM);
    w.buf.extend_from_slice(raw);
    w.buf.push(0);
    Ok(())
}

fn encode_utf8_fixed(w: &mut WireWriter, s: &str, fixed_len: usize) {
    let raw = s.as_bytes();
    let take = raw.len().min(fixed_len);
    w.buf.extend_from_slice(&raw[..take]);
    if take < fixed_len {
        w.buf.resize(w.buf.len() + (fixed_len - take), 0);
    }
}

fn encode_utf16_dynamic(
    w: &mut WireWriter,
    s: &str,
    encoding_hint: Option<&str>,
    length_width: u8,
) -> Result<(), CodecError> {
    let is_le = encoding_hint
        .map(|h| h.eq_ignore_ascii_case("utf16le"))
        .unwrap_or(false);
    let units: Vec<u16> = s.encode_utf16().collect();
    let total = 2 + units.len() * 2 + 2;
    w.write_uint_width(length_width, total as u64)?;
    w.buf
        .extend_from_slice(if is_le { UTF16_LE_BOM } else { UTF16_BE_BOM });
    for u in units {
        w.buf.extend_from_slice(&if is_le {
            u.to_le_bytes()
        } else {
            u.to_be_bytes()
        });
    }
    w.buf.extend_from_slice(&[0, 0]);
    Ok(())
}

fn encode_utf16_fixed(w: &mut WireWriter, s: &str, encoding_hint: Option<&str>, fixed_len: usize) {
    let is_le = encoding_hint
        .map(|h| h.eq_ignore_ascii_case("utf16le"))
        .unwrap_or(false);
    let start = w.buf.len();
    for u in s.encode_utf16() {
        if w.buf.len() - start + 2 > fixed_len {
            break;
        }
        w.buf.extend_from_slice(&if is_le {
            u.to_le_bytes()
        } else {
            u.to_be_bytes()
        });
    }
    let written = w.buf.len() - start;
    if written < fixed_len {
        w.buf.resize(w.buf.len() + (fixed_len - written), 0);
    }
}

fn decode_value_inner(
    catalog: &SomeipCatalog,
    type_ref: &str,
    attrs: &WireAttrs,
    r: &mut WireReader<'_>,
    depth: usize,
) -> Result<SomeipValue, CodecError> {
    if depth >= MAX_RECURSION_DEPTH {
        return Err(CodecError::DepthExceeded);
    }

    if attrs.dimension > 0 {
        let mut elem_attrs = attrs.clone();
        elem_attrs.dimension -= 1;
        elem_attrs.array_length_width = None;
        elem_attrs.array_min_length = None;
        elem_attrs.array_max_length = None;
        return decode_array_inner(catalog, type_ref, attrs, &elem_attrs, r, depth + 1);
    }

    match type_ref {
        "Bool" => Ok(SomeipValue::Bool(r.read_u8()? != 0)),
        "Int8" => Ok(SomeipValue::I8(r.read_i8()?)),
        "UInt8" => Ok(SomeipValue::U8(r.read_u8()?)),
        "Int16" => Ok(SomeipValue::I16(r.read_i16()?)),
        "UInt16" => Ok(SomeipValue::U16(r.read_u16()?)),
        "Int32" => Ok(SomeipValue::I32(r.read_i32()?)),
        "UInt32" => Ok(SomeipValue::U32(r.read_u32()?)),
        "Int64" => Ok(SomeipValue::I64(r.read_i64()?)),
        "UInt64" => Ok(SomeipValue::U64(r.read_u64()?)),
        "Float" => Ok(SomeipValue::F32(r.read_f32()?)),
        "Double" => Ok(SomeipValue::F64(r.read_f64()?)),
        "ByteBuffer" => {
            let len_w = attrs.array_length_width.unwrap_or(4);
            let byte_len = r.read_uint_width(len_w)? as usize;
            if byte_len > MAX_ARRAY_BYTES {
                return Err(CodecError::InvalidLength(format!(
                    "ByteBuffer length {byte_len} exceeds cap"
                )));
            }
            let bytes = r.take(byte_len)?;
            Ok(SomeipValue::Bytes(bytes.to_vec()))
        }
        "Utf8D" | "String" => {
            if attrs.string_length_width == Some(0) {
                let len = attrs.string_length.unwrap_or(0) as usize;
                let raw = r.take(len)?;
                Ok(SomeipValue::String(decode_utf8_bytes(raw)))
            } else {
                let len_w = attrs.string_length_width.unwrap_or(4);
                let byte_len = r.read_uint_width(len_w)? as usize;
                if byte_len > MAX_ARRAY_BYTES {
                    return Err(CodecError::InvalidLength(format!(
                        "Utf8D string length {byte_len} exceeds cap"
                    )));
                }
                let raw = r.take(byte_len)?;
                Ok(SomeipValue::String(decode_utf8_bytes(raw)))
            }
        }
        "Utf8F" => {
            let len = attrs.string_length.unwrap_or(0) as usize;
            let raw = r.take(len)?;
            Ok(SomeipValue::String(decode_utf8_bytes(raw)))
        }
        "Utf16D" => {
            if attrs.string_length_width == Some(0) {
                let len = attrs.string_length.unwrap_or(0) as usize;
                let raw = r.take(len)?;
                Ok(SomeipValue::String(decode_utf16_bytes(
                    raw,
                    attrs.string_encoding.as_deref(),
                )))
            } else {
                let len_w = attrs.string_length_width.unwrap_or(4);
                let byte_len = r.read_uint_width(len_w)? as usize;
                if byte_len > MAX_ARRAY_BYTES {
                    return Err(CodecError::InvalidLength(format!(
                        "Utf16D string length {byte_len} exceeds cap"
                    )));
                }
                let raw = r.take(byte_len)?;
                Ok(SomeipValue::String(decode_utf16_bytes(
                    raw,
                    attrs.string_encoding.as_deref(),
                )))
            }
        }
        "Utf16F" => {
            let len = attrs.string_length.unwrap_or(0) as usize;
            let raw = r.take(len)?;
            Ok(SomeipValue::String(decode_utf16_bytes(
                raw,
                attrs.string_encoding.as_deref(),
            )))
        }
        custom => {
            let dt = catalog.datatype(custom)?;
            match &dt.kind {
                DataTypeKind::Typedef {
                    data_ref,
                    attrs: td_attrs,
                } => {
                    let merged = merge_attrs(attrs, td_attrs);
                    decode_value_inner(catalog, data_ref, &merged, r, depth + 1)
                }
                DataTypeKind::Enum { .. } => {
                    let width = catalog.resolve_enum_width(custom);
                    let raw = r.read_uint_width(width)? as i64;
                    let name = catalog.resolve_enum_name(custom, raw);
                    Ok(SomeipValue::Enum { value: raw, name })
                }
                DataTypeKind::Struct { .. } => {
                    let members = catalog.resolve_struct_members(custom)?;
                    let mut map = BTreeMap::new();
                    for m in &members {
                        let val =
                            decode_value_inner(catalog, &m.data_ref, &m.attrs, r, depth + 1)?;
                        map.insert(m.name.clone(), val);
                    }
                    Ok(SomeipValue::Struct(map))
                }
                DataTypeKind::Array {
                    data_ref,
                    attrs: arr_attrs,
                } => {
                    let merged = merge_attrs(attrs, arr_attrs);
                    let mut elem_attrs = merged.clone();
                    elem_attrs.dimension = elem_attrs.dimension.saturating_sub(1);
                    elem_attrs.array_length_width = None;
                    elem_attrs.array_min_length = None;
                    elem_attrs.array_max_length = None;
                    decode_array_inner(catalog, data_ref, &merged, &elem_attrs, r, depth + 1)
                }
                DataTypeKind::Union {
                    members,
                    union_length_width,
                    union_type_width,
                } => {
                    let len_w = union_length_width.unwrap_or(4);
                    let type_w = union_type_width.unwrap_or(4);
                    let payload_len = r.read_uint_width(len_w)? as usize;
                    let tag = r.read_uint_width(type_w)? as u32;
                    if payload_len > MAX_ARRAY_BYTES {
                        return Err(CodecError::InvalidLength(format!(
                            "union payload length {payload_len} exceeds cap"
                        )));
                    }
                    let slice = r.take(payload_len)?;
                    if tag == 0 {
                        return Ok(SomeipValue::EmptyUnion);
                    }
                    let idx = (tag - 1) as usize;
                    if let Some(member) = members.get(idx) {
                        let mut sub = WireReader::new(slice);
                        let val = decode_value_inner(
                            catalog,
                            &member.data_ref,
                            &member.attrs,
                            &mut sub,
                            depth + 1,
                        )?;
                        Ok(SomeipValue::Union {
                            tag,
                            member: Some(member.name.clone()),
                            value: Box::new(val),
                        })
                    } else {
                        Ok(SomeipValue::Union {
                            tag,
                            member: None,
                            value: Box::new(SomeipValue::Bytes(slice.to_vec())),
                        })
                    }
                }
                DataTypeKind::Map {
                    key_data_ref,
                    value_data_ref,
                } => {
                    let byte_len = r.read_u32()? as usize;
                    if byte_len > MAX_ARRAY_BYTES {
                        return Err(CodecError::InvalidLength(format!(
                            "map byte length {byte_len} exceeds cap"
                        )));
                    }
                    let slice = r.take(byte_len)?;
                    let mut sub = WireReader::new(slice);
                    let mut entries = Vec::new();
                    let default_attrs = WireAttrs::default();
                    while sub.remaining() > 0 {
                        let before = sub.pos;
                        let k = decode_value_inner(
                            catalog,
                            key_data_ref,
                            &default_attrs,
                            &mut sub,
                            depth + 1,
                        )?;
                        let v = decode_value_inner(
                            catalog,
                            value_data_ref,
                            &default_attrs,
                            &mut sub,
                            depth + 1,
                        )?;
                        entries.push((k, v));
                        if sub.pos == before {
                            break;
                        }
                    }
                    Ok(SomeipValue::Map(entries))
                }
            }
        }
    }
}

fn decode_array_inner(
    catalog: &SomeipCatalog,
    elem_ref: &str,
    arr_attrs: &WireAttrs,
    elem_attrs: &WireAttrs,
    r: &mut WireReader<'_>,
    depth: usize,
) -> Result<SomeipValue, CodecError> {
    if arr_attrs.array_length_width == Some(0) {
        let count = arr_attrs
            .array_max_length
            .or(arr_attrs.array_min_length)
            .unwrap_or(0) as usize;
        if elem_ref == "UInt8" && elem_attrs.dimension == 0 {
            let slice = r.take(count)?;
            return Ok(SomeipValue::Bytes(slice.to_vec()));
        }
        let mut items = Vec::with_capacity(count.min(4096));
        for _ in 0..count {
            items.push(decode_value_inner(
                catalog, elem_ref, elem_attrs, r, depth + 1,
            )?);
        }
        return Ok(SomeipValue::Array(items));
    }
    let len_w = arr_attrs.array_length_width.unwrap_or(4);
    let byte_len = r.read_uint_width(len_w)? as usize;
    if byte_len > MAX_ARRAY_BYTES {
        return Err(CodecError::InvalidLength(format!(
            "array byte length {byte_len} exceeds cap"
        )));
    }
    let slice = r.take(byte_len)?;
    if elem_ref == "UInt8" && elem_attrs.dimension == 0 {
        return Ok(SomeipValue::Bytes(slice.to_vec()));
    }
    let mut sub = WireReader::new(slice);
    let mut items = Vec::new();
    while sub.remaining() > 0 {
        let before = sub.pos;
        items.push(decode_value_inner(
            catalog,
            elem_ref,
            elem_attrs,
            &mut sub,
            depth + 1,
        )?);
        if sub.pos == before {
            break;
        }
    }
    Ok(SomeipValue::Array(items))
}

fn encode_value_inner(
    catalog: &SomeipCatalog,
    type_ref: &str,
    attrs: &WireAttrs,
    val: &SomeipValue,
    w: &mut WireWriter,
    depth: usize,
) -> Result<(), CodecError> {
    if depth >= MAX_RECURSION_DEPTH {
        return Err(CodecError::DepthExceeded);
    }

    if attrs.dimension > 0 {
        let mut elem_attrs = attrs.clone();
        elem_attrs.dimension -= 1;
        elem_attrs.array_length_width = None;
        elem_attrs.array_min_length = None;
        elem_attrs.array_max_length = None;
        return encode_array_inner(catalog, type_ref, attrs, &elem_attrs, val, w, depth + 1);
    }

    match type_ref {
        "Bool" => {
            let b = val.as_bool().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Bool".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.push(u8::from(b));
            Ok(())
        }
        "Int8" => {
            let n = val.as_i64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Int8".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.push((n as i8) as u8);
            Ok(())
        }
        "UInt8" => {
            let n = val.as_u64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "UInt8".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.push(n as u8);
            Ok(())
        }
        "Int16" => {
            let n = val.as_i64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Int16".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&(n as i16).to_be_bytes());
            Ok(())
        }
        "UInt16" => {
            let n = val.as_u64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "UInt16".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&(n as u16).to_be_bytes());
            Ok(())
        }
        "Int32" => {
            let n = val.as_i64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Int32".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&(n as i32).to_be_bytes());
            Ok(())
        }
        "UInt32" => {
            let n = val.as_u64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "UInt32".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&(n as u32).to_be_bytes());
            Ok(())
        }
        "Int64" => {
            let n = val.as_i64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Int64".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&n.to_be_bytes());
            Ok(())
        }
        "UInt64" => {
            let n = val.as_u64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "UInt64".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&n.to_be_bytes());
            Ok(())
        }
        "Float" => {
            let n = val.as_f64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Float".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&(n as f32).to_be_bytes());
            Ok(())
        }
        "Double" => {
            let n = val.as_f64().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Double".to_string(),
                got: format!("{val:?}"),
            })?;
            w.buf.extend_from_slice(&n.to_be_bytes());
            Ok(())
        }
        "ByteBuffer" => {
            let bytes = val.as_bytes().ok_or_else(|| CodecError::TypeMismatch {
                expected: "ByteBuffer".to_string(),
                got: format!("{val:?}"),
            })?;
            let len_w = attrs.array_length_width.unwrap_or(4);
            w.write_uint_width(len_w, bytes.len() as u64)?;
            w.buf.extend_from_slice(bytes);
            Ok(())
        }
        "Utf8D" | "String" => {
            let s = val.as_str().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Utf8D".to_string(),
                got: format!("{val:?}"),
            })?;
            if attrs.string_length_width == Some(0) {
                encode_utf8_fixed(w, s, attrs.string_length.unwrap_or(0) as usize);
                Ok(())
            } else {
                encode_utf8_dynamic(w, s, attrs.string_length_width.unwrap_or(4))
            }
        }
        "Utf8F" => {
            let s = val.as_str().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Utf8F".to_string(),
                got: format!("{val:?}"),
            })?;
            encode_utf8_fixed(w, s, attrs.string_length.unwrap_or(0) as usize);
            Ok(())
        }
        "Utf16D" => {
            let s = val.as_str().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Utf16D".to_string(),
                got: format!("{val:?}"),
            })?;
            if attrs.string_length_width == Some(0) {
                encode_utf16_fixed(
                    w,
                    s,
                    attrs.string_encoding.as_deref(),
                    attrs.string_length.unwrap_or(0) as usize,
                );
                Ok(())
            } else {
                encode_utf16_dynamic(
                    w,
                    s,
                    attrs.string_encoding.as_deref(),
                    attrs.string_length_width.unwrap_or(4),
                )
            }
        }
        "Utf16F" => {
            let s = val.as_str().ok_or_else(|| CodecError::TypeMismatch {
                expected: "Utf16F".to_string(),
                got: format!("{val:?}"),
            })?;
            encode_utf16_fixed(
                w,
                s,
                attrs.string_encoding.as_deref(),
                attrs.string_length.unwrap_or(0) as usize,
            );
            Ok(())
        }
        custom => {
            let dt = catalog.datatype(custom)?;
            match &dt.kind {
                DataTypeKind::Typedef {
                    data_ref,
                    attrs: td_attrs,
                } => {
                    let merged = merge_attrs(attrs, td_attrs);
                    encode_value_inner(catalog, data_ref, &merged, val, w, depth + 1)
                }
                DataTypeKind::Enum { .. } => {
                    let width = catalog.resolve_enum_width(custom);
                    let num = match val {
                        SomeipValue::Enum { value, .. } => *value,
                        SomeipValue::String(name) => catalog
                            .resolve_enum_value(custom, name)
                            .ok_or_else(|| {
                                CodecError::Schema(format!(
                                    "unknown enum variant '{name}' for {custom}"
                                ))
                            })?,
                        other => other.as_i64().ok_or_else(|| CodecError::TypeMismatch {
                            expected: format!("Enum({custom})"),
                            got: format!("{other:?}"),
                        })?,
                    };
                    w.write_uint_width(width, num as u64)
                }
                DataTypeKind::Struct { .. } => {
                    let map = val.as_struct().ok_or_else(|| CodecError::TypeMismatch {
                        expected: format!("Struct({custom})"),
                        got: format!("{val:?}"),
                    })?;
                    let members = catalog.resolve_struct_members(custom)?;
                    for m in &members {
                        let mv = map.get(&m.name).ok_or_else(|| {
                            CodecError::Schema(format!(
                                "missing struct member '{}.{}'",
                                custom, m.name
                            ))
                        })?;
                        encode_value_inner(catalog, &m.data_ref, &m.attrs, mv, w, depth + 1)?;
                    }
                    Ok(())
                }
                DataTypeKind::Array {
                    data_ref,
                    attrs: arr_attrs,
                } => {
                    let merged = merge_attrs(attrs, arr_attrs);
                    let mut elem_attrs = merged.clone();
                    elem_attrs.dimension = elem_attrs.dimension.saturating_sub(1);
                    elem_attrs.array_length_width = None;
                    elem_attrs.array_min_length = None;
                    elem_attrs.array_max_length = None;
                    encode_array_inner(catalog, data_ref, &merged, &elem_attrs, val, w, depth + 1)
                }
                DataTypeKind::Union {
                    members,
                    union_length_width,
                    union_type_width,
                } => {
                    let len_w = union_length_width.unwrap_or(4);
                    let type_w = union_type_width.unwrap_or(4);
                    match val {
                        SomeipValue::EmptyUnion => {
                            w.write_uint_width(len_w, 0)?;
                            w.write_uint_width(type_w, 0)
                        }
                        SomeipValue::Union { tag, member, value } => {
                            let resolved_idx = if let Some(mname) = member {
                                members
                                    .iter()
                                    .position(|m| &m.name == mname)
                                    .ok_or_else(|| {
                                        CodecError::Schema(format!(
                                            "unknown union member '{mname}' on {custom}"
                                        ))
                                    })?
                            } else if *tag >= 1 && (*tag as usize) <= members.len() {
                                (*tag - 1) as usize
                            } else {
                                return Err(CodecError::Schema(format!(
                                    "invalid union tag {tag} on {custom}"
                                )));
                            };
                            let mdef = &members[resolved_idx];
                            let mut sub = WireWriter::new();
                            encode_value_inner(
                                catalog,
                                &mdef.data_ref,
                                &mdef.attrs,
                                value,
                                &mut sub,
                                depth + 1,
                            )?;
                            w.write_uint_width(len_w, sub.buf.len() as u64)?;
                            w.write_uint_width(type_w, (resolved_idx + 1) as u64)?;
                            w.buf.extend_from_slice(&sub.buf);
                            Ok(())
                        }
                        other => Err(CodecError::TypeMismatch {
                            expected: format!("Union({custom})"),
                            got: format!("{other:?}"),
                        }),
                    }
                }
                DataTypeKind::Map {
                    key_data_ref,
                    value_data_ref,
                } => {
                    let SomeipValue::Map(entries) = val else {
                        return Err(CodecError::TypeMismatch {
                            expected: format!("Map({custom})"),
                            got: format!("{val:?}"),
                        });
                    };
                    let mut sub = WireWriter::new();
                    let default_attrs = WireAttrs::default();
                    for (k, v) in entries {
                        encode_value_inner(
                            catalog,
                            key_data_ref,
                            &default_attrs,
                            k,
                            &mut sub,
                            depth + 1,
                        )?;
                        encode_value_inner(
                            catalog,
                            value_data_ref,
                            &default_attrs,
                            v,
                            &mut sub,
                            depth + 1,
                        )?;
                    }
                    w.write_uint_width(4, sub.buf.len() as u64)?;
                    w.buf.extend_from_slice(&sub.buf);
                    Ok(())
                }
            }
        }
    }
}

fn encode_array_inner(
    catalog: &SomeipCatalog,
    elem_ref: &str,
    arr_attrs: &WireAttrs,
    elem_attrs: &WireAttrs,
    val: &SomeipValue,
    w: &mut WireWriter,
    depth: usize,
) -> Result<(), CodecError> {
    if elem_ref == "UInt8" && elem_attrs.dimension == 0 {
        if let Some(bytes) = val.as_bytes() {
            if arr_attrs.array_length_width == Some(0) {
                w.buf.extend_from_slice(bytes);
            } else {
                let len_w = arr_attrs.array_length_width.unwrap_or(4);
                w.write_uint_width(len_w, bytes.len() as u64)?;
                w.buf.extend_from_slice(bytes);
            }
            return Ok(());
        }
    }
    let items = val.as_array().ok_or_else(|| CodecError::TypeMismatch {
        expected: format!("Array({elem_ref})"),
        got: format!("{val:?}"),
    })?;
    if arr_attrs.array_length_width == Some(0) {
        for item in items {
            encode_value_inner(catalog, elem_ref, elem_attrs, item, w, depth + 1)?;
        }
        return Ok(());
    }
    let mut sub = WireWriter::new();
    for item in items {
        encode_value_inner(catalog, elem_ref, elem_attrs, item, &mut sub, depth + 1)?;
    }
    let len_w = arr_attrs.array_length_width.unwrap_or(4);
    w.write_uint_width(len_w, sub.buf.len() as u64)?;
    w.buf.extend_from_slice(&sub.buf);
    Ok(())
}

fn merge_attrs(outer: &WireAttrs, inner: &WireAttrs) -> WireAttrs {
    WireAttrs {
        dimension: outer.dimension + inner.dimension,
        array_length_width: outer.array_length_width.or(inner.array_length_width),
        array_min_length: outer.array_min_length.or(inner.array_min_length),
        array_max_length: outer.array_max_length.or(inner.array_max_length),
        string_encoding: outer
            .string_encoding
            .clone()
            .or_else(|| inner.string_encoding.clone()),
        string_length: outer.string_length.or(inner.string_length),
        string_length_width: outer.string_length_width.or(inner.string_length_width),
        bit_width: outer.bit_width.or(inner.bit_width),
        alias: outer.alias.clone().or_else(|| inner.alias.clone()),
    }
}

/// Decode a single datatype value from a raw CommonAPI 3.1.12 SOME/IP payload.
pub fn decode_type(
    catalog: &SomeipCatalog,
    type_ref: &str,
    attrs: &WireAttrs,
    payload: &[u8],
) -> Result<SomeipValue, CodecError> {
    let mut r = WireReader::new(payload);
    decode_value_inner(catalog, type_ref, attrs, &mut r, 0)
}

/// Encode a single datatype value into a CommonAPI 3.1.12 SOME/IP payload.
pub fn encode_type(
    catalog: &SomeipCatalog,
    type_ref: &str,
    attrs: &WireAttrs,
    value: &SomeipValue,
) -> Result<Vec<u8>, CodecError> {
    let mut w = WireWriter::new();
    encode_value_inner(catalog, type_ref, attrs, value, &mut w, 0)?;
    Ok(w.buf)
}

/// Decode a SOME/IP field payload (from notifier event or getter response).
pub fn decode_field(
    catalog: &SomeipCatalog,
    field: &FieldDef,
    payload: &[u8],
) -> Result<SomeipValue, CodecError> {
    decode_type(catalog, &field.data_ref, &field.attrs, payload)
}

/// Encode a SOME/IP field value.
pub fn encode_field(
    catalog: &SomeipCatalog,
    field: &FieldDef,
    value: &SomeipValue,
) -> Result<Vec<u8>, CodecError> {
    encode_type(catalog, &field.data_ref, &field.attrs, value)
}

fn decode_param_list(
    catalog: &SomeipCatalog,
    params: &[ParamDef],
    payload: &[u8],
) -> Result<BTreeMap<String, SomeipValue>, CodecError> {
    let mut r = WireReader::new(payload);
    let mut out = BTreeMap::new();
    for (idx, p) in params.iter().enumerate() {
        let val = decode_value_inner(catalog, &p.data_ref, &p.attrs, &mut r, 0)?;
        let key = if p.name.is_empty() {
            format!("arg{idx}")
        } else {
            p.name.clone()
        };
        out.insert(key, val);
    }
    Ok(out)
}

fn encode_param_list(
    catalog: &SomeipCatalog,
    params: &[ParamDef],
    args: &BTreeMap<String, SomeipValue>,
) -> Result<Vec<u8>, CodecError> {
    let mut w = WireWriter::new();
    for (idx, p) in params.iter().enumerate() {
        let key = if p.name.is_empty() {
            format!("arg{idx}")
        } else {
            p.name.clone()
        };
        let val = args
            .get(&key)
            .ok_or_else(|| CodecError::Schema(format!("missing parameter '{key}'")))?;
        encode_value_inner(catalog, &p.data_ref, &p.attrs, val, &mut w, 0)?;
    }
    Ok(w.buf)
}

/// Encode method input parameters in schema order.
pub fn encode_method_inputs(
    catalog: &SomeipCatalog,
    method: &MethodDef,
    args: &BTreeMap<String, SomeipValue>,
) -> Result<Vec<u8>, CodecError> {
    encode_param_list(catalog, &method.inputs, args)
}

/// Decode method output parameters into a named map.
pub fn decode_method_outputs(
    catalog: &SomeipCatalog,
    method: &MethodDef,
    payload: &[u8],
) -> Result<BTreeMap<String, SomeipValue>, CodecError> {
    decode_param_list(catalog, &method.outputs, payload)
}

/// Decode broadcast/event output parameters into a named map.
pub fn decode_event_outputs(
    catalog: &SomeipCatalog,
    event: &EventDef,
    payload: &[u8],
) -> Result<BTreeMap<String, SomeipValue>, CodecError> {
    decode_param_list(catalog, &event.outputs, payload)
}

/// Encode broadcast/event output parameters (used in offline replay tests).
pub fn encode_event_outputs(
    catalog: &SomeipCatalog,
    event: &EventDef,
    args: &BTreeMap<String, SomeipValue>,
) -> Result<Vec<u8>, CodecError> {
    encode_param_list(catalog, &event.outputs, args)
}
