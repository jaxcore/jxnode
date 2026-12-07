/* HTTP/1 request listeners on the executable's existing libuv loop. */
#include "http-server.h"
#include <stdio.h>
#include "http-fields.h"
#include "http_request_js.h"
#include <stdlib.h>
#include <string.h>

typedef struct listener listener;
typedef struct client client;
struct client {
  uv_tcp_t tcp;
  uv_timer_t deadline;
  uv_write_t write;
  listener *server;
  client *next;
  int64_t id;
  unsigned handles;
  int dispatched, keep_alive, idle;
  char *output;
  size_t used, consumed;
  jx_http_parser http;
  char header[HEADER_LIMIT];
};
struct listener {
  uv_tcp_t tcp;
  JSContext *ctx;
  JSValue request, closed;
  listener *next;
  client *clients;
  int64_t id;
  int socket_closed;
};

static listener *servers;
static int64_t sequence;
static uv_loop_t *http_loop;
static spawn_dispatch_fn dispatch;
static llhttp_settings_t settings;

static void finish_listener(listener *s) {
  if (!s->socket_closed || s->clients) return;
  listener **slot = &servers;
  while (*slot != s) slot = &(*slot)->next;
  *slot = s->next;
  if (!JS_IsUndefined(s->closed)) dispatch(s->ctx, s->closed, 0, NULL);
  JS_FreeValue(s->ctx, s->request);
  JS_FreeValue(s->ctx, s->closed);
  free(s);
}

static void listener_closed(uv_handle_t *h) {
  listener *s = h->data;
  s->socket_closed = 1;
  finish_listener(s);
}

static void client_closed(uv_handle_t *h) {
  client *c = h->data;
  if (--c->handles) return;
  listener *s = c->server;
  client **slot = &s->clients;
  while (*slot != c) slot = &(*slot)->next;
  *slot = c->next;
  jx_http_parser_free(&c->http);
  free(c->output);
  free(c);
  finish_listener(s);
}

static void close_client(client *c) {
  if (uv_is_closing((uv_handle_t *)&c->tcp)) return;
  uv_close((uv_handle_t *)&c->tcp, client_closed);
  if (c->handles == 2) uv_close((uv_handle_t *)&c->deadline, client_closed);
}

static void expired(uv_timer_t *timer) { close_client(timer->data); }
static void alloc_header(uv_handle_t *, size_t, uv_buf_t *);
static void read_header(uv_stream_t *, ssize_t, const uv_buf_t *);
static void process_header(client *, size_t);

static void written(uv_write_t *w, int status) {
  client *c = w->data;
  if (status < 0 || !c->keep_alive || uv_is_closing((uv_handle_t *)&c->tcp) ||
      uv_is_closing((uv_handle_t *)&c->server->tcp)) {
    close_client(c);
    return;
  }
  free(c->output);
  c->output = NULL;
  size_t pending = c->used - c->consumed;
  if (pending) memmove(c->header, c->header + c->consumed, pending);
  c->used = c->consumed = 0;
  c->dispatched = c->keep_alive = 0;
  jx_http_parser_free(&c->http);
  c->http = (jx_http_parser){0};
  jx_http_parser_init(&c->http, &settings);
  c->idle = !pending;
  if (uv_timer_start(&c->deadline, expired, c->idle ? 5000 : 60000, 0) < 0 ||
      uv_read_start((uv_stream_t *)&c->tcp, alloc_header, read_header) < 0) {
    close_client(c);
    return;
  }
  /* The original read may already contain part or all of the next request.
     Dispatch it only after the previous response has finished writing. */
  if (pending) process_header(c, pending);
}

static void send_bytes(client *c, const void *bytes, size_t n) {
  c->output = malloc(n);
  if (!c->output) { close_client(c); return; }
  memcpy(c->output, bytes, n);
  uv_buf_t buf = uv_buf_init(c->output, (unsigned)n);
  c->write.data = c;
  uv_read_stop((uv_stream_t *)&c->tcp);
  if (uv_write(&c->write, (uv_stream_t *)&c->tcp, &buf, 1, written) < 0)
    close_client(c);
}

static JSValue respond(JSContext *ctx, JSValueConst self, int argc,
                       JSValueConst *argv, int magic, JSValue *data) {
  int64_t id;
  size_t n;
  if (!argc || JS_ToInt64(ctx, &id, data[0])) return JS_EXCEPTION;
  uint8_t *bytes = JS_GetArrayBuffer(ctx, &n, argv[0]);
  if (!bytes) return JS_EXCEPTION;
  if (n > UINT32_MAX) return JS_ThrowRangeError(ctx, "Response too large");
  for (listener *s = servers; s; s = s->next)
    for (client *c = s->clients; c; c = c->next)
      if (c->dispatched && c->id == id && !c->output && !uv_is_closing((uv_handle_t *)&c->tcp)) {
        c->keep_alive = c->keep_alive && argc >= 2 && JS_ToBool(ctx, argv[1]);
        send_bytes(c, bytes, n);
        return JS_UNDEFINED;
      }
  return JS_UNDEFINED;
}

static void alloc_header(uv_handle_t *h, size_t suggested, uv_buf_t *buf) {
  (void)suggested;
  client *c = h->data;
  *buf = uv_buf_init(c->header + c->used, HEADER_LIMIT - c->used);
}

static void read_header(uv_stream_t *stream, ssize_t count, const uv_buf_t *buf) {
  client *c = stream->data;
  if (count < 0) { close_client(c); return; }
  if (!count) return;
  (void)buf;
  if (c->idle) {
    c->idle = 0;
    if (uv_timer_start(&c->deadline, expired, 60000, 0) < 0) { close_client(c); return; }
  }
  process_header(c, (size_t)count);
}

static void process_header(client *c, size_t count) {
  int status = jx_http_parse(&c->http, c->header, c->used, count);
  c->used += count;
  if (!status) return;
  if (status != 200) {
    const char *error = status == 431 ? "431 Request Header Fields Too Large" :
                        status == 405 ? "405 Method Not Allowed" : "400 Bad Request";
    char message[180];
    int n = snprintf(message, sizeof(message), "HTTP/1.1 %s\r\n%sConnection: close\r\nContent-Length: 0\r\n\r\n",
                     error, !strcmp(error, "405 Method Not Allowed") ? "Allow: GET, HEAD\r\n" : "");
    send_bytes(c, message, n);
    return;
  }
  uv_read_stop((uv_stream_t *)&c->tcp);
  c->consumed = (size_t)(llhttp_get_error_pos(&c->http.parser) - c->header);
  c->keep_alive = llhttp_should_keep_alive(&c->http.parser) &&
                  !(c->http.parser.flags & F_CONNECTION_CLOSE);
  c->id = ++sequence; /* response callbacks belong to a single request */
  c->dispatched = 1;
  JSContext *ctx = c->server->ctx;
  JSValue id = JS_NewInt64(ctx, c->id);
  JSValue args[] = {
    JS_NewString(ctx, llhttp_method_name(c->http.parser.method)),
    JS_NewString(ctx, c->http.parser.http_minor ? "1.1" : "1.0"),
    jx_http_fields(ctx, &c->http),
    JS_NewCFunctionData(ctx, respond, 2, 0, 1, &id),
    JS_NewBool(ctx, c->keep_alive)
  };
  if (JS_IsException(args[0]) || JS_IsException(args[1]) ||
      JS_IsException(args[2]) || JS_IsException(args[3])) {
    JS_FreeValue(ctx, JS_GetException(ctx));
    close_client(c);
  } else {
    dispatch(ctx, c->server->request, 5, args);
  }
  for (size_t i = 0; i < 5; i++) JS_FreeValue(ctx, args[i]);
  JS_FreeValue(ctx, id);
}

static void accept_client(uv_stream_t *stream, int status) {
  if (status < 0) return;
  listener *s = stream->data;
  client *c = calloc(1, sizeof(*c));
  if (!c) return;
  if (uv_tcp_init(http_loop, &c->tcp) < 0) { free(c); return; }
  c->tcp.data = c;
  c->handles = 1;
  c->server = s;
  c->next = s->clients;
  s->clients = c;
  if (uv_accept(stream, (uv_stream_t *)&c->tcp) < 0 ||
      uv_timer_init(http_loop, &c->deadline) < 0) { close_client(c); return; }
  c->handles++;
  c->deadline.data = c;
  jx_http_parser_init(&c->http, &settings);
  if (uv_timer_start(&c->deadline, expired, 60000, 0) < 0 ||
      uv_read_start((uv_stream_t *)&c->tcp, alloc_header, read_header) < 0)
    close_client(c);
}

static JSValue stop_listener(JSContext *ctx, JSValueConst self, int argc,
                             JSValueConst *argv, int magic, JSValue *data) {
  int64_t id;
  if (JS_ToInt64(ctx, &id, data[0])) return JS_EXCEPTION;
  for (listener *s = servers; s; s = s->next) {
    if (s->id != id || uv_is_closing((uv_handle_t *)&s->tcp)) continue;
    uv_close((uv_handle_t *)&s->tcp, listener_closed);
    for (client *c = s->clients; c; c = c->next)
      if (!c->dispatched && !c->output) close_client(c);
    break;
  }
  return JS_UNDEFINED;
}

static JSValue listen_http(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  int32_t port;
  if (argc != 4 || JS_ToInt32(ctx, &port, argv[0])) return JS_ThrowTypeError(ctx, "Expected port, host and callbacks");
  const char *host = JS_ToCString(ctx, argv[1]);
  if (!host) return JS_EXCEPTION;
  struct sockaddr_storage addr;
  int rc = uv_ip4_addr(host, port, (struct sockaddr_in *)&addr);
  if (rc < 0) rc = uv_ip6_addr(host, port, (struct sockaddr_in6 *)&addr);
  JS_FreeCString(ctx, host);
  if (rc < 0) return JS_NewInt32(ctx, rc);
  listener *s = calloc(1, sizeof(*s));
  if (!s) return JS_ThrowOutOfMemory(ctx);
  rc = uv_tcp_init(http_loop, &s->tcp);
  if (rc < 0) { free(s); return JS_NewInt32(ctx, rc); }
  s->tcp.data = s;
  s->ctx = ctx;
  s->id = ++sequence;
  s->request = JS_DupValue(ctx, argv[2]);
  s->closed = JS_UNDEFINED;
  s->next = servers;
  servers = s;
  rc = uv_tcp_bind(&s->tcp, (struct sockaddr *)&addr, 0);
  if (!rc) rc = uv_listen((uv_stream_t *)&s->tcp, 128, accept_client);
  int len = sizeof(addr);
  if (!rc) rc = uv_tcp_getsockname(&s->tcp, (struct sockaddr *)&addr, &len);
  if (rc < 0) {
    uv_close((uv_handle_t *)&s->tcp, listener_closed);
    return JS_NewInt32(ctx, rc);
  }
  s->closed = JS_DupValue(ctx, argv[3]);
  JSValue result = JS_NewObject(ctx), id = JS_NewInt64(ctx, s->id);
  JS_SetPropertyStr(ctx, result, "port", JS_NewInt32(ctx, ntohs(addr.ss_family == AF_INET ?
      ((struct sockaddr_in *)&addr)->sin_port : ((struct sockaddr_in6 *)&addr)->sin6_port)));
  JS_SetPropertyStr(ctx, result, "close", JS_NewCFunctionData(ctx, stop_listener, 0, 0, 1, &id));
  JS_FreeValue(ctx, id);
  return result;
}

int http_server_add_natives(JSContext *ctx, JSValueConst natives, uv_loop_t *loop,
                            spawn_dispatch_fn callback) {
  http_loop = loop;
  dispatch = callback;
  jx_http_settings_init(&settings);
  JSValue factory = JS_Eval(ctx, (const char *)qn_http_request_js, qn_http_request_js_len,
                            "jxnode:http-request", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory) || JS_SetPropertyStr(ctx, natives, "httpRequest", factory) < 0)
    return -1;
  return JS_SetPropertyStr(ctx, natives, "httpListen", JS_NewCFunction(ctx, listen_http, "httpListen", 4));
}
