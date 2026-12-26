//! Schema-driven SOME/IP CommonAPI 3.1.12 codec, FFI `vsomeip` transport,
//! and compile-time/transport-enforced strict read-only `0x22` UDS client.

pub mod codec;
pub mod ffi;
pub mod schema;
pub mod transport;
pub mod uds;
