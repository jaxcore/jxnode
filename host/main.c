/*
 * jxnode host executable.
 *
 *   jxnode [options] <script.js> [args...]
 *   jxnode [options] -e <code> [args...]
 *   jxnode [options] --lite-http-server [--port 3000] [directory]
 *
 * Options (Node.js names), also read from NODE_OPTIONS (where the options
 * only Node.js knows are ignored):
 *   -e, --eval <code>        run the code instead of a script
 *   -r, --require <module>   load the module first (repeatable)
 *   --expose-gc   accepted; gc() is always available
 *   --force-node-api-uncaught-exceptions-policy[=true|false],
 *   --no-force-node-api-uncaught-exceptions-policy
 *                 see qjsnapi_host_set_force_uncaught_exceptions_policy
 *
 * Runs the script as a CommonJS module (host/bootstrap.js): `require` loads
 * .js, .json and Node-API addons (.node), with Node.js resolution rules for
 * relative paths, directories and node_modules. Globals: `process` (subset),
 * `global`, `gc()`, `Buffer`, timers (setTimeout, setInterval, setImmediate,
 * queueMicrotask), plus the quickjs-libc helpers (console.log, print,
 * scriptArgs). Builtin modules: module, timers, timers/promises, buffer,
 * util, url, vm, child_process (host/spawn.c), events (minimal subsets, see
 * host/bootstrap.js).
 *
 * Event loop: the host's libuv loop (qjsnapi_host_get_loop), run with
 * uv_run until nothing referenced is left, then process 'beforeExit' (which
 * may schedule more work) and 'exit'. On the loop:
 *   g_timer  uv_timer_t armed by bootstrap.js for the earliest JS timer
 *            (natives.armTimer); referenced only while a referenced timer
 *            exists. Timers phase: due timers run one at a time.
 *   g_check  uv_check_t (unreferenced): runs the immediates queued before
 *            the check phase began, one at a time.
 *   g_idle   uv_idle_t, active while immediates are queued (referenced
 *            only for referenced ones): the poll phase does not block.
 *   plus the library's handles: queued Node-API finalizers, async work,
 *   thread-safe functions, and whatever addons add.
 * After every callback a checkpoint (host_checkpoint, also installed as
 * the library's checkpoint) runs the promise jobs, then reports unhandled
 * rejections (process 'unhandledRejection', else an uncaught exception:
 * Node.js default `--unhandled-rejections=throw`), until both are empty.
 * An uncaught exception goes to process 'uncaughtException' listeners or
 * prints the error and exits with code 1, as in Node.js.
 *
 * Exit: at the end of the script the host is destroyed (cleanup hooks,
 * finalizers, see qjsnapi_host_destroy). process.exit() and fatal
 * exceptions end the process at once instead, without that teardown, as
 * Node.js does.
 *
 * The executable exports every napi_* and uv_* symbol (see CMakeLists.txt):
 * addons built for Node.js resolve them from this process.
 */
#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <limits.h>
#include <time.h>
#include <unistd.h>
#endif

#include <uv.h>
#ifdef JXNODE_CURL
#include <curl/curl.h>
#endif
#ifdef JXNODE_ZLIB
#include <limits.h>
#include <zlib.h>
#endif

#if defined(__SANITIZE_ADDRESS__)
#define QN_LEAK_SANITIZER 1
#elif defined(__has_feature)
#if __has_feature(address_sanitizer)
#define QN_LEAK_SANITIZER 1
#endif
#endif
#ifndef QN_LEAK_SANITIZER
#define QN_LEAK_SANITIZER 0
#endif

#ifdef JXNODE_JAXCORE_FILE
#include "jxnode-file.h"
static const char *file_root;
#endif

#include "assert_js.h"
#include "format_js.h"
#include "hash_js.h"
#include "stream_js.h"
#include "platform_js.h"
#include "lite_http_server_js.h"
#include "path_js.h"
#include "bootstrap_js.h" /* generated: qn_bootstrap_js, qn_bootstrap_js_len */
#include "qjsnapi.h"
#include "spawn.h"
#include "worker-experiment.h"
#include "http-server.h"
#include "quickjs-libc.h"
#include "quickjs.h"

#ifdef JXNODE_WASM
int jxnode_install_wasm(JSContext *ctx);
#endif

#ifndef QJS_VERSION_STR
#define QJS_VERSION_STR "unknown"
#endif

static int g_exit_requested;
/* -e / --eval: the code to run instead of a script, or NULL. */
static const char *g_eval_code;
static bool g_lite_http_server;
/* -r / --require: modules loaded before the script (from the command line
 * and NODE_OPTIONS), in order. */
#define MAX_PRELOADS 16
static const char *g_preloads[MAX_PRELOADS];
static int g_preload_count;
static char *g_node_options_copy; /* storage of the NODE_OPTIONS tokens */

static int g_exit_code;
/* Object returned by bootstrap.js: runMain, emitExit, emitBeforeExit,
 * runDueTimer, immediateCount, runImmediate, fatalException,
 * unhandledRejection. */
static JSValue g_api;
static JSContext *g_ctx;
static uv_loop_t *g_loop;
static uv_timer_t g_timer;
static uv_check_t g_check;
static uv_idle_t g_idle;

/* ------------------------------------------------------------------------ */
/* File system helpers (UTF-8 paths on every platform)                      */
/* ------------------------------------------------------------------------ */

#ifdef _WIN32
static wchar_t *to_wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  wchar_t *w = n > 0 ? (wchar_t *)malloc((size_t)n * sizeof(wchar_t)) : NULL;
  if (w) MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  return w;
}

static char *from_wide(const wchar_t *w) {
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *s = n > 0 ? (char *)malloc((size_t)n) : NULL;
  if (s) WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
  return s;
}
#endif

/* 0: missing, 1: file, 2: directory */
static int path_kind(const char *path) {
#ifdef _WIN32
  wchar_t *w = to_wide(path);
  if (!w) return 0;
  DWORD attr = GetFileAttributesW(w);
  free(w);
  if (attr == INVALID_FILE_ATTRIBUTES) return 0;
  return (attr & FILE_ATTRIBUTE_DIRECTORY) ? 2 : 1;
#else
  struct stat st;
  if (stat(path, &st) != 0) return 0;
  return S_ISDIR(st.st_mode) ? 2 : 1;
#endif
}

static char *real_path(const char *path) {
#ifdef _WIN32
  wchar_t *w = to_wide(path);
  if (!w) return NULL;
  wchar_t full[32768];
  DWORD n = GetFullPathNameW(w, 32768, full, NULL);
  free(w);
  if (n == 0 || n >= 32768) return NULL;
  return from_wide(full);
#else
  return realpath(path, NULL);
#endif
}

static FILE *open_file(const char *path) {
#ifdef _WIN32
  wchar_t *w = to_wide(path);
  FILE *f = w ? _wfopen(w, L"rb") : NULL;
  free(w);
  return f;
#else
  return fopen(path, "rb");
#endif
}

static char *current_dir(void) {
#ifdef _WIN32
  wchar_t buf[32768];
  DWORD n = GetCurrentDirectoryW(32768, buf);
  return (n == 0 || n >= 32768) ? NULL : from_wide(buf);
#else
  char *buf = (char *)malloc(PATH_MAX);
  if (buf && !getcwd(buf, PATH_MAX)) {
    free(buf);
    buf = NULL;
  }
  return buf;
#endif
}

/* ------------------------------------------------------------------------ */
/* Natives exposed to host/bootstrap.js                                     */
/* ------------------------------------------------------------------------ */

static const char *arg_string(JSContext *ctx, int argc, JSValueConst *argv,
                              int i, size_t *len) {
  if (i >= argc || !JS_IsString(argv[i])) {
    JS_ThrowTypeError(ctx, "argument %d must be a string", i);
    return NULL;
  }
  return JS_ToCStringLen(ctx, len, argv[i]);
}

static JSValue throw_errno(JSContext *ctx, const char *op, const char *path,
                           int err) {
  const char *code = err == ENOENT ? "ENOENT" : err == EACCES ? "EACCES" : "EIO";
  JSValue e = JS_NewError(ctx);
  if (JS_IsException(e)) return e;
  char msg[1024];
  snprintf(msg, sizeof(msg), "%s: %s, %s '%s'", code, strerror(err), op, path);
  JS_DefinePropertyValueStr(ctx, e, "message", JS_NewString(ctx, msg),
                            JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, code));
  JS_SetPropertyStr(ctx, e, "path", JS_NewString(ctx, path));
  return JS_Throw(ctx, e);
}

static JSValue native_access(JSContext *ctx, JSValueConst this_val, int argc,
                             JSValueConst *argv) {
  int32_t mode;
  if (JS_ToInt32(ctx, &mode, argv[1])) return JS_EXCEPTION;
  const char *path = JS_ToCString(ctx, argv[0]);
  if (!path) return JS_EXCEPTION;
  uv_fs_t req;
  int r = uv_fs_access(NULL, &req, path, mode, NULL);
  uv_fs_req_cleanup(&req);
  JSValue result = r < 0 ? throw_errno(ctx, "access", path, -r) : JS_UNDEFINED;
  JS_FreeCString(ctx, path);
  return result;
}

static JSValue native_error_name(JSContext *ctx, JSValueConst this_val, int argc,
                                 JSValueConst *argv) {
  int32_t code;
  if (JS_ToInt32(ctx, &code, argv[0])) return JS_EXCEPTION;
  return JS_NewString(ctx, uv_err_name(code));
}

typedef struct {
  uv_fs_t request;
  JSContext *ctx;
  JSValue callback;
} fs_callback_work;

static void dispatch_callback(JSContext *ctx, JSValueConst fn, int argc,
                              JSValueConst *argv);
static void handle_uncaught(JSContext *ctx, JSValue exc);

static fs_callback_work *new_fs_callback_work(JSContext *ctx, JSValueConst callback) {
  fs_callback_work *work = calloc(1, sizeof(*work));
  if (work) {
    work->ctx = JS_DupContext(ctx);
    work->callback = JS_DupValue(ctx, callback);
    work->request.data = work;
  }
  return work;
}

static void free_fs_callback_work(fs_callback_work *work) {
  uv_fs_req_cleanup(&work->request);
  JS_FreeValue(work->ctx, work->callback);
  JS_FreeContext(work->ctx);
  free(work);
}

static void after_fs_callback(uv_fs_t *request) {
  fs_callback_work *work = request->data;
  JSValueConst status = JS_NewInt32(work->ctx, (int32_t)request->result);
  dispatch_callback(work->ctx, work->callback, 1, &status);
  free_fs_callback_work(work);
}

static const char *get_fs_path(JSContext *ctx, JSValueConst value, char **copy) {
  *copy = NULL;
  if (JS_IsString(value)) return JS_ToCString(ctx, value);
  size_t size;
  const uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, value);
  if (!bytes) return NULL;
  *copy = malloc(size + 1);
  if (!*copy) {
    JS_ThrowOutOfMemory(ctx);
    return NULL;
  }
  memcpy(*copy, bytes, size);
  (*copy)[size] = '\0';
  return *copy;
}

static void free_fs_path(JSContext *ctx, const char *path, char *copy) {
  if (copy) free(copy);
  else JS_FreeCString(ctx, path);
}

static JSValue native_rename(JSContext *ctx, JSValueConst self, int argc,
                             JSValueConst *argv) {
  (void)self;
  (void)argc;
  char *source_copy, *destination_copy;
  const char *source = get_fs_path(ctx, argv[0], &source_copy);
  if (!source) return JS_EXCEPTION;
  const char *destination = get_fs_path(ctx, argv[1], &destination_copy);
  if (!destination) {
    free_fs_path(ctx, source, source_copy);
    return JS_EXCEPTION;
  }
  fs_callback_work *work = new_fs_callback_work(ctx, argv[2]);
  int status = UV_ENOMEM;
  if (work) {
    status = uv_fs_rename(g_loop, &work->request, source, destination, after_fs_callback);
    if (status < 0) free_fs_callback_work(work);
  }
  free_fs_path(ctx, source, source_copy);
  free_fs_path(ctx, destination, destination_copy);
  return JS_NewInt32(ctx, status);
}

enum path_operation { PATH_LSTAT, PATH_SCANDIR, PATH_UNLINK, PATH_RMDIR };

static JSValue scandir_names(JSContext *ctx, uv_fs_t *request, int *status) {
  JSValue names = JS_NewArray(ctx);
  if (JS_IsException(names)) return names;
  uv_dirent_t entry;
  uint32_t index = 0;
  int next;
  while ((next = uv_fs_scandir_next(request, &entry)) == 0) {
    JSValue name = JS_NewArrayBufferCopy(ctx, (const uint8_t *)entry.name, strlen(entry.name));
    if (JS_IsException(name) || JS_SetPropertyUint32(ctx, names, index++, name) < 0) {
      JS_FreeValue(ctx, names);
      return JS_EXCEPTION;
    }
  }
  if (next != UV_EOF) *status = next;
  return names;
}

static void after_path_operation(uv_fs_t *request) {
  fs_callback_work *work = request->data;
  JSContext *ctx = work->ctx;
  if (!g_exit_requested) {
    int status = (int)request->result;
    JSValue data = JS_UNDEFINED;
    if (status >= 0 && request->fs_type == UV_FS_LSTAT)
      data = JS_NewBool(ctx, S_ISDIR(request->statbuf.st_mode));
    else if (status >= 0 && request->fs_type == UV_FS_SCANDIR)
      data = scandir_names(ctx, request, &status);
    if (JS_IsException(data)) {
      handle_uncaught(ctx, JS_GetException(ctx));
    } else {
      JSValueConst args[] = {JS_NewInt32(ctx, status), data};
      dispatch_callback(ctx, work->callback, 2, args);
      JS_FreeValue(ctx, data);
    }
  }
  free_fs_callback_work(work);
}

static JSValue native_path_operation(JSContext *ctx, JSValueConst self, int argc,
                                      JSValueConst *argv) {
  (void)self;
  (void)argc;
  int32_t operation;
  if (JS_ToInt32(ctx, &operation, argv[1]) < 0) return JS_EXCEPTION;
  char *copy;
  const char *path = get_fs_path(ctx, argv[0], &copy);
  if (!path) return JS_EXCEPTION;
  fs_callback_work *work = new_fs_callback_work(ctx, argv[2]);
  if (!work) {
    free_fs_path(ctx, path, copy);
    return JS_ThrowOutOfMemory(ctx);
  }
  uv_fs_t *request = &work->request;
  int status;
  switch (operation) {
    case PATH_LSTAT: status = uv_fs_lstat(g_loop, request, path, after_path_operation); break;
    case PATH_SCANDIR: status = uv_fs_scandir(g_loop, request, path, 0, after_path_operation); break;
    case PATH_UNLINK: status = uv_fs_unlink(g_loop, request, path, after_path_operation); break;
    case PATH_RMDIR: status = uv_fs_rmdir(g_loop, request, path, after_path_operation); break;
    default: status = UV_EINVAL; break;
  }
  free_fs_path(ctx, path, copy);
  if (status < 0) free_fs_callback_work(work);
  return JS_NewInt32(ctx, status);
}

static JSValue native_open_fd(JSContext *ctx, JSValueConst self, int argc,
                               JSValueConst *argv) {
  (void)self;
  int32_t flags, mode;
  if (JS_ToInt32(ctx, &flags, argv[1]) || JS_ToInt32(ctx, &mode, argv[2]))
    return JS_EXCEPTION;
  char *copy;
  const char *path = get_fs_path(ctx, argv[0], &copy);
  if (!path) return JS_EXCEPTION;
  int status;
  if (argc >= 4) {
    fs_callback_work *work = new_fs_callback_work(ctx, argv[3]);
    if (!work) {
      status = UV_ENOMEM;
    } else {
      status = uv_fs_open(g_loop, &work->request, path, flags, mode, after_fs_callback);
      if (status < 0) free_fs_callback_work(work);
    }
  } else {
    uv_fs_t request;
    status = uv_fs_open(NULL, &request, path, flags, mode, NULL);
    uv_fs_req_cleanup(&request);
  }
  free_fs_path(ctx, path, copy);
  return JS_NewInt32(ctx, status);
}

static JSValue native_close_fd(JSContext *ctx, JSValueConst self, int argc,
                                JSValueConst *argv) {
  (void)self;
  int32_t fd;
  if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
  if (argc >= 2) {
    fs_callback_work *work = new_fs_callback_work(ctx, argv[1]);
    if (!work) return JS_NewInt32(ctx, UV_ENOMEM);
    int status = uv_fs_close(g_loop, &work->request, fd, after_fs_callback);
    if (status < 0) free_fs_callback_work(work);
    return JS_NewInt32(ctx, status);
  }
  uv_fs_t request;
  int status = uv_fs_close(NULL, &request, fd, NULL);
  uv_fs_req_cleanup(&request);
  return JS_NewInt32(ctx, status);
}

static JSValue native_read_fd(JSContext *ctx, JSValueConst self, int argc,
                               JSValueConst *argv) {
  (void)self;
  (void)argc;
  int32_t fd;
  int64_t position;
  uint64_t offset, length;
  if (JS_ToInt32(ctx, &fd, argv[0]) < 0 ||
      JS_ToIndex(ctx, &offset, argv[2]) < 0 ||
      JS_ToIndex(ctx, &length, argv[3]) < 0 ||
      JS_ToInt64Ext(ctx, &position, argv[4]) < 0)
    return JS_EXCEPTION;
  size_t capacity;
  uint8_t *data = JS_GetArrayBuffer(ctx, &capacity, argv[1]);
  if (!data) return JS_EXCEPTION;
  if (offset > capacity || length > capacity - offset || length > INT_MAX)
    return JS_ThrowRangeError(ctx, "Invalid read buffer range");

  uv_buf_t buffer = uv_buf_init((char *)data + offset, (unsigned int)length);
  uv_fs_t request;
  int status = uv_fs_read(NULL, &request, fd, &buffer, 1, position, NULL);
  uv_fs_req_cleanup(&request);
  return JS_NewInt32(ctx, status);
}

/* The libuv operation owns its buffer until the callback, independent of GC. */
typedef struct {
  fs_callback_work work;
  char bytes[];
} read_chunk_work;

static void after_read_chunk(uv_fs_t *req) {
  read_chunk_work *chunk = req->data;
  JSContext *ctx = chunk->work.ctx;
  JSValue bytes = JS_UNDEFINED;
  int result = (int)req->result;
  if (result > 0) {
    bytes = JS_NewArrayBufferCopy(ctx, (const uint8_t *)chunk->bytes, result);
    if (JS_IsException(bytes)) {
      JS_FreeValue(ctx, JS_GetException(ctx));
      result = UV_ENOMEM;
      bytes = JS_UNDEFINED;
    }
  }
  JSValue args[] = { JS_NewInt32(ctx, result), bytes };
  dispatch_callback(ctx, chunk->work.callback, 2, args);
  JS_FreeValue(ctx, bytes);
  free_fs_callback_work(&chunk->work);
}

static JSValue native_read_chunk(JSContext *ctx, JSValueConst self, int argc,
                                 JSValueConst *argv) {
  int32_t fd;
  if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
  uint32_t length = 65536;
  if (argc > 2 && JS_ToUint32(ctx, &length, argv[2])) return JS_EXCEPTION;
  if (!length || length > 65536) return JS_ThrowRangeError(ctx, "Invalid read chunk size");
  read_chunk_work *chunk = calloc(1, sizeof(*chunk) + length);
  if (!chunk) return JS_NewInt32(ctx, UV_ENOMEM);
  chunk->work.ctx = JS_DupContext(ctx);
  chunk->work.callback = JS_DupValue(ctx, argv[1]);
  chunk->work.request.data = chunk;
  uv_buf_t buf = uv_buf_init(chunk->bytes, length);
  int status = uv_fs_read(g_loop, &chunk->work.request, fd, &buf, 1, -1, after_read_chunk);
  if (status < 0) free_fs_callback_work(&chunk->work);
  return JS_NewInt32(ctx, status);
}

/* Copy each bounded write so user mutation or buffer detachment cannot race libuv. */
static JSValue native_write_chunk(JSContext *ctx, JSValueConst self, int argc,
                                  JSValueConst *argv) {
  int32_t fd;
  uint64_t offset, length;
  if (JS_ToInt32(ctx, &fd, argv[0]) || JS_ToIndex(ctx, &offset, argv[2]) ||
      JS_ToIndex(ctx, &length, argv[3])) return JS_EXCEPTION;
  size_t size;
  const uint8_t *data = JS_GetArrayBuffer(ctx, &size, argv[1]);
  if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
  if (offset > size || length > size - offset || length > 65536)
    return JS_ThrowRangeError(ctx, "Invalid write chunk range");
  fs_callback_work *work = calloc(1, sizeof(*work) + (size_t)length);
  if (!work) return JS_NewInt32(ctx, UV_ENOMEM);
  work->ctx = JS_DupContext(ctx);
  work->callback = JS_DupValue(ctx, argv[4]);
  work->request.data = work;
  char *bytes = (char *)(work + 1);
  if (length) memcpy(bytes, data + offset, length);
  uv_buf_t buf = uv_buf_init(bytes, (unsigned)length);
  int status = uv_fs_write(g_loop, &work->request, fd, &buf, 1, -1, after_fs_callback);
  if (status < 0) free_fs_callback_work(work);
  return JS_NewInt32(ctx, status);
}

static JSValue native_hostname(JSContext *ctx, JSValueConst self, int argc,
                                 JSValueConst *argv) {
  (void)self;
  (void)argc;
  (void)argv;
  char hostname[UV_MAXHOSTNAMESIZE];
  size_t length = sizeof(hostname);
  int status = uv_os_gethostname(hostname, &length);
  return status < 0 ? JS_NewInt32(ctx, status) : JS_NewStringLen(ctx, hostname, length);
}

static JSValue native_stat(JSContext *ctx, JSValueConst this_val, int argc,
                           JSValueConst *argv) {
  (void)this_val;
  const char *path = arg_string(ctx, argc, argv, 0, NULL);
  if (!path) return JS_EXCEPTION;
  int kind = path_kind(path);
  JS_FreeCString(ctx, path);
  return JS_NewInt32(ctx, kind);
}

static JSValue native_statfs(JSContext *ctx, JSValueConst self, int argc,
                             JSValueConst *argv) {
  (void)self;
  (void)argc;
  char *copy;
  const char *path = get_fs_path(ctx, argv[0], &copy);
  if (!path) return JS_EXCEPTION;
  uv_fs_t request;
  int status = uv_fs_statfs(NULL, &request, path, NULL);
  free_fs_path(ctx, path, copy);
  JSValue result;
  if (status < 0) {
    result = JS_NewInt32(ctx, status);
  } else {
    const uv_statfs_t *stats = request.ptr;
    const char *fields[] = {"type", "bsize", "blocks", "bfree", "bavail", "files", "ffree"};
    const uint64_t values[] = {stats->f_type, stats->f_bsize, stats->f_blocks,
      stats->f_bfree, stats->f_bavail, stats->f_files, stats->f_ffree};
    bool bigint = JS_ToBool(ctx, argv[1]);
    result = JS_NewObject(ctx);
    if (!JS_IsException(result)) {
      for (size_t i = 0; i < sizeof(values) / sizeof(values[0]); i++) {
        JSValue value = bigint ? JS_NewBigUint64(ctx, values[i]) : JS_NewFloat64(ctx, (double)values[i]);
        if (JS_SetPropertyStr(ctx, result, fields[i], value) < 0) {
          JS_FreeValue(ctx, result);
          result = JS_EXCEPTION;
          break;
        }
      }
    }
  }
  uv_fs_req_cleanup(&request);
  return result;
}

static JSValue native_realpath(JSContext *ctx, JSValueConst this_val, int argc,
                               JSValueConst *argv) {
  (void)this_val;
  const char *path = arg_string(ctx, argc, argv, 0, NULL);
  if (!path) return JS_EXCEPTION;
  char *real = real_path(path);
  JS_FreeCString(ctx, path);
  if (!real) return JS_NULL;
  JSValue r = JS_NewString(ctx, real);
  free(real);
  return r;
}

static JSValue native_read_file(JSContext *ctx, JSValueConst this_val, int argc,
                                JSValueConst *argv) {
  (void)this_val;
  const char *path = arg_string(ctx, argc, argv, 0, NULL);
  if (!path) return JS_EXCEPTION;
  FILE *f = open_file(path);
  if (!f) {
    JSValue e = throw_errno(ctx, "open", path, errno);
    JS_FreeCString(ctx, path);
    return e;
  }
  char *buf = NULL;
  size_t len = 0, cap = 0;
  for (;;) {
    if (len == cap) {
      cap = cap ? cap * 2 : 65536;
      char *n = (char *)realloc(buf, cap);
      if (!n) {
        free(buf);
        fclose(f);
        JS_FreeCString(ctx, path);
        return JS_ThrowOutOfMemory(ctx);
      }
      buf = n;
    }
    size_t r = fread(buf + len, 1, cap - len, f);
    len += r;
    if (r == 0) break;
  }
  int failed = ferror(f);
  fclose(f);
  if (failed) {
    free(buf);
    JSValue e = throw_errno(ctx, "read", path, EIO);
    JS_FreeCString(ctx, path);
    return e;
  }
  JS_FreeCString(ctx, path);
  /* Skip a UTF-8 BOM, as Node.js does for modules. */
  size_t off = (len >= 3 && (unsigned char)buf[0] == 0xEF &&
                (unsigned char)buf[1] == 0xBB && (unsigned char)buf[2] == 0xBF)
                   ? 3
                   : 0;
  JSValue s = JS_NewStringLen(ctx, buf + off, len - off);
  free(buf);
  return s;
}

static JSValue native_compile(JSContext *ctx, JSValueConst this_val, int argc,
                              JSValueConst *argv) {
  (void)this_val;
  size_t len;
  const char *src = arg_string(ctx, argc, argv, 0, &len);
  if (!src) return JS_EXCEPTION;
  const char *filename = arg_string(ctx, argc, argv, 1, NULL);
  if (!filename) {
    JS_FreeCString(ctx, src);
    return JS_EXCEPTION;
  }
  JSValue r = JS_Eval(ctx, src, len, filename, JS_EVAL_TYPE_GLOBAL);
  JS_FreeCString(ctx, filename);
  JS_FreeCString(ctx, src);
  return r;
}

/* A QuickJS function retains its realm. Calling this evaluator from the
 * parent runs JS_Eval against the child's globals and intrinsics. */
static JSValue native_realm_eval(JSContext *ctx, JSValueConst this_val,
                                 int argc, JSValueConst *argv) {
  JSContext *realm = JS_NewContext(JS_GetRuntime(ctx));
  if (!realm) return JS_ThrowOutOfMemory(ctx);
  JSValue eval = JS_NewCFunction(realm, native_compile, "evaluate", 2);
  JS_FreeContext(realm);
  return eval;
}

static JSValue native_load_addon(JSContext *ctx, JSValueConst this_val,
                                 int argc, JSValueConst *argv) {
  (void)this_val;
  const char *path = arg_string(ctx, argc, argv, 0, NULL);
  if (!path) return JS_EXCEPTION;
  JSValue exports;
  int r = qjsnapi_load_addon(qjsnapi_host_from_context(ctx), path, &exports);
  JS_FreeCString(ctx, path);
  return r < 0 ? JS_EXCEPTION : exports;
}

static JSValue native_cwd(JSContext *ctx, JSValueConst this_val, int argc,
                          JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  (void)argv;
  char *dir = current_dir();
  if (!dir) return JS_ThrowInternalError(ctx, "cannot read the current directory");
  JSValue r = JS_NewString(ctx, dir);
  free(dir);
  return r;
}

/* process.exit(): unwinds the JS stack with an uncatchable exception. */
static JSValue native_exit(JSContext *ctx, JSValueConst this_val, int argc,
                           JSValueConst *argv) {
  (void)this_val;
  int32_t code = 0;
  if (argc > 0) JS_ToInt32(ctx, &code, argv[0]);
  g_exit_requested = 1;
  g_exit_code = code;
  if (g_loop) uv_stop(g_loop);
  JS_ThrowInternalError(ctx, "process.exit(%d)", (int)code);
  JSValue error = JS_GetException(ctx);
  JS_SetUncatchableError(ctx, error);
  return JS_Throw(ctx, error);
}

/* global.gc(). Two passes: QuickJS drops the WeakMap entries of dead keys
 * before collecting cycles, so a target that died in a cycle is only seen as
 * dead (and its Node-API finalizer queued) by the second pass. */
static JSValue js_gc(JSContext *ctx, JSValueConst this_val, int argc,
                     JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  (void)argv;
  /* V8's gc() collects the targets of weak handles at once. */
  qjsnapi_host_clear_kept_objects(qjsnapi_host_from_context(ctx));
  JS_RunGC(JS_GetRuntime(ctx));
  JS_RunGC(JS_GetRuntime(ctx));
  return JS_UNDEFINED;
}

static JSValue native_write_stderr(JSContext *ctx, JSValueConst this_val,
                                   int argc, JSValueConst *argv) {
  (void)this_val;
  size_t len;
  const char *s = argc > 0 ? JS_ToCStringLen(ctx, &len, argv[0]) : NULL;
  if (!s) return JS_EXCEPTION;
  fwrite(s, 1, len, stderr);
  fflush(stderr);
  JS_FreeCString(ctx, s);
  return JS_UNDEFINED;
}

/* vm.runInNewContext(code): evaluates `code` in a new context (realm) of the
 * same runtime and returns the completion value. The context lives as long
 * as the functions and objects created in it. */
static JSValue native_run_in_new_context(JSContext *ctx, JSValueConst this_val,
                                         int argc, JSValueConst *argv) {
  (void)this_val;
  size_t len;
  const char *code = arg_string(ctx, argc, argv, 0, &len);
  if (!code) return JS_EXCEPTION;
  JSContext *realm = JS_NewContext(JS_GetRuntime(ctx));
  if (!realm) {
    JS_FreeCString(ctx, code);
    return JS_ThrowOutOfMemory(ctx);
  }
  JSValue r = JS_Eval(realm, code, len, "evalmachine.<anonymous>",
                      JS_EVAL_TYPE_GLOBAL);
  JS_FreeCString(ctx, code);
  if (JS_IsException(r)) r = JS_Throw(ctx, JS_GetException(realm));
  JS_FreeContext(realm);
  return r;
}

static void on_timer(uv_timer_t *handle);
static void on_idle(uv_idle_t *handle) { (void)handle; }

/* natives.armTimer(delayMs, referenced): delayMs < 0 stops the timer. */
static JSValue native_arm_timer(JSContext *ctx, JSValueConst this_val,
                                int argc, JSValueConst *argv) {
  (void)this_val;
  double delay = -1;
  if (argc > 0) JS_ToFloat64(ctx, &delay, argv[0]);
  bool refed = argc > 1 && JS_ToBool(ctx, argv[1]) > 0;
  if (delay < 0) {
    uv_timer_stop(&g_timer);
  } else {
    if (delay > 2147483647.0) delay = 2147483647.0;
    uv_timer_start(&g_timer, on_timer, (uint64_t)delay, 0);
  }
  if (refed)
    uv_ref((uv_handle_t *)&g_timer);
  else
    uv_unref((uv_handle_t *)&g_timer);
  return JS_UNDEFINED;
}

/* natives.armImmediate(pending, referenced) */
static JSValue native_arm_immediate(JSContext *ctx, JSValueConst this_val,
                                    int argc, JSValueConst *argv) {
  (void)this_val;
  bool pending = argc > 0 && JS_ToBool(ctx, argv[0]) > 0;
  bool refed = argc > 1 && JS_ToBool(ctx, argv[1]) > 0;
  if (pending) {
    uv_idle_start(&g_idle, on_idle);
    if (refed)
      uv_ref((uv_handle_t *)&g_idle);
    else
      uv_unref((uv_handle_t *)&g_idle);
  } else {
    uv_idle_stop(&g_idle);
  }
  return JS_UNDEFINED;
}

static const char *platform_name(void) {
#if defined(_WIN32)
  return "win32";
#elif defined(__APPLE__)
  return "darwin";
#elif defined(__FreeBSD__)
  return "freebsd";
#else
  return "linux";
#endif
}

static int set_fn(JSContext *ctx, JSValueConst obj, const char *name,
                  JSCFunction *fn, int length) {
  return JS_SetPropertyStr(ctx, obj, name, JS_NewCFunction(ctx, fn, name, length));
}

static void host_checkpoint(qjsnapi_host *host, JSContext *ctx, void *opaque);

/* An I/O completion is a macrotask of its own. */
static void dispatch_callback(JSContext *ctx, JSValueConst fn, int argc,
                              JSValueConst *argv) {
  if (g_exit_requested) return;
  JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, argc, argv);
  if (JS_IsException(r))
    handle_uncaught(ctx, JS_GetException(ctx));
  else
    JS_FreeValue(ctx, r);
  host_checkpoint(NULL, ctx, NULL);
}

#ifdef JXNODE_CURL
typedef struct {
  unsigned char *data;
  size_t len, capacity;
} http_bytes;

typedef struct {
  uv_work_t request;
  JSContext *ctx;
  JSValue callback;
  char *url;
  struct curl_slist *headers;
  http_bytes response_headers, response_body;
  CURLcode error;
  long status;
  bool secure;
} http_get;

static size_t receive_http_bytes(char *data, size_t size, size_t count, void *opaque) {
  http_bytes *bytes = opaque;
  if (size && count > SIZE_MAX / size) return 0;
  size_t len = size * count;
  if (!len || len > SIZE_MAX - bytes->len) return 0;
  size_t needed = bytes->len + len;
  if (needed > bytes->capacity) {
    size_t capacity = bytes->capacity > SIZE_MAX / 2 ? needed : 2 * bytes->capacity;
    if (capacity < needed) capacity = needed;
    unsigned char *next = realloc(bytes->data, capacity);
    if (!next) return 0;
    bytes->data = next;
    bytes->capacity = capacity;
  }
  memcpy(bytes->data + bytes->len, data, len);
  bytes->len = needed;
  return len;
}

static void perform_http_get(uv_work_t *request) {
  http_get *work = request->data;
  CURL *curl = curl_easy_init();
  if (!curl) {
    work->error = CURLE_FAILED_INIT;
    return;
  }
#if LIBCURL_VERSION_NUM >= 0x075500
  work->error = curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR,
                                work->secure ? "https" : "http");
#else
  work->error = curl_easy_setopt(curl, CURLOPT_PROTOCOLS,
                                work->secure ? CURLPROTO_HTTPS : CURLPROTO_HTTP);
#endif
  if (!work->error) {
    curl_easy_setopt(curl, CURLOPT_URL, work->url);
    curl_easy_setopt(curl, CURLOPT_HTTP_VERSION, CURL_HTTP_VERSION_1_1);
    curl_easy_setopt(curl, CURLOPT_PROXY, "");
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, work->headers);
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, receive_http_bytes);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &work->response_headers);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, receive_http_bytes);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &work->response_body);
    work->error = curl_easy_perform(curl);
    if (!work->error)
      work->error = curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &work->status);
  }
  curl_easy_cleanup(curl);
}

static void free_http_get(http_get *work) {
  JS_FreeValue(work->ctx, work->callback);
  JS_FreeContext(work->ctx);
  curl_slist_free_all(work->headers);
  free(work->response_headers.data);
  free(work->response_body.data);
  free(work->url);
  free(work);
}

static void after_http_get(uv_work_t *request, int status) {
  http_get *work = request->data;
  JSContext *ctx = work->ctx;
  if (!g_exit_requested) {
    const char *message = status < 0 ? uv_strerror(status) :
                          work->error ? curl_easy_strerror(work->error) : NULL;
    const char *code = status < 0 ? uv_err_name(status) :
                       work->error == CURLE_COULDNT_RESOLVE_HOST ? "ENOTFOUND" :
                       work->error == CURLE_COULDNT_CONNECT ? "ECONNREFUSED" :
                       work->error == CURLE_PEER_FAILED_VERIFICATION ?
                         "ERR_TLS_CERTIFICATE_VERIFICATION_FAILED" :
                       work->error == CURLE_OPERATION_TIMEDOUT ? "ETIMEDOUT" : "EIO";
    uint8_t empty = 0;
    JSValue args[] = {
      message ? JS_NewString(ctx, message) : JS_NULL,
      message ? JS_NewString(ctx, code) : JS_NewInt32(ctx, (int)work->status),
      message ? JS_UNDEFINED : JS_NewArrayBufferCopy(ctx,
        work->response_headers.data ? work->response_headers.data : &empty, work->response_headers.len),
      message ? JS_UNDEFINED : JS_NewArrayBufferCopy(ctx,
        work->response_body.data ? work->response_body.data : &empty, work->response_body.len)
    };
    if (JS_HasException(ctx))
      handle_uncaught(ctx, JS_GetException(ctx));
    else
      dispatch_callback(ctx, work->callback, 4, args);
    for (unsigned i = 0; i < 4; i++) JS_FreeValue(ctx, args[i]);
  }
  free_http_get(work);
}

static JSValue native_http_get(JSContext *ctx, JSValueConst self, int argc,
                               JSValueConst *argv) {
  (void)self;
  if (argc < 4 || !JS_IsFunction(ctx, argv[3]))
    return JS_ThrowTypeError(ctx, "Expected an HTTP response callback");
  static bool initialized;
  if (!initialized) {
    if (curl_global_init(CURL_GLOBAL_DEFAULT))
      return JS_ThrowInternalError(ctx, "Cannot initialize libcurl");
    initialized = true;
  }
  const char *url = arg_string(ctx, argc, argv, 0, NULL);
  if (!url) return JS_EXCEPTION;
  http_get *work = calloc(1, sizeof(*work));
  if (work) work->url = strdup(url);
  JS_FreeCString(ctx, url);
  if (!work || !work->url) {
    free(work);
    return JS_ThrowOutOfMemory(ctx);
  }
  work->ctx = JS_DupContext(ctx);
  work->callback = JS_DupValue(ctx, argv[3]);
  work->secure = JS_ToBool(ctx, argv[2]) > 0;
  work->request.data = work;
  uint32_t header_count;
  JSValue length = JS_GetPropertyStr(ctx, argv[1], "length");
  int rc = JS_IsException(length) ? -1 : JS_ToUint32(ctx, &header_count, length);
  JS_FreeValue(ctx, length);
  if (rc < 0) goto fail;
  for (uint32_t i = 0; i < header_count; i++) {
    JSValue header = JS_GetPropertyUint32(ctx, argv[1], i);
    const char *line = JS_IsException(header) ? NULL : JS_ToCString(ctx, header);
    JS_FreeValue(ctx, header);
    if (!line) goto fail;
    struct curl_slist *next = curl_slist_append(work->headers, line);
    JS_FreeCString(ctx, line);
    if (!next) {
      JS_ThrowOutOfMemory(ctx);
      goto fail;
    }
    work->headers = next;
  }
  rc = uv_queue_work(g_loop, &work->request, perform_http_get, after_http_get);
  if (rc < 0) free_http_get(work);
  return JS_NewInt32(ctx, rc);
fail:
  free_http_get(work);
  return JS_EXCEPTION;
}
#endif

typedef struct {
  uv_getaddrinfo_t request;
  JSContext *ctx;
  JSValue callback;
} dns_lookup;

static JSValue lookup_addresses(JSContext *ctx, const struct addrinfo *results) {
  JSValue addresses = JS_NewArray(ctx);
  if (JS_IsException(addresses)) return addresses;
  unsigned index = 0;
  for (const struct addrinfo *entry = results; entry; entry = entry->ai_next) {
    char address[64];
    int family;
    int rc;
    if (entry->ai_family == AF_INET) {
      family = 4;
      rc = uv_ip4_name((const struct sockaddr_in *)entry->ai_addr, address,
                       sizeof(address));
    } else if (entry->ai_family == AF_INET6) {
      family = 6;
      rc = uv_ip6_name((const struct sockaddr_in6 *)entry->ai_addr, address,
                       sizeof(address));
    } else {
      continue;
    }
    if (rc < 0) continue;
    JSValue item = JS_NewObject(ctx);
    if (JS_IsException(item)) goto fail;
    if (JS_SetPropertyStr(ctx, item, "address", JS_NewString(ctx, address)) < 0 ||
        JS_SetPropertyStr(ctx, item, "family", JS_NewInt32(ctx, family)) < 0) {
      JS_FreeValue(ctx, item);
      goto fail;
    }
    if (JS_SetPropertyUint32(ctx, addresses, index++, item) < 0) goto fail;
  }
  return addresses;
fail:
  JS_FreeValue(ctx, addresses);
  return JS_EXCEPTION;
}

static void after_lookup(uv_getaddrinfo_t *request, int status,
                         struct addrinfo *results) {
  dns_lookup *lookup = request->data;
  JSContext *ctx = lookup->ctx;
  if (!g_exit_requested) {
    JSValue addresses = status == 0 ? lookup_addresses(ctx, results) : JS_UNDEFINED;
    if (JS_IsException(addresses)) {
      handle_uncaught(ctx, JS_GetException(ctx));
    } else {
      JSValueConst args[] = {JS_NewInt32(ctx, status), addresses};
      dispatch_callback(ctx, lookup->callback, 2, args);
      JS_FreeValue(ctx, addresses);
    }
  }
  if (results) uv_freeaddrinfo(results);
  JS_FreeValue(ctx, lookup->callback);
  JS_FreeContext(ctx);
  free(lookup);
}

static JSValue native_lookup(JSContext *ctx, JSValueConst self, int argc,
                             JSValueConst *argv) {
  (void)self;
  int32_t family, flags;
  if (argc < 4 || !JS_IsFunction(ctx, argv[3]))
    return JS_ThrowTypeError(ctx, "Expected a DNS lookup callback");
  if (JS_ToInt32(ctx, &family, argv[1]) < 0 ||
      JS_ToInt32(ctx, &flags, argv[2]) < 0)
    return JS_EXCEPTION;
  const char *name = arg_string(ctx, argc, argv, 0, NULL);
  if (!name) return JS_EXCEPTION;
  dns_lookup *lookup = calloc(1, sizeof(*lookup));
  if (!lookup) {
    JS_FreeCString(ctx, name);
    return JS_ThrowOutOfMemory(ctx);
  }
  lookup->ctx = JS_DupContext(ctx);
  lookup->callback = JS_DupValue(ctx, argv[3]);
  lookup->request.data = lookup;
  struct addrinfo hints = {0};
  hints.ai_family = family == 4 ? AF_INET : family == 6 ? AF_INET6 : AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_flags = flags;
  int rc = uv_getaddrinfo(g_loop, &lookup->request, after_lookup, name, NULL,
                          &hints);
  JS_FreeCString(ctx, name);
  if (rc < 0) {
    JS_FreeValue(ctx, lookup->callback);
    JS_FreeContext(lookup->ctx);
    free(lookup);
  }
  return JS_NewInt32(ctx, rc);
}

static JSValue native_ip_family(JSContext *ctx, JSValueConst self, int argc,
                                JSValueConst *argv) {
  (void)self;
  const char *name = arg_string(ctx, argc, argv, 0, NULL);
  if (!name) return JS_EXCEPTION;
  struct in_addr ipv4;
  struct in6_addr ipv6;
  int family = uv_inet_pton(AF_INET, name, &ipv4) == 0 ? 4 :
               uv_inet_pton(AF_INET6, name, &ipv6) == 0 ? 6 : 0;
  JS_FreeCString(ctx, name);
  return JS_NewInt32(ctx, family);
}

static JSValue native_canonical_ip(JSContext *ctx, JSValueConst self, int argc,
                                   JSValueConst *argv) {
  (void)self;
  size_t length;
  const char *name = arg_string(ctx, argc, argv, 0, &length);
  if (!name) return JS_EXCEPTION;
  if (memchr(name, '\0', length)) {
    JS_FreeCString(ctx, name);
    return JS_NULL;
  }
  struct in_addr ipv4;
  struct in6_addr ipv6;
  char address[64];
  int rc = UV_EINVAL;
  if (uv_inet_pton(AF_INET, name, &ipv4) == 0)
    rc = uv_inet_ntop(AF_INET, &ipv4, address, sizeof(address));
  else if (uv_inet_pton(AF_INET6, name, &ipv6) == 0)
    rc = uv_inet_ntop(AF_INET6, &ipv6, address, sizeof(address));
  JS_FreeCString(ctx, name);
  return rc == 0 ? JS_NewString(ctx, address) : JS_NULL;
}

#ifdef JXNODE_ZLIB
static JSClassID gzip_stream_id;

static void release_gzip_stream(JSValueConst handle) {
  z_stream *stream = JS_GetOpaque(handle, gzip_stream_id);
  if (stream) {
    deflateEnd(stream);
    free(stream);
    JS_SetOpaque(handle, NULL);
  }
}

static void finalize_gzip_stream(JSRuntime *rt, JSValueConst handle) {
  release_gzip_stream(handle);
}

static JSValue native_gzip_open(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  int32_t level;
  if (JS_ToInt32(ctx, &level, argv[0])) return JS_EXCEPTION;
  JSRuntime *rt = JS_GetRuntime(ctx);
  if (!gzip_stream_id) JS_NewClassID(rt, &gzip_stream_id);
  if (!JS_IsRegisteredClass(rt, gzip_stream_id)) {
    const JSClassDef cls = { .class_name = "Gzip", .finalizer = finalize_gzip_stream };
    if (JS_NewClass(rt, gzip_stream_id, &cls) < 0) return JS_ThrowOutOfMemory(ctx);
  }
  JSValue handle = JS_NewObjectClass(ctx, gzip_stream_id);
  if (JS_IsException(handle)) return handle;
  z_stream *stream = calloc(1, sizeof(*stream));
  if (!stream || deflateInit2(stream, level, Z_DEFLATED, MAX_WBITS + 16, 8, Z_DEFAULT_STRATEGY) != Z_OK) {
    free(stream);
    JS_FreeValue(ctx, handle);
    return JS_ThrowInternalError(ctx, "Could not initialize gzip stream");
  }
  JS_SetOpaque(handle, stream);
  return handle;
}

static JSValue native_gzip_close(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  release_gzip_stream(argv[0]);
  return JS_UNDEFINED;
}

static JSValue native_gzip_step(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  z_stream *stream = JS_GetOpaque2(ctx, argv[0], gzip_stream_id);
  if (!stream) return JS_EXCEPTION;
  size_t size;
  uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, argv[1]);
  if (!bytes && JS_HasException(ctx)) return JS_EXCEPTION;
  uint64_t offset, length;
  if (JS_ToIndex(ctx, &offset, argv[2]) || JS_ToIndex(ctx, &length, argv[3])) return JS_EXCEPTION;
  if (offset > size || length > size - offset || length > UINT_MAX) return JS_ThrowRangeError(ctx, "Invalid gzip chunk");
  const int flush = JS_ToBool(ctx, argv[4]) ? Z_FINISH : Z_NO_FLUSH;
  JSValue chunks = JS_NewArray(ctx);
  if (JS_IsException(chunks)) return chunks;
  stream->next_in = length ? bytes + offset : Z_NULL;
  stream->avail_in = (uInt)length;
  uint32_t index = 0;
  do {
    uint8_t out[16384];
    stream->next_out = out;
    stream->avail_out = sizeof(out);
    int status = deflate(stream, flush);
    size_t n = sizeof(out) - stream->avail_out;
    if (status == Z_BUF_ERROR && !stream->avail_in && flush == Z_NO_FLUSH) break;
    if (status != Z_OK && status != Z_STREAM_END) {
      JS_FreeValue(ctx, chunks);
      return JS_ThrowInternalError(ctx, "gzip compression failed (%d)", status);
    }
    if (n) {
      JSValue chunk = JS_NewArrayBufferCopy(ctx, out, n);
      if (JS_IsException(chunk) || JS_DefinePropertyValueUint32(ctx, chunks, index++, chunk, JS_PROP_C_W_E) < 0) {
        JS_FreeValue(ctx, chunks);
        return JS_EXCEPTION;
      }
    }
    if (status == Z_STREAM_END) break;
  } while (stream->avail_in || !stream->avail_out || flush == Z_FINISH);
  return chunks;
}

typedef struct {
  uv_work_t request;
  JSContext *ctx;
  JSValue callback;
  unsigned char *input, *output;
  unsigned int input_len, output_len;
  int level, status;
} gzip_work;

static void compress_gzip(uv_work_t *request) {
  gzip_work *work = request->data;
  z_stream stream = {0};
  int rc = deflateInit2(&stream, work->level, Z_DEFLATED, MAX_WBITS + 16, 8,
                        Z_DEFAULT_STRATEGY);
  if (rc != Z_OK) {
    work->status = rc == Z_MEM_ERROR ? UV_ENOMEM : UV_EIO;
    return;
  }
  uLong bound = deflateBound(&stream, work->input_len);
  if (bound > UINT_MAX || bound < work->input_len) {
    work->status = UV_E2BIG;
  } else if (!(work->output = malloc((size_t)bound))) {
    work->status = UV_ENOMEM;
  } else {
    stream.next_in = work->input;
    stream.avail_in = work->input_len;
    stream.next_out = work->output;
    stream.avail_out = (unsigned int)bound;
    rc = deflate(&stream, Z_FINISH);
    if (rc == Z_STREAM_END)
      work->output_len = (unsigned int)stream.total_out;
    else
      work->status = rc == Z_MEM_ERROR ? UV_ENOMEM : UV_EIO;
  }
  deflateEnd(&stream);
}

static void free_gzip(gzip_work *work) {
  JS_FreeValue(work->ctx, work->callback);
  JS_FreeContext(work->ctx);
  free(work->input);
  free(work->output);
  free(work);
}

static void after_gzip(uv_work_t *request, int status) {
  gzip_work *work = request->data;
  JSContext *ctx = work->ctx;
  if (!g_exit_requested) {
    if (status == 0) status = work->status;
    JSValue output = status < 0 ? JS_UNDEFINED :
                     JS_NewArrayBufferCopy(ctx, work->output, work->output_len);
    if (JS_IsException(output)) {
      handle_uncaught(ctx, JS_GetException(ctx));
    } else {
      JSValueConst args[] = {JS_NewInt32(ctx, status), output};
      dispatch_callback(ctx, work->callback, 2, args);
      JS_FreeValue(ctx, output);
    }
  }
  free_gzip(work);
}

static JSValue native_gzip(JSContext *ctx, JSValueConst self, int argc,
                           JSValueConst *argv) {
  (void)self;
  if (argc < 5 || !JS_IsFunction(ctx, argv[4]))
    return JS_ThrowTypeError(ctx, "Expected a gzip callback");
  uint64_t offset, len;
  int32_t level;
  if (JS_ToIndex(ctx, &offset, argv[1]) < 0 ||
      JS_ToIndex(ctx, &len, argv[2]) < 0 ||
      JS_ToInt32(ctx, &level, argv[3]) < 0)
    return JS_EXCEPTION;
  size_t buffer_len;
  const uint8_t *bytes = JS_GetArrayBuffer(ctx, &buffer_len, argv[0]);
  if (!bytes && JS_HasException(ctx)) return JS_EXCEPTION;
  if (offset > buffer_len || len > buffer_len - offset || len > UINT_MAX)
    return JS_ThrowRangeError(ctx, "Invalid gzip input range");
  gzip_work *work = calloc(1, sizeof(*work));
  if (!work) return JS_ThrowOutOfMemory(ctx);
  if (len) {
    work->input = malloc((size_t)len);
    if (!work->input) {
      free(work);
      return JS_ThrowOutOfMemory(ctx);
    }
    memcpy(work->input, bytes + (size_t)offset, (size_t)len);
  }
  work->input_len = (unsigned int)len;
  work->level = level;
  work->ctx = JS_DupContext(ctx);
  work->callback = JS_DupValue(ctx, argv[4]);
  work->request.data = work;
  int rc = uv_queue_work(g_loop, &work->request, compress_gzip, after_gzip);
  if (rc < 0) free_gzip(work);
  return JS_NewInt32(ctx, rc);
}
#endif

typedef struct {
  uv_random_t request;
  JSContext *ctx;
  JSValue buffer;
  JSValue callback;
} random_work;

static void free_random_work(random_work *work) {
  JS_FreeValue(work->ctx, work->buffer);
  JS_FreeValue(work->ctx, work->callback);
  JS_FreeContext(work->ctx);
  free(work);
}

static void after_random(uv_random_t *request, int status, void *buffer, size_t length) {
  (void)buffer;
  (void)length;
  random_work *work = request->data;
  if (!g_exit_requested) {
    JSValueConst arg = JS_NewInt32(work->ctx, status);
    dispatch_callback(work->ctx, work->callback, 1, &arg);
  }
  free_random_work(work);
}

static JSValue native_random_bytes(JSContext *ctx, JSValueConst self, int argc,
                                   JSValueConst *argv) {
  (void)self;
  size_t size;
  uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, argv[0]);
  if (!bytes && JS_HasException(ctx)) return JS_EXCEPTION;
  if (argc < 2) return JS_NewInt32(ctx, uv_random(NULL, NULL, bytes, size, 0, NULL));

  random_work *work = calloc(1, sizeof(*work));
  if (!work) return JS_ThrowOutOfMemory(ctx);
  // The ArrayBuffer stays private to randomBytes until libuv completes.
  work->ctx = JS_DupContext(ctx);
  work->buffer = JS_DupValue(ctx, argv[0]);
  work->callback = JS_DupValue(ctx, argv[1]);
  work->request.data = work;
  int rc = uv_random(g_loop, &work->request, bytes, size, 0, after_random);
  if (rc < 0) free_random_work(work);
  return JS_NewInt32(ctx, rc);
}

#if defined(__APPLE__)
#include <crt_externs.h>
static char **host_environ(void) { return *_NSGetEnviron(); }
#elif defined(_WIN32)
static char **host_environ(void) { return _environ; }
#else
extern char **environ;
static char **host_environ(void) { return environ; }
#endif

#ifndef _WIN32
static uv_poll_t stdin_poll;
static bool stdin_initialized;
static JSValue stdin_callback;

static void stdin_ready(uv_poll_t *handle, int status, int events) {
  JSValue arg = JS_NewInt32(g_ctx, status);
  JSValue callback = JS_DupValue(g_ctx, stdin_callback);
  dispatch_callback(g_ctx, callback, 1, &arg);
  JS_FreeValue(g_ctx, callback);
  JS_FreeValue(g_ctx, arg);
}

static JSValue watch_stdin(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  if (!argc || (!JS_IsNull(argv[0]) && !JS_IsFunction(ctx, argv[0])))
    return JS_ThrowTypeError(ctx, "Expected a callback or null");
  if (!stdin_initialized) {
    if (JS_IsNull(argv[0])) return JS_UNDEFINED;
    int rc = uv_poll_init(g_loop, &stdin_poll, STDIN_FILENO);
    if (rc < 0) return JS_ThrowInternalError(ctx, "%s", uv_strerror(rc));
    stdin_initialized = true;
    stdin_callback = JS_UNDEFINED;
  }
  int rc = JS_IsNull(argv[0]) ? uv_poll_stop(&stdin_poll) :
           uv_poll_start(&stdin_poll, UV_READABLE, stdin_ready);
  if (rc < 0) return JS_ThrowInternalError(ctx, "%s", uv_strerror(rc));
  JS_FreeValue(ctx, stdin_callback);
  stdin_callback = JS_DupValue(ctx, argv[0]);
  return JS_UNDEFINED;
}
#endif

static JSValue call_module_api(JSContext *ctx, const char *method,
                               const char *name, const char *parent) {
  JSValue fn = JS_GetPropertyStr(ctx, g_api, method);
  JSValue args[2] = {JS_NewString(ctx, name),
                     parent ? JS_NewString(ctx, parent) : JS_UNDEFINED};
  JSValue result = JS_EXCEPTION;
  if (!JS_IsException(fn) && !JS_IsException(args[0]) &&
      !JS_IsException(args[1]))
    result = JS_Call(ctx, fn, JS_UNDEFINED, parent ? 2 : 1, args);
  JS_FreeValue(ctx, args[1]);
  JS_FreeValue(ctx, args[0]);
  JS_FreeValue(ctx, fn);
  return result;
}

static char *normalize_module(JSContext *ctx, const char *parent,
                              const char *name, void *opaque) {
  (void)opaque;
  JSValue resolved = call_module_api(ctx, "resolveESModule", name, parent);
  if (JS_IsException(resolved)) return NULL;
  const char *path = JS_ToCString(ctx, resolved);
  char *result = path ? js_strdup(ctx, path) : NULL;
  JS_FreeCString(ctx, path);
  JS_FreeValue(ctx, resolved);
  return result;
}

static int builtin_exports(JSContext *ctx, JSModuleDef *module,
                            JSValueConst exports, bool declare) {
  JSPropertyEnum *props;
  uint32_t count;
  if (JS_GetOwnPropertyNames(ctx, &props, &count, exports,
                            JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
    return -1;
  int result = 0;
  for (uint32_t i = 0; i < count && result == 0; i++) {
    const char *name = JS_AtomToCString(ctx, props[i].atom);
    if (!name) {
      result = -1;
      break;
    }
    if (strcmp(name, "default") != 0) {
      if (declare) {
        result = JS_AddModuleExport(ctx, module, name);
      } else {
        JSValue value = JS_GetProperty(ctx, exports, props[i].atom);
        result = JS_IsException(value) ? -1 :
                 JS_SetModuleExport(ctx, module, name, value);
      }
    }
    JS_FreeCString(ctx, name);
  }
  JS_FreePropertyEnum(ctx, props, count);
  return result;
}

static int commonjs_exports(JSContext *ctx, JSModuleDef *module,
                             JSValueConst names, JSValueConst exports,
                             bool declare) {
  uint32_t count;
  JSValue length = JS_GetPropertyStr(ctx, names, "length");
  int result = JS_IsException(length) ? -1 : JS_ToUint32(ctx, &count, length);
  JS_FreeValue(ctx, length);
  if (result < 0) return -1;
  for (uint32_t i = 0; i < count; i++) {
    JSValue entry = JS_GetPropertyUint32(ctx, names, i);
    const char *name = JS_IsException(entry) ? NULL : JS_ToCString(ctx, entry);
    JS_FreeValue(ctx, entry);
    if (!name) return -1;
    if (declare) {
      result = JS_AddModuleExport(ctx, module, name);
    } else {
      JSValue value = JS_UNDEFINED;
      if (JS_IsObject(exports)) {
        JSAtom atom = JS_NewAtom(ctx, name);
        if (atom == JS_ATOM_NULL) {
          JS_FreeCString(ctx, name);
          return -1;
        }
        int own = JS_GetOwnProperty(ctx, NULL, exports, atom);
        if (own > 0) value = JS_GetProperty(ctx, exports, atom);
        JS_FreeAtom(ctx, atom);
        // As in Node, a throwing property accessor leaves the named export undefined.
        if (own < 0 || JS_IsException(value)) {
          JS_FreeValue(ctx, JS_GetException(ctx));
          value = JS_UNDEFINED;
        }
      }
      result = JS_SetModuleExport(ctx, module, name, value);
    }
    JS_FreeCString(ctx, name);
    if (result < 0) return -1;
  }
  return 0;
}

static int init_module_bridge(JSContext *ctx, JSModuleDef *module) {
  JSAtom atom = JS_GetModuleName(ctx, module);
  const char *name = JS_AtomToCString(ctx, atom);
  JS_FreeAtom(ctx, atom);
  if (!name) return -1;
  JSValue exports = call_module_api(ctx, "loadESModuleBridge", name, NULL);
  bool builtin = strncmp(name, "node:", 5) == 0;
  JS_FreeCString(ctx, name);
  if (JS_IsException(exports)) return -1;
  int result = 0;
  if (builtin) {
    if (JS_IsObject(exports)) result = builtin_exports(ctx, module, exports, false);
  } else {
    JSValue names = JS_GetModulePrivateValue(ctx, module);
    result = commonjs_exports(ctx, module, names, exports, false);
    JS_FreeValue(ctx, names);
  }
  if (result < 0) {
    JS_FreeValue(ctx, exports);
    return -1;
  }
  return JS_SetModuleExport(ctx, module, "default", exports);
}

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque) {
  (void)opaque;
  bool builtin = strncmp(name, "node:", 5) == 0;
  if (!builtin) {
    JSValue format = call_module_api(ctx, "isESModule", name, NULL);
    if (JS_IsException(format)) return NULL;
    bool esm = JS_ToBool(ctx, format) > 0;
    JS_FreeValue(ctx, format);
    if (esm) {
      JSValue path = JS_NewString(ctx, name);
      if (JS_IsException(path)) return NULL;
      JSValue source = native_read_file(ctx, JS_UNDEFINED, 1, &path);
      JS_FreeValue(ctx, path);
      if (JS_IsException(source)) return NULL;
      size_t len;
      const char *text = JS_ToCStringLen(ctx, &len, source);
      JS_FreeValue(ctx, source);
      if (!text) return NULL;
      JSValue compiled = JS_Eval(ctx, text, len, name,
                                 JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
      JS_FreeCString(ctx, text);
      if (JS_IsException(compiled)) return NULL;
      JSModuleDef *module = JS_VALUE_GET_PTR(compiled);
      JS_FreeValue(ctx, compiled);
      JSValue meta = JS_GetImportMeta(ctx, module);
      if (JS_IsException(meta)) return NULL;
      JSValue url = call_module_api(ctx, "moduleURL", name, NULL);
      int result = JS_IsException(url) ? -1 :
                   JS_SetPropertyStr(ctx, meta, "url", url);
      if (result >= 0)
        result = JS_SetPropertyStr(ctx, meta, "filename", JS_NewString(ctx, name));
      JS_FreeValue(ctx, meta);
      return result < 0 ? NULL : module;
    }
  }

  JSModuleDef *module = JS_NewCModule(ctx, name, init_module_bridge);
  if (!module || JS_AddModuleExport(ctx, module, "default") < 0) return NULL;
  if (builtin) {
    JSValue exports = call_module_api(ctx, "loadESModuleBridge", name, NULL);
    if (JS_IsException(exports)) return NULL;
    int result = JS_IsObject(exports) ?
                 builtin_exports(ctx, module, exports, true) : 0;
    JS_FreeValue(ctx, exports);
    if (result < 0) return NULL;
  } else {
    JSValue names = call_module_api(ctx, "commonJSExportNames", name, NULL);
    if (JS_IsException(names)) return NULL;
    if (commonjs_exports(ctx, module, names, JS_UNDEFINED, true) < 0) {
      JS_FreeValue(ctx, names);
      return NULL;
    }
    JS_SetModulePrivateValue(ctx, module, names);
  }
  return module;
}

/* Resolve the embedded platform modules in this runtime. */
static JSValue platform_installer(JSContext *ctx, JSValueConst this_val,
                                  int argc, JSValueConst *argv) {
  if (!js_init_module_os(ctx, "jx:os") || !js_init_module_std(ctx, "jx:std") ||
      !js_init_module_bjson(ctx, "jx:bjson"))
    return JS_EXCEPTION;
  int flags = JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY;
  JSValue path = JS_Eval(ctx, (const char *)qn_path_js, qn_path_js_len,
                         "jx:path", flags);
  if (JS_IsException(path)) return path;
  JS_FreeValue(ctx, path);
  JSValue mod = JS_Eval(ctx, (const char *)qn_platform_js, qn_platform_js_len,
                        "jx:platform", flags);
  if (JS_IsException(mod)) return mod;
  JSValue evaluated = js_std_await(ctx, JS_EvalFunction(ctx, JS_DupValue(ctx, mod)));
  if (JS_IsException(evaluated)) {
    JS_FreeValue(ctx, mod);
    return evaluated;
  }
  JS_FreeValue(ctx, evaluated);
  JSValue ns = JS_GetModuleNamespace(ctx, JS_VALUE_GET_PTR(mod));
  JS_FreeValue(ctx, mod);
  JSValue install = JS_GetPropertyStr(ctx, ns, "install");
  JS_FreeValue(ctx, ns);
  return install;
}

static JSValue run_lite_http_server(JSContext *ctx, JSValueConst this_val,
                                   int argc, JSValueConst *argv) {
  return JS_Eval(ctx, (const char *)qn_lite_http_server_js, qn_lite_http_server_js_len,
                 "jx:lite-http-server", JS_EVAL_TYPE_MODULE);
}

static JSValue make_natives(JSContext *ctx, int argc, char **argv) {
  JSValue n = JS_NewObject(ctx);
  if (JS_IsException(n)) return n;
  JS_SetPropertyStr(ctx, n, "assertSource", JS_NewStringLen(ctx, (const char *)qn_assert_js, qn_assert_js_len));
  JS_SetPropertyStr(ctx, n, "streamSource", JS_NewStringLen(ctx, (const char *)qn_stream_js, qn_stream_js_len));
  JS_SetPropertyStr(ctx, n, "hashSource", JS_NewStringLen(ctx, (const char *)qn_hash_js, qn_hash_js_len));
  JS_SetPropertyStr(ctx, n, "formatSource", JS_NewStringLen(ctx, (const char *)qn_format_js, qn_format_js_len));
#ifndef _WIN32
  set_fn(ctx, n, "watchStdin", watch_stdin, 1);
#endif
  set_fn(ctx, n, "platformInstaller", platform_installer, 0);
  if (g_lite_http_server)
    set_fn(ctx, n, "liteHttpServer", run_lite_http_server, 0);
  set_fn(ctx, n, "access", native_access, 2);
  set_fn(ctx, n, "errName", native_error_name, 1);
  set_fn(ctx, n, "openFd", native_open_fd, 4);
  set_fn(ctx, n, "pathOperation", native_path_operation, 3);
  set_fn(ctx, n, "rename", native_rename, 3);
  JS_SetPropertyStr(ctx, n, "syncOpenFlag", JS_NewInt32(ctx, UV_FS_O_SYNC));
  set_fn(ctx, n, "closeFd", native_close_fd, 2);
  JS_SetPropertyStr(ctx, n, "writeOpenFlags", JS_NewInt32(ctx, UV_FS_O_CREAT | UV_FS_O_TRUNC | UV_FS_O_WRONLY));
  set_fn(ctx, n, "writeChunk", native_write_chunk, 5);
  set_fn(ctx, n, "readChunk", native_read_chunk, 2);
  set_fn(ctx, n, "readFd", native_read_fd, 5);
  set_fn(ctx, n, "hostname", native_hostname, 0);
  set_fn(ctx, n, "lookupAddress", native_lookup, 4);
  set_fn(ctx, n, "randomBytes", native_random_bytes, 2);
#ifdef JXNODE_CURL
  set_fn(ctx, n, "httpGet", native_http_get, 4);
  bool has_tls = (curl_version_info(CURLVERSION_NOW)->features & CURL_VERSION_SSL) != 0;
  JS_SetPropertyStr(ctx, n, "httpTLS", JS_NewBool(ctx, has_tls));
#endif
  set_fn(ctx, n, "ipFamily", native_ip_family, 1);
  set_fn(ctx, n, "canonicalIP", native_canonical_ip, 1);
#ifdef JXNODE_ZLIB
  set_fn(ctx, n, "gzipOpen", native_gzip_open, 1);
  set_fn(ctx, n, "gzipStep", native_gzip_step, 5);
  set_fn(ctx, n, "gzipClose", native_gzip_close, 1);
  set_fn(ctx, n, "gzip", native_gzip, 5);
#endif
  JS_SetPropertyStr(ctx, n, "addrConfig", JS_NewInt32(ctx, AI_ADDRCONFIG));
  JS_SetPropertyStr(ctx, n, "v4Mapped", JS_NewInt32(ctx, AI_V4MAPPED));
  JS_SetPropertyStr(ctx, n, "allAddresses", JS_NewInt32(ctx, AI_ALL));
  set_fn(ctx, n, "stat", native_stat, 1);
  set_fn(ctx, n, "statfs", native_statfs, 2);
  set_fn(ctx, n, "realpath", native_realpath, 1);
  set_fn(ctx, n, "readFile", native_read_file, 1);
  set_fn(ctx, n, "realmEvaluator", native_realm_eval, 0);
  set_fn(ctx, n, "compile", native_compile, 2);
  set_fn(ctx, n, "loadAddon", native_load_addon, 1);
  set_fn(ctx, n, "cwd", native_cwd, 0);
  set_fn(ctx, n, "exit", native_exit, 1);
  set_fn(ctx, n, "writeStderr", native_write_stderr, 1);
  set_fn(ctx, n, "runInNewContext", native_run_in_new_context, 1);
  set_fn(ctx, n, "armTimer", native_arm_timer, 2);
  set_fn(ctx, n, "armImmediate", native_arm_immediate, 2);
  if (http_server_add_natives(ctx, n, g_loop, dispatch_callback) < 0) {
    JS_FreeValue(ctx, n);
    return JS_EXCEPTION;
  }
  if (worker_experiment_install(ctx, n, g_loop, dispatch_callback) < 0) {
    JS_FreeValue(ctx, n);
    return JS_EXCEPTION;
  }
  if (spawn_add_natives(ctx, n, g_loop, dispatch_callback) < 0) {
    JS_FreeValue(ctx, n);
    return JS_EXCEPTION;
  }
  JS_SetPropertyStr(ctx, n, "Buffer",
                    qjsnapi_host_get_buffer(qjsnapi_host_from_context(ctx)));
  const napi_node_version *nv = qjsnapi_node_version();
  char node_version[32];
  snprintf(node_version, sizeof(node_version), "%u.%u.%u", nv->major,
           nv->minor, nv->patch);
  JS_SetPropertyStr(ctx, n, "nodeVersion", JS_NewString(ctx, node_version));
  uv_utsname_t uname;
  int uname_status = uv_os_uname(&uname);
  if (uname_status == 0) {
    const char *arch = uname.machine;
    if (strcmp(arch, "x86_64") == 0 || strcmp(arch, "AMD64") == 0) arch = "x64";
    else if (strcmp(arch, "aarch64") == 0) arch = "arm64";
    JS_SetPropertyStr(ctx, n, "arch", JS_NewString(ctx, arch));
  }
  JS_SetPropertyStr(ctx, n, "osType", uname_status < 0 ? JS_NewInt32(ctx, uname_status)
                                                      : JS_NewString(ctx, uname.sysname));
  JS_SetPropertyStr(ctx, n, "platform", JS_NewString(ctx, platform_name()));
  JS_SetPropertyStr(ctx, n, "quickjsVersion", JS_NewString(ctx, QJS_VERSION_STR));
  JS_SetPropertyStr(ctx, n, "napiVersion",
                    JS_NewUint32(ctx, qjsnapi_napi_version()));

  /* process.argv = [execPath, script or built-in entry point, args...] */
  char *exec = real_path(argv[0]);
  JS_SetPropertyStr(ctx, n, "execPath", JS_NewString(ctx, exec ? exec : argv[0]));
  JSValue args = JS_NewArray(ctx);
  JS_SetPropertyUint32(ctx, args, 0, JS_NewString(ctx, exec ? exec : argv[0]));
  free(exec);
  /* With -e there is no script: argv[1...] are the arguments. */
  int first_arg = 1;
  if (!g_eval_code) {
    char *script = g_lite_http_server ? NULL : real_path(argv[1]);
    JS_SetPropertyUint32(ctx, args, 1,
                         JS_NewString(ctx, script ? script : argv[1]));
    free(script);
    first_arg = 2;
  }
  for (int i = first_arg; i < argc; i++)
    JS_SetPropertyUint32(ctx, args, (uint32_t)i, JS_NewString(ctx, argv[i]));
  JS_SetPropertyStr(ctx, n, "argv", args);
  /* process.env: the environment as "NAME=value" strings. */
  JSValue env = JS_NewArray(ctx);
  char **envp = host_environ();
  for (uint32_t i = 0; envp && envp[i]; i++)
    JS_SetPropertyUint32(ctx, env, i, JS_NewString(ctx, envp[i]));
  JS_SetPropertyStr(ctx, n, "environ", env);
  JSValue preloads = JS_NewArray(ctx);
  for (int i = 0; i < g_preload_count; i++)
    JS_SetPropertyUint32(ctx, preloads, (uint32_t)i,
                         JS_NewString(ctx, g_preloads[i]));
  JS_SetPropertyStr(ctx, n, "preloads", preloads);
  if (JS_HasException(ctx)) {
    JS_FreeValue(ctx, n);
    return JS_EXCEPTION;
  }
  return n;
}

/* Reports a pending exception unless it is the process.exit() unwinding. */
static int report_exception(JSContext *ctx) {
  if (g_exit_requested) {
    JS_FreeValue(ctx, JS_GetException(ctx));
    return g_exit_code;
  }
  js_std_dump_error(ctx);
  return 1;
}

/* An exception no JavaScript frame can catch: hands it to the bootstrap
 * (process 'uncaughtException', or print and process.exit(1)). Takes
 * ownership of `exc`. */
static void handle_uncaught(JSContext *ctx, JSValue exc) {
  if (g_exit_requested || JS_IsUndefined(g_api)) {
    JS_FreeValue(ctx, exc);
    return;
  }
  JSValue fn = JS_GetPropertyStr(ctx, g_api, "fatalException");
  JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, 1, (JSValueConst *)&exc);
  JS_FreeValue(ctx, fn);
  JS_FreeValue(ctx, exc);
  if (JS_IsException(r)) {
    if (!g_exit_requested) {
      /* An 'uncaughtException' listener threw: Node.js exits with 7. */
      js_std_dump_error(ctx);
      g_exit_requested = 1;
      g_exit_code = 7;
    } else {
      JS_FreeValue(ctx, JS_GetException(ctx));
    }
  } else {
    JS_FreeValue(ctx, r);
  }
}

static void on_napi_uncaught(qjsnapi_host *host, JSContext *ctx, JSValue exc,
                             void *opaque) {
  (void)host;
  (void)opaque;
  handle_uncaught(ctx, exc);
}

/* Promises rejected with no handler, in rejection order. A rejection handled
 * later in the same turn (is_handled = true) is removed again. */
typedef struct rejection {
  struct rejection *next;
  JSValue promise;
  JSValue reason;
} rejection;

static rejection *g_rejections;

static void rejection_tracker(JSContext *ctx, JSValueConst promise,
                              JSValueConst reason, bool is_handled,
                              void *opaque) {
  (void)opaque;
  if (!is_handled) {
    rejection *r = (rejection *)malloc(sizeof(rejection));
    if (!r) return;
    r->promise = JS_DupValue(ctx, promise);
    r->reason = JS_DupValue(ctx, reason);
    r->next = NULL;
    rejection **tail = &g_rejections;
    while (*tail) tail = &(*tail)->next;
    *tail = r;
    return;
  }
  for (rejection **p = &g_rejections; *p; p = &(*p)->next) {
    if (JS_VALUE_GET_PTR((*p)->promise) == JS_VALUE_GET_PTR(promise)) {
      rejection *r = *p;
      *p = r->next;
      JS_FreeValue(ctx, r->promise);
      JS_FreeValue(ctx, r->reason);
      free(r);
      return;
    }
  }
}

static void free_rejections(JSContext *ctx) {
  while (g_rejections) {
    rejection *r = g_rejections;
    g_rejections = r->next;
    JS_FreeValue(ctx, r->promise);
    JS_FreeValue(ctx, r->reason);
    free(r);
  }
}

/* Returns true if at least one rejection was reported. */
static bool process_rejections(JSContext *ctx) {
  bool any = false;
  while (g_rejections && !g_exit_requested) {
    rejection *r = g_rejections;
    g_rejections = r->next;
    any = true;
    JSValue fn = JS_GetPropertyStr(ctx, g_api, "unhandledRejection");
    JSValueConst args[2] = {r->reason, r->promise};
    JSValue res = JS_Call(ctx, fn, JS_UNDEFINED, 2, args);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, r->promise);
    JS_FreeValue(ctx, r->reason);
    free(r);
    if (JS_IsException(res))
      handle_uncaught(ctx, JS_GetException(ctx));
    else
      JS_FreeValue(ctx, res);
  }
  return any;
}

/* Promise jobs, then unhandled rejections, until both are empty (Node:
 * processTicksAndRejections). Also the library's checkpoint. */
static void host_checkpoint(qjsnapi_host *host, JSContext *ctx, void *opaque) {
  (void)host;
  (void)opaque;
  JSRuntime *rt = JS_GetRuntime(ctx);
  while (!g_exit_requested) {
    JSContext *job_ctx;
    int r = JS_ExecutePendingJob(rt, &job_ctx);
    if (r < 0) {
      handle_uncaught(job_ctx, JS_GetException(job_ctx));
      continue;
    }
    if (r > 0) continue;
    if (!process_rejections(ctx)) break;
  }
  /* End of the macrotask (see qjsnapi_host_clear_kept_objects). */
  qjsnapi_host_clear_kept_objects(qjsnapi_host_from_context(ctx));
  if (g_exit_requested) uv_stop(g_loop);
}

/* Calls a function of g_api without arguments; an exception is uncaught.
 * Returns its result converted to a boolean (false on exception). */
static bool call_api(const char *name, int32_t *int_result) {
  JSContext *ctx = g_ctx;
  JSValue fn = JS_GetPropertyStr(ctx, g_api, name);
  JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, 0, NULL);
  JS_FreeValue(ctx, fn);
  if (JS_IsException(r)) {
    handle_uncaught(ctx, JS_GetException(ctx));
    return false;
  }
  bool b = JS_ToBool(ctx, r) > 0;
  if (int_result) JS_ToInt32(ctx, int_result, r);
  JS_FreeValue(ctx, r);
  return b;
}

/* Timers phase: every due timer, one at a time. */
static void on_timer(uv_timer_t *handle) {
  (void)handle;
  while (!g_exit_requested && call_api("runDueTimer", NULL))
    host_checkpoint(NULL, g_ctx, NULL);
  host_checkpoint(NULL, g_ctx, NULL);
}

/* Check phase: the immediates queued before it began. */
static void on_check(uv_check_t *handle) {
  (void)handle;
  int32_t n = 0;
  call_api("immediateCount", &n);
  for (int32_t i = 0; i < n && !g_exit_requested; i++) {
    if (!call_api("runImmediate", NULL)) break;
    host_checkpoint(NULL, g_ctx, NULL);
  }
}

static void run_loop(JSContext *ctx) {
  (void)ctx;
  while (!g_exit_requested) {
    uv_run(g_loop, UV_RUN_DEFAULT);
    if (g_exit_requested) break;
    /* process 'beforeExit': listeners may schedule more work. */
    call_api("emitBeforeExit", NULL);
    host_checkpoint(NULL, g_ctx, NULL);
    if (!uv_loop_alive(g_loop)) break;
  }
}

static int run(JSContext *ctx, qjsnapi_host *host, int argc, char **argv) {
#ifdef JXNODE_WASM
  if (jxnode_install_wasm(ctx) < 0) return report_exception(ctx);
#endif
#ifdef JXNODE_JAXCORE_FILE
  if (file_root) {
    JSValue jaxcore = JS_NewObject(ctx);
    if (JS_IsException(jaxcore)) return report_exception(ctx);
    if (jxnode_install_host_file(ctx, host, jaxcore, file_root) < 0) {
      JS_FreeValue(ctx, jaxcore);
      return report_exception(ctx);
    }
    JSValue global = JS_GetGlobalObject(ctx);
    int rc = JS_SetPropertyStr(ctx, global, "jaxcore", jaxcore);
    JS_FreeValue(ctx, global);
    if (rc < 0) return report_exception(ctx);
  }
#endif
  JSValue boot = JS_Eval(ctx, (const char *)qn_bootstrap_js, qn_bootstrap_js_len,
                         "quickjs-napi:bootstrap", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(boot)) return report_exception(ctx);
  JSValue natives = make_natives(ctx, argc, argv);
  if (JS_IsException(natives)) {
    JS_FreeValue(ctx, boot);
    return report_exception(ctx);
  }
  JSValue api = JS_Call(ctx, boot, JS_UNDEFINED, 1, &natives);
  JS_FreeValue(ctx, natives);
  JS_FreeValue(ctx, boot);
  if (JS_IsException(api)) return report_exception(ctx);
  g_api = api;
  JS_SetModuleLoaderFunc(JS_GetRuntime(ctx), normalize_module, load_module, NULL);
  JS_SetHostPromiseRejectionTracker(JS_GetRuntime(ctx), rejection_tracker, NULL);
  qjsnapi_host_set_uncaught_handler(host, on_napi_uncaught, NULL);
  qjsnapi_host_set_checkpoint(host, host_checkpoint, NULL);

  const char *entry = g_lite_http_server ? "runLiteHttpServer" :
                      g_eval_code ? "runEval" : "runMain";
  JSValue run_main = JS_GetPropertyStr(ctx, api, entry);
  JSValue script = JS_NewString(ctx, g_eval_code ? g_eval_code : argv[1]);
  JSValue r = JS_Call(ctx, run_main, JS_UNDEFINED, 1, &script);
  JS_FreeValue(ctx, script);
  JS_FreeValue(ctx, run_main);
  if (JS_IsException(r))
    handle_uncaught(ctx, JS_GetException(ctx));
  else
    JS_FreeValue(ctx, r);
  host_checkpoint(host, ctx, NULL);
  run_loop(ctx);

  int code = 0;
  if (!g_exit_requested) {
    /* process 'exit' listeners, then process.exitCode */
    JSValue emit_exit = JS_GetPropertyStr(ctx, api, "emitExit");
    JSValue c = JS_Call(ctx, emit_exit, JS_UNDEFINED, 0, NULL);
    JS_FreeValue(ctx, emit_exit);
    if (JS_IsException(c)) {
      code = report_exception(ctx);
    } else {
      int32_t exit_code = 0;
      JS_ToInt32(ctx, &exit_code, c);
      JS_FreeValue(ctx, c);
      code = exit_code;
    }
  } else {
    code = g_exit_code;
  }
  /* No JavaScript runs from here on: finalizers run at host destruction
   * with JavaScript disabled, as during Node.js environment teardown. */
  qjsnapi_host_set_uncaught_handler(host, NULL, NULL);
  qjsnapi_host_set_checkpoint(host, NULL, NULL);
  JS_SetHostPromiseRejectionTracker(JS_GetRuntime(ctx), NULL, NULL);
  JS_SetModuleLoaderFunc(JS_GetRuntime(ctx), NULL, NULL, NULL);
  free_rejections(ctx);
  g_api = JS_UNDEFINED;
  JS_FreeValue(ctx, api);
  return code;
}

static JSValue js_gc_fn(JSContext *ctx) {
  return JS_NewCFunction(ctx, js_gc, "gc", 0);
}

static void close_host_handles(void) {
#ifndef _WIN32
  if (stdin_initialized) {
    uv_close((uv_handle_t *)&stdin_poll, NULL);
    JS_FreeValue(g_ctx, stdin_callback);
  }
#endif
  uv_close((uv_handle_t *)&g_timer, NULL);
  uv_close((uv_handle_t *)&g_check, NULL);
  uv_close((uv_handle_t *)&g_idle, NULL);
}

static const char kForcePolicy[] = "--force-node-api-uncaught-exceptions-policy";
static const char kNoForcePolicy[] =
    "--no-force-node-api-uncaught-exceptions-policy";


/* Parses the option argv[*i] (and its value, advancing *i). Returns 1 when
 * -e ends the options, 0 otherwise, -1 after printing an error. In
 * NODE_OPTIONS, shared with Node.js, the options jxnode does not know
 * (--max-old-space-size, --use-openssl-ca, ...) and -e are ignored. */
static int parse_option(int argc, char **argv, int *i, int *force_policy,
                        bool from_env) {
  const char *opt = argv[*i];
#ifdef JXNODE_JAXCORE_FILE
  if (!from_env && strcmp(opt, "--jaxcore-file-root") == 0) {
    if (*i + 1 >= argc || file_root) {
      fprintf(stderr, "jxnode: --jaxcore-file-root requires one directory, once\n");
      return -1;
    }
    file_root = argv[++*i];
    return 0;
  }
#endif
  size_t n = strlen(kForcePolicy);
  bool is_eval = strcmp(opt, "-e") == 0 || strcmp(opt, "--eval") == 0;
  bool is_require = strcmp(opt, "-r") == 0 || strcmp(opt, "--require") == 0;
  if ((is_eval && !from_env) || is_require) {
    if (*i + 1 >= argc) {
      fprintf(stderr, "jxnode: %s requires an argument\n", opt);
      return -1;
    }
    const char *value = argv[++*i];
    if (is_eval) {
      g_eval_code = value;
      return 1;
    }
    opt = value;
  } else if (strncmp(opt, "--require=", 10) == 0) {
    opt += 10;
    is_require = true;
  }
  if (is_require) {
    if (g_preload_count == MAX_PRELOADS) {
      fprintf(stderr, "jxnode: too many --require options\n");
      return -1;
    }
    g_preloads[g_preload_count++] = opt;
  } else if (strcmp(opt, "--expose-gc") == 0 ||
             strcmp(opt, "--expose_gc") == 0) {
    /* gc() is always available */
  } else if (strcmp(opt, kNoForcePolicy) == 0) {
    *force_policy = 0;
  } else if (strncmp(opt, kForcePolicy, n) == 0 &&
             (opt[n] == '\0' || strcmp(opt + n, "=true") == 0)) {
    *force_policy = 1;
  } else if (strncmp(opt, kForcePolicy, n) == 0 &&
             strcmp(opt + n, "=false") == 0) {
    *force_policy = 0;
  } else if (!from_env) {
    fprintf(stderr, "jxnode: bad option: %s\n", opt);
    return -1;
  }
  return 0;
}

/* NODE_OPTIONS: options separated by spaces (no quoting), read before the
 * command line. Returns -1 after printing an error. */
static int parse_node_options(int *force_policy) {
  const char *env = getenv("NODE_OPTIONS");
  if (env == NULL || env[0] == '\0') return 0;
  g_node_options_copy = strdup(env);
  if (g_node_options_copy == NULL) return -1;
  char *tokens[64];
  int count = 0;
  for (char *t = strtok(g_node_options_copy, " \t"); t;
       t = strtok(NULL, " \t")) {
    if (count == 64) {
      fprintf(stderr, "jxnode: NODE_OPTIONS has too many options\n");
      return -1;
    }
    tokens[count++] = t;
  }
  for (int i = 0; i < count; i++)
    if (parse_option(count, tokens, &i, force_policy, true) < 0) return -1;
  return 0;
}

/* Returns the index of the script or built-in entry point in argv (with -e:
 * of the first argument), or -1 after printing an error. */
static int parse_options(int argc, char **argv, int *force_policy) {
  if (parse_node_options(force_policy) < 0) return -1;
  int i = 1;
  for (; i < argc && argv[i][0] == '-' && argv[i][1] != '\0'; i++) {
    if (strcmp(argv[i], "--lite-http-server") == 0) {
      g_lite_http_server = true;
      return i;
    }
    int r = parse_option(argc, argv, &i, force_policy, false);
    if (r < 0) return -1;
    if (r == 1) return i + 1; /* -e: what follows are the arguments */
  }
  return i;
}

int main(int argc, char **argv) {
#ifdef _WIN32
  /* As in Node.js, "\n" is written as is: in the CRT's default text mode it
   * would become "\r\n", which a parent reading the pipe would see. Without a
   * stream (fd < 0, e.g. started without a stdout) there is nothing to set; a
   * failure on a valid stream is reported, but output still works. */
  {
    FILE *streams[2] = {stdout, stderr};
    for (int k = 0; k < 2; k++) {
      int fd = _fileno(streams[k]);
      if (fd >= 0 && _setmode(fd, _O_BINARY) == -1)
        fprintf(stderr, "jxnode: cannot set binary mode on fd %d: %s\n",
                fd, strerror(errno));
    }
  }
#endif
  int force_policy = 0;
  int script = parse_options(argc, argv, &force_policy);
  if (script < 0) return 9; /* Node.js: invalid command-line option */
  if (script >= argc && !g_eval_code) {
    fprintf(stderr,
            "usage: %s [options] <script.js> [args...]\n"
            "       %s --lite-http-server [--port 3000] [directory]\n"
            "jxnode: Node-API %u for QuickJS %s\n",
            argv[0], argv[0], qjsnapi_napi_version(), QJS_VERSION_STR);
    return 2;
  }
  /* From here on argv is [executable, entry point, args...], or with -e
   * [executable, args...]. */
  argv[script - 1] = argv[0];
  argv += script - 1;
  argc -= script - 1;

  g_api = JS_UNDEFINED;
  JSRuntime *rt = JS_NewRuntime();
  if (!rt) {
    fprintf(stderr, "jxnode: cannot allocate the JS runtime\n");
    return 1;
  }
  js_std_init_handlers(rt);
  JSContext *ctx = JS_NewContext(rt);
  if (!ctx) {
    fprintf(stderr, "jxnode: cannot allocate the JS context\n");
    js_std_free_handlers(rt);
    JS_FreeRuntime(rt);
    return 1;
  }
  /* scriptArgs = [script, args...], as in the quickjs executable. */
  js_std_add_helpers(ctx, argc - 1, argv + 1);

  int exit_code;
  qjsnapi_host *host = qjsnapi_host_create(ctx);
  if (!host) {
    js_std_dump_error(ctx);
    exit_code = 1;
  } else {
    g_ctx = ctx;
    g_loop = qjsnapi_host_get_loop(host);
    qjsnapi_host_set_force_uncaught_exceptions_policy(host, force_policy);
    uv_timer_init(g_loop, &g_timer);
    uv_check_init(g_loop, &g_check);
    uv_idle_init(g_loop, &g_idle);
    uv_check_start(&g_check, on_check);
    uv_unref((uv_handle_t *)&g_check);
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "gc", js_gc_fn(ctx));
    JS_FreeValue(ctx, global);
    exit_code = run(ctx, host, argc, argv);
    if (g_exit_requested) {
      /* process.exit() and fatal exceptions: like Node.js
       * (DefaultProcessExitHandlerInternal), the process ends without
       * tearing the environment down. No cleanup hook or finalizer runs,
       * work in the thread pool is not waited for (its completion callback
       * would run with JavaScript disabled), only the thread pool is shut
       * down. The 'exit' event has already been emitted. */
      fflush(stdout);
      fflush(stderr);
      uv_library_shutdown();
#if QN_LEAK_SANITIZER
      /* What is left allocated is not freed by design (as in Node.js), so
       * LeakSanitizer, which checks at exit(), is bypassed. */
      _exit(exit_code);
#else
      exit(exit_code);
#endif
    }
    spawn_close_all();
    close_host_handles();
    qjsnapi_host_destroy(host);
    g_loop = NULL;
  }

  js_std_free_handlers(rt);
  JS_FreeContext(ctx);
  JS_FreeRuntime(rt);
  free(g_node_options_copy);
  return exit_code;
}
