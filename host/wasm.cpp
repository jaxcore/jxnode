#include "jxwasm/bridge.h"
#include <mach-o/dyld.h>
#include <cstdlib>
#include <memory>
#include <vector>

static JSValue allowCompile(JSContext *, JSValueConst, int, JSValueConst *) {
    return JS_TRUE;
}

extern "C" int jxnode_install_wasm(JSContext *ctx) {
    try {
        uint32_t size = 0;
        _NSGetExecutablePath(nullptr, &size);
        std::vector<char> path(size);
        if (_NSGetExecutablePath(path.data(), &size) != 0) {
            JS_ThrowInternalError(ctx, "Cannot locate the jxnode executable");
            return -1;
        }
        std::unique_ptr<char, decltype(&free)> resolved(realpath(path.data(), nullptr), free);
        if (!resolved) {
            JS_ThrowInternalError(ctx, "Cannot resolve the jxnode executable path");
            return -1;
        }
        std::string helper(resolved.get());
        helper.replace(helper.rfind('/') + 1, std::string::npos, "jxwasm-helper");
        return jxwasm_install(ctx, helper, [](JSContext *) {
            return std::chrono::steady_clock::time_point::max();
        }, allowCompile);
    } catch (const std::bad_alloc &) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
}
