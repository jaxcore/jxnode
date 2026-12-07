/* HTTP/1 request listeners on the executable's existing libuv loop. */
#include "http-server.h"
#include <stdio.h>
#include <llhttp.h>
#include <stdlib.h>
#include <string.h>

enum { HEADER_LIMIT = 16384 };
/* Offsets refer to the fixed input buffer, which libuv fills consecutively. */
typedef struct { uint16_t start, length; } span;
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
  int dispatched;
  char *output;
  size_t used;
  llhttp_t parser;
  span token;
  span local_fields[16], *fields;
  size_t field_count, field_capacity;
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
  if (c->fields != c->local_fields) free(c->fields);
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
static void written(uv_write_t *w, int status) { (void)status; close_client(w->data); }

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
      if (c->id == id && !c->output && !uv_is_closing((uv_handle_t *)&c->tcp)) {
        send_bytes(c, bytes, n);
        return JS_UNDEFINED;
      }
  return JS_UNDEFINED;
}

/* llhttp can split a token at any read boundary. In strict HTTP/1 mode the
   URL, each name, and each value occupy contiguous bytes of our input. */
static int token_data(llhttp_t *parser, const char *at, size_t n) {
  client *c = parser->data;
  if (n) {
    if (!c->token.length) c->token.start = (uint16_t)(at - c->header);
    c->token.length += (uint16_t)n;
  }
  return 0;
}

static int token_complete(llhttp_t *parser) {
  client *c = parser->data;
  if (c->field_count == c->field_capacity) {
    size_t capacity = 2 * c->field_capacity;
    span *fields = malloc(capacity * sizeof(*fields));
    if (!fields) return HPE_USER;
    memcpy(fields, c->fields, c->field_count * sizeof(*fields));
    if (c->fields != c->local_fields) free(c->fields);
    c->fields = fields;
    c->field_capacity = capacity;
  }
  c->fields[c->field_count++] = c->token;
  c->token = (span){0};
  return 0;
}

static JSValue latin1_string(JSContext *ctx, const char *bytes, size_t n) {
  size_t i = 0;
  while (i < n && (unsigned char)bytes[i] < 128) i++;
  if (i == n) return JS_NewStringLen(ctx, bytes, n);
  uint16_t *units = malloc(n * sizeof(*units));
  if (!units) return JS_ThrowOutOfMemory(ctx);
  for (i = 0; i < n; i++) units[i] = (unsigned char)bytes[i];
  JSValue result = JS_NewStringUTF16(ctx, units, n);
  free(units);
  return result;
}

static JSValue request_fields(JSContext *ctx, const client *c) {
  JSValue fields = JS_NewArray(ctx);
  if (JS_IsException(fields)) return fields;
  for (size_t i = 0; i < c->field_count; i++) {
    span field = c->fields[i];
    JSValue value = latin1_string(ctx, c->header + field.start, field.length);
    if (JS_IsException(value) ||
        JS_DefinePropertyValueUint32(ctx, fields, i, value, JS_PROP_C_W_E) < 0) {
      JS_FreeValue(ctx, fields);
      return JS_EXCEPTION;
    }
  }
  return fields;
}

static int headers_complete(llhttp_t *parser) { (void)parser; return HPE_PAUSED; }
static void alloc_header(uv_handle_t *h, size_t suggested, uv_buf_t *buf) {
  (void)suggested;
  client *c = h->data;
  *buf = uv_buf_init(c->header + c->used, HEADER_LIMIT - c->used);
}

static void read_header(uv_stream_t *stream, ssize_t count, const uv_buf_t *buf) {
  client *c = stream->data;
  if (count < 0) { close_client(c); return; }
  if (!count) return;
  llhttp_errno_t parsed = llhttp_execute(&c->parser, buf->base, count);
  c->used += count;
  if (parsed == HPE_OK && c->used < HEADER_LIMIT) return;
  const char *error = NULL;
  if (parsed == HPE_OK) error = "431 Request Header Fields Too Large";
  else if (parsed != HPE_PAUSED || c->parser.http_major != 1 ||
           c->parser.http_minor > 1 || c->parser.upgrade ||
           (c->parser.flags & F_TRANSFER_ENCODING) || c->parser.content_length)
    error = "400 Bad Request";
  else if (c->parser.method != HTTP_GET && c->parser.method != HTTP_HEAD)
    error = "405 Method Not Allowed";
  if (error) {
    char message[180];
    int n = snprintf(message, sizeof(message), "HTTP/1.1 %s\r\n%sConnection: close\r\nContent-Length: 0\r\n\r\n",
                     error, !strcmp(error, "405 Method Not Allowed") ? "Allow: GET, HEAD\r\n" : "");
    send_bytes(c, message, n);
    return;
  }
  uv_read_stop(stream);
  c->dispatched = 1;
  JSContext *ctx = c->server->ctx;
  JSValue id = JS_NewInt64(ctx, c->id);
  JSValue args[] = {
    JS_NewString(ctx, llhttp_method_name(c->parser.method)),
    JS_NewString(ctx, c->parser.http_minor ? "1.1" : "1.0"),
    request_fields(ctx, c),
    JS_NewCFunctionData(ctx, respond, 1, 0, 1, &id)
  };
  if (JS_IsException(args[0]) || JS_IsException(args[1]) ||
      JS_IsException(args[2]) || JS_IsException(args[3])) {
    JS_FreeValue(ctx, JS_GetException(ctx));
    close_client(c);
  } else {
    dispatch(ctx, c->server->request, 4, args);
  }
  for (size_t i = 0; i < 4; i++) JS_FreeValue(ctx, args[i]);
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
  c->id = ++sequence;
  if (uv_accept(stream, (uv_stream_t *)&c->tcp) < 0 ||
      uv_timer_init(http_loop, &c->deadline) < 0) { close_client(c); return; }
  c->handles++;
  c->deadline.data = c;
  llhttp_init(&c->parser, HTTP_REQUEST, &settings);
  c->parser.data = c;
  c->fields = c->local_fields;
  c->field_capacity = sizeof(c->local_fields) / sizeof(c->local_fields[0]);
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
  llhttp_settings_init(&settings);
  settings.on_url = settings.on_header_field = settings.on_header_value = token_data;
  settings.on_url_complete = settings.on_header_field_complete =
      settings.on_header_value_complete = token_complete;
  settings.on_headers_complete = headers_complete;
  return JS_SetPropertyStr(ctx, natives, "httpListen", JS_NewCFunction(ctx, listen_http, "httpListen", 4));
}
