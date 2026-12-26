//! Safe Rust FFI transport wrapping `daemon/cpp/vsomeip_bridge.{h,cpp}`.
//!
//! Security & soundness guarantees:
//! - Every `extern "C"` callback invoked from `vsomeip`'s dispatch thread wraps its entire body
//!   in `std::panic::catch_unwind(AssertUnwindSafe(...))` so panics can NEVER unwind across C++.
//! - Payloads are copied immediately out of borrowed C buffers into owned `Vec<u8>` messages
//!   sent over an `mpsc::Sender<SomeipEvent>`.
//! - On `shutdown()` / `Drop`, `cluster_vsomeip_close()` runs FIRST (joining the dispatch thread)
//!   before `Box::from_raw(ctx)` drops the callback context, eliminating use-after-free races.

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int, c_void};
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use crate::someip::transport::{
    EventType, RawSomeipMessage, Reliability, SomeipEvent, SomeipTransport, TransportError,
};

#[repr(C)]
struct ClusterVsomeipClient {
    _private: [u8; 0],
}

#[repr(C)]
struct ClusterVsomeipCallbacks {
    ctx: *mut c_void,
    on_avail: Option<extern "C" fn(*mut c_void, u16, u16, u8)>,
    on_msg: Option<
        extern "C" fn(
            *mut c_void,
            u16,
            u16,
            u16,
            u16,
            u16,
            u8,
            u8,
            *const u8,
            usize,
        ),
    >,
    on_sub_status: Option<extern "C" fn(*mut c_void, u16, u16, u16, u16, u16)>,
}

extern "C" {
    fn cluster_vsomeip_open(
        app_name: *const c_char,
        lib_path_override: *const c_char,
        cbs: *const ClusterVsomeipCallbacks,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> *mut ClusterVsomeipClient;

    fn cluster_vsomeip_close(c: *mut ClusterVsomeipClient);

    fn cluster_vsomeip_request_service(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
        major: u8,
        minor: u32,
    ) -> c_int;

    fn cluster_vsomeip_release_service(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
    ) -> c_int;

    fn cluster_vsomeip_request_event(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
        ev_id: u16,
        eg_id: u16,
        ev_type: u8,
        reliability: u8,
    ) -> c_int;

    fn cluster_vsomeip_release_event(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
        ev_id: u16,
    ) -> c_int;

    fn cluster_vsomeip_subscribe(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
        eg_id: u16,
        major: u8,
        ev_id: u16,
    ) -> c_int;

    fn cluster_vsomeip_unsubscribe(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
        eg_id: u16,
        ev_id: u16,
    ) -> c_int;

    fn cluster_vsomeip_send_request(
        c: *mut ClusterVsomeipClient,
        svc: u16,
        inst: u16,
        method_id: u16,
        major: u8,
        reliable: u8,
        expect_reply: u8,
        payload: *const u8,
        len: usize,
        out_session_id: *mut u16,
    ) -> c_int;
}

struct CallbackContext {
    tx: mpsc::Sender<SomeipEvent>,
    caught_panics: AtomicU64,
    inject_panic_for_test: AtomicBool,
}

extern "C" fn on_avail_trampoline(ctx: *mut c_void, svc: u16, inst: u16, avail: u8) {
    if ctx.is_null() {
        return;
    }
    let res = panic::catch_unwind(AssertUnwindSafe(|| {
        let state = unsafe { &*(ctx as *const CallbackContext) };
        if state.inject_panic_for_test.load(Ordering::Relaxed) {
            panic!("synthetic FFI callback panic guard test");
        }
        let _ = state.tx.send(SomeipEvent::Availability {
            service_id: svc,
            instance_id: inst,
            available: avail != 0,
        });
    }));
    if res.is_err() {
        let state = unsafe { &*(ctx as *const CallbackContext) };
        state.caught_panics.fetch_add(1, Ordering::SeqCst);
    }
}

extern "C" fn on_msg_trampoline(
    ctx: *mut c_void,
    svc: u16,
    inst: u16,
    method_or_event_id: u16,
    client_id: u16,
    session_id: u16,
    msg_type: u8,
    return_code: u8,
    payload: *const u8,
    len: usize,
) {
    if ctx.is_null() {
        return;
    }
    let res = panic::catch_unwind(AssertUnwindSafe(|| {
        let state = unsafe { &*(ctx as *const CallbackContext) };
        if state.inject_panic_for_test.load(Ordering::Relaxed) {
            panic!("synthetic FFI message callback panic guard test");
        }
        let data = if payload.is_null() || len == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(payload, len) }.to_vec()
        };
        let _ = state.tx.send(SomeipEvent::Message(RawSomeipMessage {
            service_id: svc,
            instance_id: inst,
            method_or_event_id,
            client_id,
            session_id,
            message_type: msg_type,
            return_code,
            payload: data,
        }));
    }));
    if res.is_err() {
        let state = unsafe { &*(ctx as *const CallbackContext) };
        state.caught_panics.fetch_add(1, Ordering::SeqCst);
    }
}

extern "C" fn on_sub_status_trampoline(
    ctx: *mut c_void,
    svc: u16,
    inst: u16,
    eg_id: u16,
    ev_id: u16,
    err_code: u16,
) {
    if ctx.is_null() {
        return;
    }
    let res = panic::catch_unwind(AssertUnwindSafe(|| {
        let state = unsafe { &*(ctx as *const CallbackContext) };
        if state.inject_panic_for_test.load(Ordering::Relaxed) {
            panic!("synthetic FFI sub_status callback panic guard test");
        }
        let _ = state.tx.send(SomeipEvent::SubscriptionStatus {
            service_id: svc,
            instance_id: inst,
            eventgroup_id: eg_id,
            event_id: ev_id,
            error_code: err_code,
        });
    }));
    if res.is_err() {
        let state = unsafe { &*(ctx as *const CallbackContext) };
        state.caught_panics.fetch_add(1, Ordering::SeqCst);
    }
}

struct HandleGuard {
    client: *mut ClusterVsomeipClient,
    ctx: *mut CallbackContext,
}

// SAFETY: `cluster_vsomeip_client_t` is protected internally by a mutex in `vsomeip_bridge.cpp`
// and our outer `Mutex<HandleGuard>` serializes close/drop against any FFI calls.
unsafe impl Send for HandleGuard {}

impl HandleGuard {
    fn close_if_open(&mut self) {
        if !self.client.is_null() {
            unsafe { cluster_vsomeip_close(self.client) };
            self.client = std::ptr::null_mut();
        }
        if !self.ctx.is_null() {
            unsafe {
                drop(Box::from_raw(self.ctx));
            }
            self.ctx = std::ptr::null_mut();
        }
    }
}

impl Drop for HandleGuard {
    fn drop(&mut self) {
        self.close_if_open();
    }
}

/// Safe `SomeipTransport` backed by `vsomeip_bridge.cpp` (`dlopen` of `libvsomeip3.so.3` or test stand-in).
pub struct VsomeipTransport {
    handle: Mutex<HandleGuard>,
    rx: Mutex<mpsc::Receiver<SomeipEvent>>,
}

impl VsomeipTransport {
    /// Open a vsomeip client via runtime `dlopen`.
    /// When `lib_path_override` is `None`, `vsomeip_bridge.cpp` checks `CLUSTER_VSOMEIP_LIB`
    /// and defaults to `"libvsomeip3.so.3"`.
    pub fn open(
        app_name: &str,
        lib_path_override: Option<&str>,
    ) -> Result<Self, TransportError> {
        let app_c = CString::new(app_name)
            .map_err(|_| TransportError::OpenFailed("app_name contains NUL".to_string()))?;
        let lib_c = match lib_path_override {
            Some(p) => Some(
                CString::new(p).map_err(|_| {
                    TransportError::OpenFailed("lib_path_override contains NUL".to_string())
                })?,
            ),
            None => None,
        };

        let (tx, rx) = mpsc::channel();
        let ctx_box = Box::new(CallbackContext {
            tx,
            caught_panics: AtomicU64::new(0),
            inject_panic_for_test: AtomicBool::new(false),
        });
        let ctx_ptr = Box::into_raw(ctx_box);

        let cbs = ClusterVsomeipCallbacks {
            ctx: ctx_ptr.cast::<c_void>(),
            on_avail: Some(on_avail_trampoline),
            on_msg: Some(on_msg_trampoline),
            on_sub_status: Some(on_sub_status_trampoline),
        };
        let mut err_buf = [0 as c_char; 512];
        let lib_ptr = lib_c
            .as_ref()
            .map(|c| c.as_ptr())
            .unwrap_or(std::ptr::null());

        let client = unsafe {
            cluster_vsomeip_open(
                app_c.as_ptr(),
                lib_ptr,
                &cbs,
                err_buf.as_mut_ptr(),
                err_buf.len(),
            )
        };
        if client.is_null() {
            unsafe {
                drop(Box::from_raw(ctx_ptr));
            }
            let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()) }
                .to_string_lossy()
                .into_owned();
            return Err(TransportError::OpenFailed(msg));
        }

        Ok(Self {
            handle: Mutex::new(HandleGuard {
                client,
                ctx: ctx_ptr,
            }),
            rx: Mutex::new(rx),
        })
    }

    /// Enable/disable synthetic callback panic injection to verify `catch_unwind` in tests.
    pub fn set_test_panic_injection(&self, enabled: bool) {
        if let Ok(g) = self.handle.lock() {
            if !g.ctx.is_null() {
                unsafe { &*g.ctx }
                    .inject_panic_for_test
                    .store(enabled, Ordering::SeqCst);
            }
        }
    }

    /// Number of Rust panics safely caught at the C callback boundary.
    pub fn caught_panic_count(&self) -> u64 {
        self.handle
            .lock()
            .ok()
            .and_then(|g| {
                if g.ctx.is_null() {
                    None
                } else {
                    Some(unsafe { &*g.ctx }.caught_panics.load(Ordering::SeqCst))
                }
            })
            .unwrap_or(0)
    }

    fn map_rc(op: &'static str, rc: c_int) -> Result<(), TransportError> {
        if rc == 0 {
            Ok(())
        } else {
            Err(TransportError::CallFailed { op, code: rc })
        }
    }
}

impl SomeipTransport for VsomeipTransport {
    fn request_service(
        &self,
        service_id: u16,
        instance_id: u16,
        major_version: u8,
        minor_version: u32,
    ) -> Result<(), TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let rc = unsafe {
            cluster_vsomeip_request_service(
                g.client,
                service_id,
                instance_id,
                major_version,
                minor_version,
            )
        };
        Self::map_rc("request_service", rc)
    }

    fn release_service(&self, service_id: u16, instance_id: u16) -> Result<(), TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let rc = unsafe { cluster_vsomeip_release_service(g.client, service_id, instance_id) };
        Self::map_rc("release_service", rc)
    }

    fn request_event(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
        eventgroup_id: u16,
        event_type: EventType,
        reliability: Reliability,
    ) -> Result<(), TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let rc = unsafe {
            cluster_vsomeip_request_event(
                g.client,
                service_id,
                instance_id,
                event_id,
                eventgroup_id,
                event_type as u8,
                reliability as u8,
            )
        };
        Self::map_rc("request_event", rc)
    }

    fn release_event(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
    ) -> Result<(), TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let rc =
            unsafe { cluster_vsomeip_release_event(g.client, service_id, instance_id, event_id) };
        Self::map_rc("release_event", rc)
    }

    fn subscribe(
        &self,
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        major_version: u8,
        event_id: u16,
    ) -> Result<(), TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let rc = unsafe {
            cluster_vsomeip_subscribe(
                g.client,
                service_id,
                instance_id,
                eventgroup_id,
                major_version,
                event_id,
            )
        };
        Self::map_rc("subscribe", rc)
    }

    fn unsubscribe(
        &self,
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        event_id: u16,
    ) -> Result<(), TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let rc = unsafe {
            cluster_vsomeip_unsubscribe(
                g.client,
                service_id,
                instance_id,
                eventgroup_id,
                event_id,
            )
        };
        Self::map_rc("unsubscribe", rc)
    }

    fn send_request(
        &self,
        service_id: u16,
        instance_id: u16,
        method_id: u16,
        major_version: u8,
        reliable: bool,
        expect_reply: bool,
        payload: &[u8],
    ) -> Result<u16, TransportError> {
        let g = self.handle.lock().map_err(|_| TransportError::Closed)?;
        if g.client.is_null() {
            return Err(TransportError::Closed);
        }
        let mut session_id: u16 = 0;
        let ptr = if payload.is_empty() {
            std::ptr::null()
        } else {
            payload.as_ptr()
        };
        let rc = unsafe {
            cluster_vsomeip_send_request(
                g.client,
                service_id,
                instance_id,
                method_id,
                major_version,
                u8::from(reliable),
                u8::from(expect_reply),
                ptr,
                payload.len(),
                &mut session_id,
            )
        };
        Self::map_rc("send_request", rc)?;
        Ok(session_id)
    }

    fn try_recv_event(&self) -> Option<SomeipEvent> {
        self.rx.lock().ok()?.try_recv().ok()
    }

    fn recv_event_timeout(&self, timeout: Duration) -> Option<SomeipEvent> {
        self.rx.lock().ok()?.recv_timeout(timeout).ok()
    }

    fn shutdown(&self) {
        if let Ok(mut g) = self.handle.lock() {
            g.close_if_open();
        }
    }
}
