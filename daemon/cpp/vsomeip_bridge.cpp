// SPDX-License-Identifier: GPL-3.0-only
//
// vsomeip_bridge.cpp - Thin C++14 dumb byte pipe to BMW MGU's libvsomeip3.so.3.
//
// Design constraints:
//   - Zero DT_NEEDED on libvsomeip3 (runtime dlopen + dlsym only).
//   - Zero SOME/IP payload parsing or business logic.
//   - Never uses std::condition_variable timed waits (incompatible with MGU
//     CLOCK_MONOTONIC libstdc++).
//   - Supports a plain-C stand-in shared library (cluster_vsomeip_standin_get)
//     for macOS & Linux offline FFI integration tests.

#include "vsomeip_bridge.h"

#include <dlfcn.h>
#include <sys/types.h>

#include <array>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

#if defined(__linux__)
#if defined(CLUSTER_USE_EXTERNAL_VSOMEIP_HEADERS)
#include <vsomeip/vsomeip.hpp>
#else
// Minimal ABI-exact COVESA vsomeip 3.1.34 / 3.1.37.1 pure-virtual interfaces
// (vtable slots verified 1:1 against MGU /usr/lib/libvsomeip3.so.3.1.34).
namespace vsomeip_v3 {

typedef uint32_t message_t;
typedef uint16_t service_t;
typedef uint16_t method_t;
typedef uint16_t event_t;
typedef uint16_t instance_t;
typedef uint16_t eventgroup_t;
typedef uint8_t major_version_t;
typedef uint32_t minor_version_t;
typedef uint32_t request_t;
typedef uint16_t client_t;
typedef uint16_t session_t;
typedef uint32_t length_t;
typedef uint8_t protocol_version_t;
typedef uint8_t interface_version_t;
typedef uint8_t byte_t;
typedef uint16_t diagnosis_t;
typedef std::array<byte_t, 4> ipv4_address_t;
typedef std::array<byte_t, 16> ipv6_address_t;
typedef ::uid_t uid_t;
typedef ::uid_t gid_t;

const service_t ANY_SERVICE = 0xFFFF;
const instance_t ANY_INSTANCE = 0xFFFF;
const method_t ANY_METHOD = 0xFFFF;
const event_t ANY_EVENT = 0xFFFF;
const major_version_t ANY_MAJOR = 0xFF;
const minor_version_t ANY_MINOR = 0xFFFFFFFF;
const major_version_t DEFAULT_MAJOR = 0x00;
const minor_version_t DEFAULT_MINOR = 0x00000000;
const int VSOMEIP_ALL = -1;

enum class state_type_e : uint8_t { ST_REGISTERED = 0x0, ST_DEREGISTERED = 0x1 };
enum class message_type_e : uint8_t {
    MT_REQUEST = 0x00,
    MT_REQUEST_NO_RETURN = 0x01,
    MT_NOTIFICATION = 0x02,
    MT_RESPONSE = 0x80,
    MT_ERROR = 0x81,
    MT_UNKNOWN = 0xFF
};
enum class return_code_e : uint8_t { E_OK = 0x00, E_NOT_OK = 0x01, E_UNKNOWN = 0xFF };
enum class routing_state_e : uint8_t { RS_RUNNING = 0x00, RS_UNKNOWN = 0xFF };
enum class offer_type_e : uint8_t { OT_LOCAL = 0x00, OT_REMOTE = 0x01, OT_ALL = 0x02 };
enum class event_type_e : uint8_t {
    ET_EVENT = 0x00,
    ET_SELECTIVE_EVENT = 0x01,
    ET_FIELD = 0x02,
    ET_UNKNOWN = 0xFF
};
enum class security_mode_e : uint8_t { SM_OFF = 0x00, SM_ON = 0x01, SM_AUDIT = 0x02 };
enum class security_update_state_e : uint8_t { SU_SUCCESS = 0x00 };
enum class reliability_type_e : uint8_t {
    RT_RELIABLE = 0x01,
    RT_UNRELIABLE = 0x02,
    RT_BOTH = 0x03,
    RT_UNKNOWN = 0xFF
};

class serializer;
class deserializer;
class application;
class message;
class payload;
struct policy;

struct ip_address_t {
    union {
        ipv4_address_t v4_;
        ipv6_address_t v6_;
    } address_;
    bool is_v4_;
};
struct remote_info_t {
    ip_address_t ip_;
    std::uint16_t first_;
    std::uint16_t last_;
    bool is_range_;
    bool is_reliable_;
};

typedef std::function<void(state_type_e)> state_handler_t;
typedef std::function<void(const std::shared_ptr<message> &)> message_handler_t;
typedef std::function<void(service_t, instance_t, bool)> availability_handler_t;
typedef std::function<bool(client_t, uid_t, gid_t, bool)> subscription_handler_t;
typedef std::function<void(const service_t, const instance_t, const eventgroup_t,
                           const event_t, const uint16_t)> subscription_status_handler_t;
typedef std::function<void(client_t, uid_t, gid_t, bool, std::function<void(const bool)>)>
    async_subscription_handler_t;
typedef std::function<void(const std::vector<std::pair<service_t, instance_t>> &)>
    offered_services_handler_t;
typedef std::function<void()> watchdog_handler_t;
typedef std::function<bool(const std::shared_ptr<payload> &, const std::shared_ptr<payload> &)>
    epsilon_change_func_t;
typedef std::function<bool(const remote_info_t &)> sd_acceptance_handler_t;
typedef std::function<void(const ip_address_t &)> reboot_notification_handler_t;
typedef std::function<void()> routing_ready_handler_t;
typedef std::function<void(routing_state_e)> routing_state_handler_t;
typedef std::function<void(security_update_state_e)> security_update_handler_t;

class serializable {
public:
    virtual ~serializable() {}
    virtual bool serialize(serializer *_to) const = 0;
};

class deserializable {
public:
    virtual ~deserializable() {}
    virtual bool deserialize(deserializer *_from) = 0;
};

class payload : public serializable, public deserializable {
public:
    virtual ~payload() {}
    virtual bool operator==(const payload &_other) = 0;
    virtual byte_t *get_data() = 0;
    virtual const byte_t *get_data() const = 0;
    virtual void set_data(const byte_t *_data, length_t _length) = 0;
    virtual void set_data(const std::vector<byte_t> &_data) = 0;
    virtual length_t get_length() const = 0;
    virtual void set_capacity(length_t _length) = 0;
    virtual void set_data(std::vector<byte_t> &&_data) = 0;
};

class message_base : public serializable, public deserializable {
public:
    virtual ~message_base() {}
    virtual message_t get_message() const = 0;
    virtual void set_message(message_t _message) = 0;
    virtual service_t get_service() const = 0;
    virtual void set_service(service_t _service) = 0;
    virtual instance_t get_instance() const = 0;
    virtual void set_instance(instance_t _instance) = 0;
    virtual method_t get_method() const = 0;
    virtual void set_method(method_t _method) = 0;
    virtual length_t get_length() const = 0;
    virtual request_t get_request() const = 0;
    virtual client_t get_client() const = 0;
    virtual void set_client(client_t _client) = 0;
    virtual session_t get_session() const = 0;
    virtual void set_session(session_t _session) = 0;
    virtual protocol_version_t get_protocol_version() const = 0;
    virtual interface_version_t get_interface_version() const = 0;
    virtual void set_interface_version(interface_version_t _version) = 0;
    virtual message_type_e get_message_type() const = 0;
    virtual void set_message_type(message_type_e _type) = 0;
    virtual return_code_e get_return_code() const = 0;
    virtual void set_return_code(return_code_e _code) = 0;
    virtual bool is_reliable() const = 0;
    virtual void set_reliable(bool _is_reliable) = 0;
    virtual bool is_initial() const = 0;
    virtual void set_initial(bool _is_initial) = 0;
};

class message : virtual public message_base {
public:
    virtual ~message() {}
    virtual std::shared_ptr<payload> get_payload() const = 0;
    virtual void set_payload(std::shared_ptr<payload> _payload) = 0;
    virtual uint8_t get_check_result() const = 0;
    virtual void set_check_result(uint8_t _check_result) = 0;
    virtual bool is_valid_crc() const = 0;
    virtual uid_t get_uid() const = 0;
    virtual gid_t get_gid() const = 0;
};

class application {
public:
    typedef std::map<service_t, std::map<instance_t, std::map<major_version_t, minor_version_t>>>
        available_t;
    typedef std::map<remote_info_t, std::string> sd_acceptance_map_type_t;

    virtual ~application() {}
    virtual const std::string &get_name() const = 0;
    virtual client_t get_client() const = 0;
    virtual diagnosis_t get_diagnosis() const = 0;
    virtual bool init() = 0;
    virtual void start() = 0;
    virtual void stop() = 0;
    virtual void process(int _number = VSOMEIP_ALL) = 0;
    virtual security_mode_e get_security_mode() const = 0;
    virtual void offer_service(service_t, instance_t, major_version_t = DEFAULT_MAJOR,
                               minor_version_t = DEFAULT_MINOR) = 0;
    virtual void stop_offer_service(service_t, instance_t, major_version_t = DEFAULT_MAJOR,
                                    minor_version_t = DEFAULT_MINOR) = 0;
    virtual void offer_event(service_t, instance_t, event_t, const std::set<eventgroup_t> &,
                             event_type_e = event_type_e::ET_EVENT,
                             std::chrono::milliseconds = std::chrono::milliseconds::zero(),
                             bool = false, bool = true,
                             const epsilon_change_func_t & = nullptr,
                             reliability_type_e = reliability_type_e::RT_UNKNOWN) = 0;
    virtual void stop_offer_event(service_t, instance_t, event_t) = 0;
    virtual void request_service(service_t, instance_t, major_version_t = ANY_MAJOR,
                                 minor_version_t = ANY_MINOR) = 0;
    virtual void release_service(service_t, instance_t) = 0;
    virtual void request_event(service_t, instance_t, event_t, const std::set<eventgroup_t> &,
                               event_type_e = event_type_e::ET_EVENT,
                               reliability_type_e = reliability_type_e::RT_UNKNOWN) = 0;
    virtual void release_event(service_t, instance_t, event_t) = 0;
    virtual void subscribe(service_t, instance_t, eventgroup_t,
                           major_version_t = DEFAULT_MAJOR, event_t = ANY_EVENT) = 0;
    virtual void unsubscribe(service_t, instance_t, eventgroup_t) = 0;
    virtual bool is_available(service_t, instance_t, major_version_t = ANY_MAJOR,
                              minor_version_t = ANY_MINOR) const = 0;
    virtual bool are_available(available_t &, service_t = ANY_SERVICE,
                               instance_t = ANY_INSTANCE, major_version_t = ANY_MAJOR,
                               minor_version_t = ANY_MINOR) const = 0;
    virtual void send(std::shared_ptr<message>) = 0;
    virtual void notify(service_t, instance_t, event_t, std::shared_ptr<payload>,
                        bool = false) const = 0;
    virtual void notify_one(service_t, instance_t, event_t, std::shared_ptr<payload>,
                            client_t, bool = false) const = 0;
    virtual void register_state_handler(state_handler_t) = 0;
    virtual void unregister_state_handler() = 0;
    virtual void register_message_handler(service_t, instance_t, method_t, message_handler_t) = 0;
    virtual void unregister_message_handler(service_t, instance_t, method_t) = 0;
    virtual void register_availability_handler(service_t, instance_t, availability_handler_t,
                                               major_version_t = ANY_MAJOR,
                                               minor_version_t = ANY_MINOR) = 0;
    virtual void unregister_availability_handler(service_t, instance_t,
                                                 major_version_t = ANY_MAJOR,
                                                 minor_version_t = ANY_MINOR) = 0;
    virtual void register_subscription_handler(service_t, instance_t, eventgroup_t,
                                               subscription_handler_t) = 0;
    virtual void register_async_subscription_handler(service_t, instance_t, eventgroup_t,
                                                     async_subscription_handler_t) = 0;
    virtual void unregister_subscription_handler(service_t, instance_t, eventgroup_t) = 0;
    virtual void clear_all_handler() = 0;
    virtual bool is_routing() const = 0;
    virtual void set_routing_state(routing_state_e) = 0;
    virtual void unsubscribe(service_t, instance_t, eventgroup_t, event_t) = 0;
    virtual void register_subscription_status_handler(service_t, instance_t, eventgroup_t,
                                                      event_t, subscription_status_handler_t,
                                                      bool = false) = 0;
    virtual void unregister_subscription_status_handler(service_t, instance_t, eventgroup_t,
                                                        event_t) = 0;
    virtual void get_offered_services_async(offer_type_e, offered_services_handler_t) = 0;
    virtual void set_watchdog_handler(watchdog_handler_t, std::chrono::seconds) = 0;
    virtual void set_sd_acceptance_required(const remote_info_t &, const std::string &, bool) = 0;
    virtual void set_sd_acceptance_required(const sd_acceptance_map_type_t &, bool) = 0;
    virtual sd_acceptance_map_type_t get_sd_acceptance_required() = 0;
    virtual void register_sd_acceptance_handler(sd_acceptance_handler_t) = 0;
    virtual void register_reboot_notification_handler(reboot_notification_handler_t) = 0;
    virtual void register_routing_ready_handler(routing_ready_handler_t) = 0;
    virtual void register_routing_state_handler(routing_state_handler_t) = 0;
    virtual bool update_service_configuration(service_t, instance_t, std::uint16_t, bool, bool,
                                              bool) = 0;
    virtual void update_security_policy_configuration(uint32_t, uint32_t, std::shared_ptr<policy>,
                                                      std::shared_ptr<payload>,
                                                      security_update_handler_t) = 0;
    virtual void remove_security_policy_configuration(uint32_t, uint32_t,
                                                      security_update_handler_t) = 0;
};

class runtime {
public:
    virtual ~runtime() {}
    virtual std::shared_ptr<application> create_application(const std::string &_name = "") = 0;
    virtual std::shared_ptr<message> create_message(bool _reliable = false) const = 0;
    virtual std::shared_ptr<message> create_request(bool _reliable = false) const = 0;
    virtual std::shared_ptr<message> create_response(const std::shared_ptr<message> &) const = 0;
    virtual std::shared_ptr<message> create_notification(bool _reliable = false) const = 0;
    virtual std::shared_ptr<payload> create_payload() const = 0;
    virtual std::shared_ptr<payload> create_payload(const byte_t *, uint32_t) const = 0;
    virtual std::shared_ptr<payload> create_payload(const std::vector<byte_t> &) const = 0;
    virtual std::shared_ptr<application> get_application(const std::string &) const = 0;
    virtual void remove_application(const std::string &) = 0;
};

}  // namespace vsomeip_v3
#endif  // CLUSTER_USE_EXTERNAL_VSOMEIP_HEADERS
#endif  // __linux__

namespace {

const char kDefaultVsomeipLib[] = "libvsomeip3.so.3";
const char kEnvLibPath[] = "CLUSTER_VSOMEIP_LIB";

void set_err(char *buf, size_t len, const std::string &msg)
{
    if (!buf || len == 0)
        return;
    std::snprintf(buf, len, "%s", msg.c_str());
}

bool is_real_vsomeip_path(const std::string &path)
{
    return path.find("libvsomeip3.so") != std::string::npos;
}

#if defined(__linux__)
vsomeip_v3::event_type_e map_event_type(uint8_t ev_type)
{
    switch (ev_type) {
    case CLUSTER_VSOMEIP_EV_EVENT:
        return vsomeip_v3::event_type_e::ET_EVENT;
    case CLUSTER_VSOMEIP_EV_SELECTIVE:
        return vsomeip_v3::event_type_e::ET_SELECTIVE_EVENT;
    case CLUSTER_VSOMEIP_EV_FIELD:
        return vsomeip_v3::event_type_e::ET_FIELD;
    default:
        return vsomeip_v3::event_type_e::ET_UNKNOWN;
    }
}

vsomeip_v3::reliability_type_e map_reliability(uint8_t rel)
{
    switch (rel) {
    case CLUSTER_VSOMEIP_REL_UNRELIABLE:
        return vsomeip_v3::reliability_type_e::RT_UNRELIABLE;
    case CLUSTER_VSOMEIP_REL_RELIABLE:
        return vsomeip_v3::reliability_type_e::RT_RELIABLE;
    case CLUSTER_VSOMEIP_REL_BOTH:
        return vsomeip_v3::reliability_type_e::RT_BOTH;
    default:
        return vsomeip_v3::reliability_type_e::RT_UNKNOWN;
    }
}

// Guarded callback state shared with vsomeip dispatch lambdas so teardown can
// never race with an in-flight callback or dereference a freed client.
struct CallbackState {
    std::mutex mu;
    bool closed = false;
    cluster_vsomeip_callbacks_t cbs{};
};
#endif

}  // namespace

struct cluster_vsomeip_client {
    void *dl_handle = nullptr;
    bool close_dl_handle = false;

    const cluster_vsomeip_standin_api_t *standin_api = nullptr;
    void *standin_handle = nullptr;

#if defined(__linux__)
    std::string app_name;
    std::shared_ptr<vsomeip_v3::runtime> rt;
    std::shared_ptr<vsomeip_v3::application> app;
    std::shared_ptr<CallbackState> cb_state;
    std::thread dispatch_thread;
    std::mutex api_mu;
    std::map<std::pair<uint16_t, uint16_t>, std::pair<uint8_t, uint32_t>> svc_versions;
#endif
};

extern "C" {

cluster_vsomeip_client_t *cluster_vsomeip_open(
    const char *app_name,
    const char *lib_path_override,
    const cluster_vsomeip_callbacks_t *cbs,
    char *err_buf,
    size_t err_buf_len)
{
    if (!app_name || app_name[0] == '\0' || !cbs) {
        set_err(err_buf, err_buf_len, "invalid arguments to cluster_vsomeip_open");
        return nullptr;
    }

    std::string lib_path;
    if (lib_path_override && lib_path_override[0] != '\0') {
        lib_path = lib_path_override;
    } else if (const char *env_p = std::getenv(kEnvLibPath)) {
        if (env_p[0] != '\0')
            lib_path = env_p;
    }
    if (lib_path.empty())
        lib_path = kDefaultVsomeipLib;

    const int dl_flags = is_real_vsomeip_path(lib_path)
                             ? (RTLD_NOW | RTLD_GLOBAL)
                             : (RTLD_NOW | RTLD_LOCAL);
    void *lib = dlopen(lib_path.c_str(), dl_flags);
    if (!lib) {
        const char *e = dlerror();
        set_err(err_buf, err_buf_len,
                lib_path + " not loaded (" + (e ? e : "unknown dlopen error") + ")");
        return nullptr;
    }

    // 1. Stand-in C API path (used on macOS & Linux offline integration tests).
    using StandinGetFn = const cluster_vsomeip_standin_api_t *(*)();
    const StandinGetFn standin_get =
        reinterpret_cast<StandinGetFn>(dlsym(lib, "cluster_vsomeip_standin_get"));
    if (standin_get) {
        const cluster_vsomeip_standin_api_t *api = standin_get();
        if (!api || api->abi_version != CLUSTER_VSOMEIP_STANDIN_ABI_VERSION || !api->open ||
            !api->close) {
            dlclose(lib);
            set_err(err_buf, err_buf_len, lib_path + ": incompatible stand-in ABI");
            return nullptr;
        }
        void *handle = api->open(app_name, cbs, err_buf, err_buf_len);
        if (!handle) {
            dlclose(lib);
            return nullptr;
        }
        auto *client = new cluster_vsomeip_client();
        client->dl_handle = lib;
        client->close_dl_handle = true;
        client->standin_api = api;
        client->standin_handle = handle;
        return client;
    }

#if defined(__linux__)
    // 2. Real BMW MGU libvsomeip3.so.3 path via vsomeip_v3::runtime::get().
    using RuntimeGetFn = std::shared_ptr<vsomeip_v3::runtime> (*)();
    const RuntimeGetFn rt_get =
        reinterpret_cast<RuntimeGetFn>(dlsym(lib, "_ZN10vsomeip_v37runtime3getEv"));
    if (!rt_get) {
        dlclose(lib);
        set_err(err_buf, err_buf_len,
                lib_path + " does not export vsomeip_v3::runtime::get()");
        return nullptr;
    }

    std::shared_ptr<vsomeip_v3::runtime> rt = rt_get();
    if (!rt) {
        set_err(err_buf, err_buf_len, "vsomeip runtime::get() returned null");
        return nullptr;
    }

    const std::string name_str(app_name);
    std::shared_ptr<vsomeip_v3::application> app = rt->create_application(name_str);
    if (!app || !app->init()) {
        app.reset();
        rt->remove_application(name_str);
        set_err(err_buf, err_buf_len, "vsomeip application init() failed");
        return nullptr;
    }

    auto *client = new cluster_vsomeip_client();
    client->dl_handle = lib;
    client->close_dl_handle = false;  // Never dlclose live libvsomeip3.so.3.
    client->app_name = name_str;
    client->rt = rt;
    client->app = app;
    client->cb_state = std::make_shared<CallbackState>();
    client->cb_state->cbs = *cbs;
    client->dispatch_thread = std::thread([app]() { app->start(); });
    return client;
#else
    dlclose(lib);
    set_err(err_buf, err_buf_len,
            lib_path + ": real libvsomeip3 is only supported on Linux (stand-in symbol missing)");
    return nullptr;
#endif
}

void cluster_vsomeip_close(cluster_vsomeip_client_t *c)
{
    if (!c)
        return;

    if (c->standin_api) {
        if (c->standin_api->close && c->standin_handle)
            c->standin_api->close(c->standin_handle);
        c->standin_handle = nullptr;
        c->standin_api = nullptr;
        if (c->close_dl_handle && c->dl_handle)
            dlclose(c->dl_handle);
        delete c;
        return;
    }

#if defined(__linux__)
    if (c->cb_state) {
        std::lock_guard<std::mutex> lk(c->cb_state->mu);
        c->cb_state->closed = true;
        c->cb_state->cbs = cluster_vsomeip_callbacks_t{};
    }
    std::shared_ptr<vsomeip_v3::application> app;
    std::shared_ptr<vsomeip_v3::runtime> rt;
    std::string app_name;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        app.swap(c->app);
        rt.swap(c->rt);
        app_name.swap(c->app_name);
        c->svc_versions.clear();
    }
    if (app) {
        app->clear_all_handler();
        app->stop();
    }
    if (c->dispatch_thread.joinable())
        c->dispatch_thread.join();
    app.reset();
    if (rt && !app_name.empty())
        rt->remove_application(app_name);
    rt.reset();
#endif
    delete c;
}

int cluster_vsomeip_request_service(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint8_t major,
    uint32_t minor)
{
    if (!c)
        return -1;
    if (c->standin_api) {
        return c->standin_api->request_service
                   ? c->standin_api->request_service(c->standin_handle, svc, inst, major, minor)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    std::shared_ptr<CallbackState> st;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app || !c->cb_state)
            return -1;
        app = c->app;
        st = c->cb_state;
        c->svc_versions[std::make_pair(svc, inst)] = std::make_pair(major, minor);
    }
    // Call into vsomeip outside api_mu: vsomeip may synchronously invoke callbacks.
    app->register_availability_handler(
        svc, inst,
        [st](vsomeip_v3::service_t s, vsomeip_v3::instance_t i, bool avail) {
            std::lock_guard<std::mutex> cb_lk(st->mu);
            if (!st->closed && st->cbs.on_avail)
                st->cbs.on_avail(st->cbs.ctx, s, i, avail ? 1u : 0u);
        },
        major, minor);
    app->register_message_handler(
        svc, inst, vsomeip_v3::ANY_METHOD,
        [st](const std::shared_ptr<vsomeip_v3::message> &m) {
            if (!m)
                return;
            const std::shared_ptr<vsomeip_v3::payload> pl = m->get_payload();
            const uint8_t *ptr = pl ? pl->get_data() : nullptr;
            const size_t len = pl ? static_cast<size_t>(pl->get_length()) : 0u;
            std::lock_guard<std::mutex> cb_lk(st->mu);
            if (!st->closed && st->cbs.on_msg) {
                st->cbs.on_msg(
                    st->cbs.ctx,
                    m->get_service(),
                    m->get_instance(),
                    m->get_method(),
                    m->get_client(),
                    m->get_session(),
                    static_cast<uint8_t>(m->get_message_type()),
                    static_cast<uint8_t>(m->get_return_code()),
                    ptr,
                    len);
            }
        });
    app->request_service(svc, inst, major, minor);
    return 0;
#else
    (void)svc; (void)inst; (void)major; (void)minor;
    return -1;
#endif
}

int cluster_vsomeip_release_service(
    cluster_vsomeip_client_t *c, uint16_t svc, uint16_t inst)
{
    if (!c)
        return -1;
    if (c->standin_api) {
        return c->standin_api->release_service
                   ? c->standin_api->release_service(c->standin_handle, svc, inst)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    vsomeip_v3::major_version_t major = vsomeip_v3::ANY_MAJOR;
    vsomeip_v3::minor_version_t minor = vsomeip_v3::ANY_MINOR;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app)
            return -1;
        app = c->app;
        auto it = c->svc_versions.find(std::make_pair(svc, inst));
        if (it != c->svc_versions.end()) {
            major = it->second.first;
            minor = it->second.second;
            c->svc_versions.erase(it);
        }
    }
    app->unregister_availability_handler(svc, inst, major, minor);
    app->unregister_message_handler(svc, inst, vsomeip_v3::ANY_METHOD);
    app->release_service(svc, inst);
    return 0;
#else
    (void)svc; (void)inst;
    return -1;
#endif
}

int cluster_vsomeip_request_event(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t ev_id,
    uint16_t eg_id,
    uint8_t ev_type,
    uint8_t reliability)
{
    if (!c)
        return -1;
    if (c->standin_api) {
        return c->standin_api->request_event
                   ? c->standin_api->request_event(
                         c->standin_handle, svc, inst, ev_id, eg_id, ev_type, reliability)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app)
            return -1;
        app = c->app;
    }
    std::set<vsomeip_v3::eventgroup_t> groups;
    groups.insert(eg_id);
    app->request_event(svc, inst, ev_id, groups, map_event_type(ev_type),
                       map_reliability(reliability));
    return 0;
#else
    (void)svc; (void)inst; (void)ev_id; (void)eg_id; (void)ev_type; (void)reliability;
    return -1;
#endif
}

int cluster_vsomeip_release_event(
    cluster_vsomeip_client_t *c, uint16_t svc, uint16_t inst, uint16_t ev_id)
{
    if (!c)
        return -1;
    if (c->standin_api) {
        return c->standin_api->release_event
                   ? c->standin_api->release_event(c->standin_handle, svc, inst, ev_id)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app)
            return -1;
        app = c->app;
    }
    app->release_event(svc, inst, ev_id);
    return 0;
#else
    (void)svc; (void)inst; (void)ev_id;
    return -1;
#endif
}

int cluster_vsomeip_subscribe(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t eg_id,
    uint8_t major,
    uint16_t ev_id)
{
    if (!c)
        return -1;
    if (c->standin_api) {
        return c->standin_api->subscribe
                   ? c->standin_api->subscribe(c->standin_handle, svc, inst, eg_id, major, ev_id)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    std::shared_ptr<CallbackState> st;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app || !c->cb_state)
            return -1;
        app = c->app;
        st = c->cb_state;
    }
    bool has_status_cb = false;
    {
        std::lock_guard<std::mutex> cb_lk(st->mu);
        has_status_cb = !st->closed && (st->cbs.on_sub_status != nullptr);
    }
    if (has_status_cb) {
        app->register_subscription_status_handler(
            svc, inst, eg_id, ev_id,
            [st](const vsomeip_v3::service_t s, const vsomeip_v3::instance_t i,
                 const vsomeip_v3::eventgroup_t eg, const vsomeip_v3::event_t ev,
                 const uint16_t code) {
                std::lock_guard<std::mutex> cb_lk(st->mu);
                if (!st->closed && st->cbs.on_sub_status)
                    st->cbs.on_sub_status(st->cbs.ctx, s, i, eg, ev, code);
            },
            true);
    }
    app->subscribe(svc, inst, eg_id, major, ev_id);
    return 0;
#else
    (void)svc; (void)inst; (void)eg_id; (void)major; (void)ev_id;
    return -1;
#endif
}

int cluster_vsomeip_unsubscribe(
    cluster_vsomeip_client_t *c,
    uint16_t svc,
    uint16_t inst,
    uint16_t eg_id,
    uint16_t ev_id)
{
    if (!c)
        return -1;
    if (c->standin_api) {
        return c->standin_api->unsubscribe
                   ? c->standin_api->unsubscribe(c->standin_handle, svc, inst, eg_id, ev_id)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app)
            return -1;
        app = c->app;
    }
    app->unregister_subscription_status_handler(svc, inst, eg_id, ev_id);
    if (ev_id == CLUSTER_VSOMEIP_ANY_EVENT)
        app->unsubscribe(svc, inst, eg_id);
    else
        app->unsubscribe(svc, inst, eg_id, ev_id);
    return 0;
#else
    (void)svc; (void)inst; (void)eg_id; (void)ev_id;
    return -1;
#endif
}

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
    uint16_t *out_session_id)
{
    if (!c)
        return -1;
    if (len > 0 && !payload)
        return -1;
    if (c->standin_api) {
        return c->standin_api->send_request
                   ? c->standin_api->send_request(
                         c->standin_handle, svc, inst, method_id, major, reliable,
                         expect_reply, payload, len, out_session_id)
                   : -1;
    }

#if defined(__linux__)
    std::shared_ptr<vsomeip_v3::application> app;
    std::shared_ptr<vsomeip_v3::runtime> rt;
    {
        std::lock_guard<std::mutex> lk(c->api_mu);
        if (!c->app || !c->rt)
            return -1;
        app = c->app;
        rt = c->rt;
    }
    std::shared_ptr<vsomeip_v3::message> msg = rt->create_request(reliable != 0);
    if (!msg)
        return -1;
    msg->set_service(svc);
    msg->set_instance(inst);
    msg->set_method(method_id);
    msg->set_interface_version(major);
    msg->set_message_type(expect_reply != 0
                              ? vsomeip_v3::message_type_e::MT_REQUEST
                              : vsomeip_v3::message_type_e::MT_REQUEST_NO_RETURN);
    std::shared_ptr<vsomeip_v3::payload> pl =
        (payload && len > 0)
            ? rt->create_payload(payload, static_cast<vsomeip_v3::length_t>(len))
            : rt->create_payload();
    if (!pl)
        return -1;
    msg->set_payload(pl);
    app->send(msg);
    if (out_session_id)
        *out_session_id = msg->get_session();
    return 0;
#else
    (void)svc; (void)inst; (void)method_id; (void)major; (void)reliable;
    (void)expect_reply; (void)payload; (void)len; (void)out_session_id;
    return -1;
#endif
}

}  // extern "C"
