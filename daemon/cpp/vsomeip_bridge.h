/* SPDX-License-Identifier: GPL-3.0-only
 *
 * vsomeip_bridge.h - Plain C ABI dumb byte pipe to BMW MGU's libvsomeip3.so.3.
 *
 * Zero DT_NEEDED on libvsomeip3: the library is opened at runtime via dlopen()
 * and resolved through vsomeip_v3::runtime::get() (or a test stand-in library
 * exporting cluster_vsomeip_standin_get()).
 *
 * No SOME/IP payload parsing or business logic lives in this layer.
 */
#ifndef CLUSTER_VSOMEIP_BRIDGE_H
#define CLUSTER_VSOMEIP_BRIDGE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct cluster_vsomeip_client cluster_vsomeip_client_t;

/* Event type constants for cluster_vsomeip_request_event(). */
#define CLUSTER_VSOMEIP_EV_EVENT     ((uint8_t)0)
#define CLUSTER_VSOMEIP_EV_SELECTIVE ((uint8_t)1)
#define CLUSTER_VSOMEIP_EV_FIELD     ((uint8_t)2)
#define CLUSTER_VSOMEIP_EV_UNKNOWN   ((uint8_t)3)

/* Reliability constants for cluster_vsomeip_request_event(). */
#define CLUSTER_VSOMEIP_REL_UNKNOWN    ((uint8_t)0)
#define CLUSTER_VSOMEIP_REL_UNRELIABLE ((uint8_t)1)
#define CLUSTER_VSOMEIP_REL_RELIABLE   ((uint8_t)2)
#define CLUSTER_VSOMEIP_REL_BOTH       ((uint8_t)3)

/* Wildcard / sentinel values. */
#define CLUSTER_VSOMEIP_ANY_EVENT ((uint16_t)0xFFFFu)
#define CLUSTER_VSOMEIP_ANY_MAJOR ((uint8_t)0xFFu)
#define CLUSTER_VSOMEIP_ANY_MINOR ((uint32_t)0xFFFFFFFFu)

#define CLUSTER_VSOMEIP_STANDIN_ABI_VERSION ((uint32_t)1u)

typedef struct cluster_vsomeip_callbacks {
    void *ctx;
    void (*on_avail)(void *ctx, uint16_t svc, uint16_t inst, uint8_t avail);
    void (*on_msg)(
        void *ctx,
        uint16_t svc,
        uint16_t inst,
        uint16_t method_or_event_id,
        uint16_t client_id,
        uint16_t session_id,
        uint8_t msg_type,
        uint8_t return_code,
        const uint8_t *payload,
        size_t len
    );
    /* Optional (nullable): subscription status callback (err_code == 0 => OK). */
    void (*on_sub_status)(
        void *ctx,
        uint16_t svc,
        uint16_t inst,
        uint16_t eg_id,
        uint16_t ev_id,
        uint16_t err_code
    );
} cluster_vsomeip_callbacks_t;

/*
 * Host / Linux test stand-in interface.
 * A test shared library (.dylib / .so) loaded via lib_path_override or
 * CLUSTER_VSOMEIP_LIB may export:
 *   const cluster_vsomeip_standin_api_t *cluster_vsomeip_standin_get(void);
 * When present, vsomeip_bridge dispatches all calls through this table.
 */
typedef struct cluster_vsomeip_standin_api {
    uint32_t abi_version;
    void *(*open)(
        const char *app_name,
        const cluster_vsomeip_callbacks_t *cbs,
        char *err_buf,
        size_t err_buf_len
    );
    void (*close)(void *handle);
    int (*request_service)(
        void *handle, uint16_t svc, uint16_t inst, uint8_t major, uint32_t minor
    );
    int (*release_service)(void *handle, uint16_t svc, uint16_t inst);
    int (*request_event)(
        void *handle,
        uint16_t svc,
        uint16_t inst,
        uint16_t ev_id,
        uint16_t eg_id,
        uint8_t ev_type,
        uint8_t reliability
    );
    int (*release_event)(void *handle, uint16_t svc, uint16_t inst, uint16_t ev_id);
    int (*subscribe)(
        void *handle,
        uint16_t svc,
        uint16_t inst,
        uint16_t eg_id,
        uint8_t major,
        uint16_t ev_id
    );
    int (*unsubscribe)(
        void *handle, uint16_t svc, uint16_t inst, uint16_t eg_id, uint16_t ev_id
    );
    int (*send_request)(
        void *handle,
        uint16_t svc,
        uint16_t inst,
        uint16_t method_id,
        uint8_t major,
        uint8_t reliable,
        uint8_t expect_reply,
        const uint8_t *payload,
        size_t len,
        uint16_t *out_session_id
    );
} cluster_vsomeip_standin_api_t;

/* Open a vsomeip application via runtime dlopen. Returns NULL on error. */
cluster_vsomeip_client_t *cluster_vsomeip_open(
    const char *app_name,
    const char *lib_path_override,
    const cluster_vsomeip_callbacks_t *cbs,
    char *err_buf,
    size_t err_buf_len
);

/* Stop dispatch thread, release resources, and free the client handle. */
void cluster_vsomeip_close(cluster_vsomeip_client_t *c);

/* Request a SOME/IP service instance and register availability + ANY_METHOD handlers. */
int cluster_vsomeip_request_service(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint8_t major,
    uint32_t minor
);

/* Unregister handlers and release a previously requested service instance. */
int cluster_vsomeip_release_service(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst
);

/* Request an event or field belonging to eventgroup eg_id. */
int cluster_vsomeip_request_event(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t ev_id,
    uint16_t eg_id,
    uint8_t ev_type,
    uint8_t reliability
);

/* Release a previously requested event or field. */
int cluster_vsomeip_release_event(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t ev_id
);

/* Subscribe to an eventgroup (pass CLUSTER_VSOMEIP_ANY_EVENT for all events). */
int cluster_vsomeip_subscribe(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t eg_id,
    uint8_t major,
    uint16_t ev_id
);

/* Unsubscribe from an eventgroup (or a single event within it). */
int cluster_vsomeip_unsubscribe(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t eg_id,
    uint16_t ev_id
);

/* Send a SOME/IP request (field getter or method call) with raw payload bytes. */
int cluster_vsomeip_send_request(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t method_id,
    uint8_t major,
    uint8_t reliable,
    uint8_t expect_reply,
    const uint8_t *payload,
    size_t len,
    uint16_t *out_session_id
);

#ifdef __cplusplus
}
#endif

#endif /* CLUSTER_VSOMEIP_BRIDGE_H */
