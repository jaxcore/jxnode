#include "jxnode-file.h"
#include "file-quickjs.h"
#include "jaxcore_file_js.h"
#include "quickjs-libc.h"

static JSValue file_factory(JSContext *ctx) {
  JSValue module = JS_Eval(ctx, (const char *)qn_jaxcore_file_js,
                           qn_jaxcore_file_js_len, "jaxcore:file",
                           JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
  if (JS_IsException(module)) return module;

  JSValue done = js_std_await(ctx, JS_EvalFunction(ctx, JS_DupValue(ctx, module)));
  JSValue exports = JS_IsException(done) ? JS_EXCEPTION :
                    JS_GetModuleNamespace(ctx, JS_VALUE_GET_PTR(module));
  JS_FreeValue(ctx, done);
  JS_FreeValue(ctx, module);
  if (JS_IsException(exports)) return exports;
  JSValue factory = JS_GetPropertyStr(ctx, exports, "createFile");
  JS_FreeValue(ctx, exports);
  return factory;
}

static int install_api(JSContext *ctx, JSValueConst jaxcore, JSValue host) {
  if (JS_IsException(host)) return -1;
  JSValue factory = file_factory(ctx);
  JSValue session = JS_IsException(factory) ? JS_EXCEPTION :
                    JS_Call(ctx, factory, JS_UNDEFINED, 1, &host);
  JS_FreeValue(ctx, factory);
  JS_FreeValue(ctx, host);
  if (JS_IsException(session)) return -1;

  JSValue api = JS_GetPropertyStr(ctx, session, "api");
  JS_FreeValue(ctx, session);
  if (JS_IsException(api)) return -1;
  return JS_DefinePropertyValueStr(ctx, jaxcore, "file", api,
                                   JS_PROP_ENUMERABLE | JS_PROP_THROW);
}

int jxnode_install_file(JSContext *ctx, JSValueConst jaxcore, const char *root) {
  return install_api(ctx, jaxcore, jx_file_create_host(ctx, root));
}

int jxnode_install_host_file(JSContext *ctx, qjsnapi_host *host,
                             JSValueConst jaxcore, const char *root) {
  if (!host || qjsnapi_host_from_context(ctx) != host || !root) {
    JS_ThrowTypeError(ctx, "Expected a jxnode host and file root");
    return -1;
  }
  return jxnode_install_file(ctx, jaxcore, root);
}
