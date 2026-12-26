pub mod config;
pub mod domain;
pub mod ipc;
pub mod logger;
pub mod migrate;
pub mod peercred;
pub mod profiles;
pub mod render;
pub mod someip;
pub mod types;

pub const DAEMON_VERSION: &str = env!("CLUSTER_PLUSD_VERSION");
pub const IPC_API_VERSION: u32 = 1;
pub const DEFAULT_DATA_DIR: &str = "/var/opt/cluster-plus/data";
pub const DEFAULT_CONTROL_SOCK: &str = "/run/cluster-plus/control.sock";
pub const DEFAULT_RENDER_SOCK: &str = "/dev/shm/cluster-render/render.sock";

#[cfg(test)]
mod vsomeip_bridge_tests {
    use std::ffi::{CStr, CString};
    use std::fs;
    use std::os::raw::{c_char, c_int, c_void};
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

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

    static SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn missing_library_returns_clean_error() {
        let app = CString::new("cluster-plusd-test").unwrap();
        let bad_lib = CString::new("/nonexistent/libvsomeip3.so.3").unwrap();
        let cbs = ClusterVsomeipCallbacks {
            ctx: std::ptr::null_mut(),
            on_avail: None,
            on_msg: None,
            on_sub_status: None,
        };
        let mut err_buf = [0i8; 256];
        let handle = unsafe {
            cluster_vsomeip_open(
                app.as_ptr(),
                bad_lib.as_ptr(),
                &cbs,
                err_buf.as_mut_ptr(),
                err_buf.len(),
            )
        };
        assert!(handle.is_null());
        let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        assert!(
            msg.contains("not loaded"),
            "expected dlopen error message, got: {msg}"
        );
    }

    struct CallbackCounts {
        avail_hits: AtomicU32,
        sub_hits: AtomicU32,
        msg_hits: AtomicU32,
        last_len: AtomicU32,
    }

    extern "C" fn cb_avail(ctx: *mut c_void, svc: u16, inst: u16, avail: u8) {
        let counts = unsafe { &*(ctx as *const CallbackCounts) };
        if svc == 0xB51B && inst == 0x0001 && avail == 1 {
            counts.avail_hits.fetch_add(1, Ordering::SeqCst);
        }
    }

    extern "C" fn cb_sub(
        ctx: *mut c_void,
        svc: u16,
        _inst: u16,
        eg: u16,
        ev: u16,
        code: u16,
    ) {
        let counts = unsafe { &*(ctx as *const CallbackCounts) };
        if svc == 0xB51B && eg == 0x0001 && ev == 0x801E && code == 0 {
            counts.sub_hits.fetch_add(1, Ordering::SeqCst);
        }
    }

    extern "C" fn cb_msg(
        ctx: *mut c_void,
        svc: u16,
        _inst: u16,
        method_id: u16,
        _client_id: u16,
        session_id: u16,
        msg_type: u8,
        return_code: u8,
        payload: *const u8,
        len: usize,
    ) {
        let counts = unsafe { &*(ctx as *const CallbackCounts) };
        let bytes = if payload.is_null() || len == 0 {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(payload, len) }
        };
        if svc == 0xB51B && method_id == 0x0001 && session_id == 7 && msg_type == 0x80 && return_code == 0 && bytes == [0xDE, 0xAD, 0xBE, 0xEF] {
            counts.msg_hits.fetch_add(1, Ordering::SeqCst);
            counts.last_len.store(len as u32, Ordering::SeqCst);
        }
    }

    #[test]
    fn dlopen_standin_library_dispatches_all_c_bridge_ops() {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cluster_plusd_standin_{}_{}",
            std::process::id(),
            id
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
    s->next_session = 7;
    return s;
}
static void s_close(void *h) { free(h); }
static int s_req_svc(void *h, uint16_t svc, uint16_t inst, uint8_t major, uint32_t minor) {
    (void)major; (void)minor;
    standin_ctx_t *s = (standin_ctx_t *)h;
    if (s->cbs.on_avail) s->cbs.on_avail(s->cbs.ctx, svc, inst, 1);
    return 0;
}
static int s_rel_svc(void *h, uint16_t svc, uint16_t inst) { (void)h; (void)svc; (void)inst; return 0; }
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
    if (s->cbs.on_msg) s->cbs.on_msg(s->cbs.ctx, svc, inst, method_id, 0x1234, sess, 0x80, 0x00, payload, len);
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
            .expect("invoke C compiler for stand-in library");
        assert!(status.success(), "failed compiling stand-in library");

        let counts = CallbackCounts {
            avail_hits: AtomicU32::new(0),
            sub_hits: AtomicU32::new(0),
            msg_hits: AtomicU32::new(0),
            last_len: AtomicU32::new(0),
        };
        let cbs = ClusterVsomeipCallbacks {
            ctx: (&counts as *const CallbackCounts).cast_mut().cast::<c_void>(),
            on_avail: Some(cb_avail),
            on_msg: Some(cb_msg),
            on_sub_status: Some(cb_sub),
        };
        let app = CString::new("cluster-plusd").unwrap();
        let lib_cstr = CString::new(lib_path.to_str().unwrap()).unwrap();
        let mut err_buf = [0i8; 256];

        let client = unsafe {
            cluster_vsomeip_open(
                app.as_ptr(),
                lib_cstr.as_ptr(),
                &cbs,
                err_buf.as_mut_ptr(),
                err_buf.len(),
            )
        };
        assert!(!client.is_null(), "stand-in dlopen failed");

        unsafe {
            assert_eq!(cluster_vsomeip_request_service(client, 0xB51B, 0x0001, 1, 0xFFFF_FFFF), 0);
            assert_eq!(cluster_vsomeip_request_event(client, 0xB51B, 0x0001, 0x801E, 0x0001, 2, 2), 0);
            assert_eq!(cluster_vsomeip_subscribe(client, 0xB51B, 0x0001, 0x0001, 1, 0x801E), 0);
            let payload = [0xDEu8, 0xAD, 0xBE, 0xEF];
            let mut session_id: u16 = 0;
            assert_eq!(
                cluster_vsomeip_send_request(
                    client,
                    0xB51B,
                    0x0001,
                    0x0001,
                    1,
                    1,
                    1,
                    payload.as_ptr(),
                    payload.len(),
                    &mut session_id
                ),
                0
            );
            assert_eq!(session_id, 7);
            assert_eq!(cluster_vsomeip_unsubscribe(client, 0xB51B, 0x0001, 0x0001, 0x801E), 0);
            assert_eq!(cluster_vsomeip_release_event(client, 0xB51B, 0x0001, 0x801E), 0);
            assert_eq!(cluster_vsomeip_release_service(client, 0xB51B, 0x0001), 0);
            cluster_vsomeip_close(client);
        }

        assert_eq!(counts.avail_hits.load(Ordering::SeqCst), 1);
        assert_eq!(counts.sub_hits.load(Ordering::SeqCst), 1);
        assert_eq!(counts.msg_hits.load(Ordering::SeqCst), 1);
        assert_eq!(counts.last_len.load(Ordering::SeqCst), 4);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn daemon_version_matches_component_json() {
        let comp_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("component.json");
        let raw = fs::read_to_string(&comp_path).expect("read daemon/component.json");
        let val: serde_json::Value =
            serde_json::from_str(&raw).expect("parse daemon/component.json");
        let expected = val["version"]
            .as_str()
            .expect("component.json top-level version string");
        assert_eq!(crate::DAEMON_VERSION, expected);
    }
}
