// Local Linux benchmark only. Borrow the private input Buffer for one sync
// call. Measure serde decoding, encoding and the outgoing N-API copy separately.
#define NAPI_VERSION 8
#include <node_api.h>
#include <time.h>

extern uint32_t abi(void);
extern void *decode(const void *, size_t);
extern void *encode(void *);
extern size_t size(const void *);
extern void *address(void *);
extern void release(void *);

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

#define CHECK(call) do { if ((call) != napi_ok) { napi_throw_error(env, NULL, "NAPI"); return NULL; } } while (0)

static napi_value parse(napi_env env, napi_callback_info info) {
    size_t count = 1, len;
    napi_value input, output, result, number;
    void *data;
    CHECK(napi_get_cb_info(env, info, &count, &input, NULL, NULL));
    if (!count || napi_get_buffer_info(env, input, &data, &len) != napi_ok) {
        napi_throw_type_error(env, NULL, "Buffer required");
        return NULL;
    }
    double begin = now_ms();
    void *rows = decode(data, len);
    double parsed = now_ms();
    void *bytes = rows ? encode(rows) : NULL;
    if (!bytes) {
        napi_throw_error(env, NULL, "decode");
        return NULL;
    }
    double encoded = now_ms();
    napi_status status = napi_create_buffer_copy(env, size(bytes), address(bytes), NULL, &output);
    release(bytes);
    CHECK(status);
    CHECK(napi_create_object(env, &result));
    CHECK(napi_set_named_property(env, result, "output", output));
    CHECK(napi_create_double(env, parsed - begin, &number));
    CHECK(napi_set_named_property(env, result, "compute", number));
    CHECK(napi_create_double(env, encoded - parsed, &number));
    CHECK(napi_set_named_property(env, result, "encode", number));
    return result;
}

NAPI_MODULE_INIT() {
    napi_value fn, version;
    CHECK(napi_create_uint32(env, abi(), &version));
    CHECK(napi_set_named_property(env, exports, "abi", version));
    CHECK(napi_create_function(env, "parse", NAPI_AUTO_LENGTH, parse, NULL, &fn));
    CHECK(napi_set_named_property(env, exports, "parse", fn));
    return exports;
}
