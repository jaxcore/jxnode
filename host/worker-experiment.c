/* One-shot ESM worker experiment. Runtime-local values stay on their owning thread.
 * The parent joins the worker before reading any result fields. */
#include "worker-experiment.h"
#include "buffer_js.h"
#include "quickjs-libc.h"
#include <stdlib.h>
#include <string.h>

typedef struct {
  uint16_t *chars;
  size_t length;
} worker_string;

typedef struct {
  uv_thread_t parent_thread, worker_thread;
  uv_async_t complete;
  JSContext *parent;
  JSValue callback;
  char *path, *source;
  size_t source_length;
  uint8_t *input;
  size_t input_length;
  JSValue input_owner; /* Parent-only reference keeps serialized SAB storage alive until join. */
  worker_string reply;
  char *error;
  int failed;
} experiment;

static uv_loop_t *parent_loop;
static spawn_dispatch_fn parent_dispatch;

static int copy_string(JSContext *ctx, JSValueConst value, worker_string *out) {
  size_t length;
  const uint16_t *p = JS_ToCStringLenUTF16(ctx, &length, value);
  if (!p) return -1;
  out->chars = malloc((length ? length : 1) * sizeof(*p));
  if (out->chars) {
    memcpy(out->chars, p, length * sizeof(*p));
    out->length = length;
  }
  JS_FreeCStringUTF16(ctx, p);
  if (out->chars) return 0;
  JS_ThrowOutOfMemory(ctx);
  return -1;
}

static JSValue post_message(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  experiment *w = JS_GetContextOpaque(ctx);
  if (argc != 1 || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "Expected one string message");
  if (w->reply.chars) return JS_ThrowTypeError(ctx, "Experiment supports one reply");
  return copy_string(ctx, argv[0], &w->reply) < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

static int init_worker_module(JSContext *ctx, JSModuleDef *m) {
  experiment *w = JS_GetContextOpaque(ctx);
  JSValue port = JS_NewObject(ctx);
  if (JS_IsException(port)) return -1;
  if (JS_SetPropertyStr(ctx, port, "postMessage", JS_NewCFunction(ctx, post_message, "postMessage", 1)) < 0) {
    JS_FreeValue(ctx, port);
    return -1;
  }
  if (JS_SetModuleExport(ctx, m, "parentPort", port) < 0 ||
      JS_SetModuleExport(ctx, m, "isMainThread", JS_FALSE) < 0 ||
      JS_SetModuleExport(ctx, m, "Worker", JS_UNDEFINED) < 0)
    return -1;
  JSValue data = JS_ReadObject(ctx, w->input, w->input_length, JS_READ_OBJ_SAB);
  return JS_IsException(data) ? -1 : JS_SetModuleExport(ctx, m, "workerData", data);
}

static JSValue execute_module(JSContext *ctx, experiment *w) {
  JSModuleDef *m = JS_NewCModule(ctx, "node:worker_threads", init_worker_module);
  if (!m || JS_AddModuleExport(ctx, m, "parentPort") < 0 ||
      JS_AddModuleExport(ctx, m, "isMainThread") < 0 || JS_AddModuleExport(ctx, m, "Worker") < 0 ||
      JS_AddModuleExport(ctx, m, "workerData") < 0) return JS_EXCEPTION;

  /* Reuse the host's Latin-1/base64 implementation without booting Node-API. */
  JSValue factory = JS_Eval(ctx, (const char *)qn_buffer_js, qn_buffer_js_len, "jx:buffer", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory)) return factory;
  JSValue tuple = JS_Call(ctx, factory, JS_UNDEFINED, 0, NULL);
  JS_FreeValue(ctx, factory);
  if (JS_IsException(tuple)) return tuple;
  JSValue buffer = JS_GetPropertyUint32(ctx, tuple, 0);
  JS_FreeValue(ctx, tuple);
  JSValue global = JS_GetGlobalObject(ctx);
  int rc = JS_SetPropertyStr(ctx, global, "Buffer", buffer);
  JS_FreeValue(ctx, global);
  if (rc < 0) return JS_EXCEPTION;
  const char helper[] = "globalThis.btoa = value => { const text = String(value);"
      "if (/[^\\x00-\\xff]/.test(text)) throw RangeError('Expected Latin-1');"
      "return Buffer.from(text, 'latin1').toString('base64'); };";
  JSValue setup = JS_Eval(ctx, helper, sizeof(helper)-1, "jx:worker-bootstrap", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(setup)) return setup;
  JS_FreeValue(ctx, setup);

  JSValue module = JS_Eval(ctx, w->source, w->source_length, w->path,
                           JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
  if (JS_IsException(module)) return module;
  JSValue meta = JS_GetImportMeta(ctx, JS_VALUE_GET_PTR(module));
  if (JS_IsException(meta) || JS_SetPropertyStr(ctx, meta, "filename", JS_NewString(ctx, w->path)) < 0) {
    JS_FreeValue(ctx, meta);
    JS_FreeValue(ctx, module);
    return JS_EXCEPTION;
  }
  JS_FreeValue(ctx, meta);
  return JS_EvalFunction(ctx, module);
}

static void record_error(JSContext *ctx, experiment *w, JSValue error) {
  w->failed = 1;
  const char *text = JS_ToCString(ctx, error);
  if (text) {
    w->error = strdup(text);
    JS_FreeCString(ctx, text);
  }
  JS_FreeValue(ctx, error);
}

static void run_worker(void *opaque) {
  experiment *w = opaque;
  uv_thread_t here = uv_thread_self();
  JSRuntime *rt = NULL;
  JSContext *ctx = NULL;
  if (uv_thread_equal(&here, &w->parent_thread)) {
    w->error = strdup("Worker ran on the parent thread");
    w->failed = 1;
  } else if (!(rt = JS_NewRuntime())) {
    w->failed = 1;
  } else {
    /* Install the same shared-buffer allocator as the parent before creating JS values. */
    js_std_init_handlers(rt);
    ctx = JS_NewContext(rt);
    if (!ctx) {
      w->failed = 1;
      goto cleanup;
    }
    JS_SetContextOpaque(ctx, w);
    JSValue result = execute_module(ctx, w);
    if (JS_IsException(result)) {
      record_error(ctx, w, JS_GetException(ctx));
    } else {
      JSContext *job_ctx;
      int rc;
      while ((rc = JS_ExecutePendingJob(rt, &job_ctx)) > 0) {}
      if (rc < 0) record_error(job_ctx, w, JS_GetException(job_ctx));
      else if (JS_PromiseState(ctx, result) == JS_PROMISE_REJECTED)
        record_error(ctx, w, JS_PromiseResult(ctx, result));
      else if (JS_PromiseState(ctx, result) == JS_PROMISE_PENDING) {
        w->failed = 1;
        w->error = strdup("Worker has a pending promise and no event loop");
      }
    }
    JS_FreeValue(ctx, result);
  }
cleanup:
  if (ctx) JS_FreeContext(ctx);
  if (rt) {
    js_std_free_handlers(rt);
    JS_FreeRuntime(rt);
  }
  uv_async_send(&w->complete);
}

static void release_worker(experiment *w) {
  JS_FreeValue(w->parent, w->callback);
  free(w->source);
  free(w->path);
  js_free(w->parent, w->input);
  JS_FreeValue(w->parent, w->input_owner);
  free(w->reply.chars);
  free(w->error);
  free(w);
}

static void on_close(uv_handle_t *handle) { release_worker(handle->data); }

static void on_complete(uv_async_t *async) {
  experiment *w = async->data;
  uv_thread_join(&w->worker_thread);
  JSContext *ctx = w->parent;
  JSValue args[] = {
    w->failed ? JS_NewString(ctx, w->error ? w->error : "Worker initialization failed") : JS_NULL,
    w->reply.chars ? JS_NewStringUTF16(ctx, w->reply.chars, w->reply.length) : JS_UNDEFINED
  };
  parent_dispatch(ctx, w->callback, 2, args);
  JS_FreeValue(ctx, args[0]);
  JS_FreeValue(ctx, args[1]);
  uv_close((uv_handle_t *)async, on_close);
}

static char *copy_utf8(JSContext *ctx, JSValueConst value, size_t *length) {
  const char *p = JS_ToCStringLen(ctx, length, value);
  if (!p) return NULL;
  char *copy = malloc(*length + 1);
  if (copy) memcpy(copy, p, *length + 1);
  else JS_ThrowOutOfMemory(ctx);
  JS_FreeCString(ctx, p);
  return copy;
}

static JSValue start_worker(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  if (argc != 4 || !JS_IsFunction(ctx, argv[3])) return JS_ThrowTypeError(ctx, "Invalid worker arguments");
  experiment *w = calloc(1, sizeof(*w));
  if (!w) return JS_ThrowOutOfMemory(ctx);
  w->parent = ctx;
  w->input_owner = JS_DupValue(ctx, argv[2]);
  w->callback = JS_DupValue(ctx, argv[3]);
  w->parent_thread = uv_thread_self();
  size_t path_length;
  w->path = copy_utf8(ctx, argv[0], &path_length);
  w->source = copy_utf8(ctx, argv[1], &w->source_length);
  if (w->path && w->source)
    w->input = JS_WriteObject(ctx, &w->input_length, argv[2], JS_WRITE_OBJ_SAB);
  if (!w->input) {
    release_worker(w);
    return JS_EXCEPTION;
  }
  int rc = uv_async_init(parent_loop, &w->complete, on_complete);
  if (rc < 0) { release_worker(w); return JS_ThrowInternalError(ctx, "%s", uv_strerror(rc)); }
  w->complete.data = w;
  rc = uv_thread_create(&w->worker_thread, run_worker, w);
  if (rc < 0) {
    uv_close((uv_handle_t *)&w->complete, on_close);
    return JS_ThrowInternalError(ctx, "%s", uv_strerror(rc));
  }
  return JS_UNDEFINED;
}

int worker_experiment_install(JSContext *ctx, JSValueConst natives, uv_loop_t *loop,
                              spawn_dispatch_fn dispatch) {
  parent_loop = loop;
  parent_dispatch = dispatch;
  return JS_SetPropertyStr(ctx, natives, "startWorker", JS_NewCFunction(ctx, start_worker, "startWorker", 4));
}
