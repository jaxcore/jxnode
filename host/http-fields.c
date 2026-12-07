#include "http-fields.h"
#include <stdlib.h>
#include <string.h>

/* llhttp can split a token at any read boundary. In strict HTTP/1 mode the
   URL, each name, and each value occupy contiguous bytes of our input. */
static int token_data(llhttp_t *parser, const char *at, size_t n) {
  jx_http_parser *c = parser->data;
  if (n) {
    if (!c->token.length) c->token.start = (uint16_t)(at - c->header);
    c->token.length += (uint16_t)n;
  }
  return 0;
}

static int token_complete(llhttp_t *parser) {
  jx_http_parser *c = parser->data;
  if (c->field_count == c->field_capacity) {
    size_t capacity = 2 * c->field_capacity;
    jx_http_span *fields = malloc(capacity * sizeof(*fields));
    if (!fields) return HPE_USER;
    memcpy(fields, c->fields, c->field_count * sizeof(*fields));
    if (c->fields != c->local_fields) free(c->fields);
    c->fields = fields;
    c->field_capacity = capacity;
  }
  c->fields[c->field_count++] = c->token;
  c->token = (jx_http_span){0};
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

JSValue jx_http_fields(JSContext *ctx, const jx_http_parser *c) {
  JSValue fields = JS_NewArray(ctx);
  if (JS_IsException(fields)) return fields;
  for (size_t i = 0; i < c->field_count; i++) {
    jx_http_span field = c->fields[i];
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
void jx_http_settings_init(llhttp_settings_t *settings) {
  llhttp_settings_init(settings);
  settings->on_url = settings->on_header_field = settings->on_header_value = token_data;
  settings->on_url_complete = settings->on_header_field_complete =
      settings->on_header_value_complete = token_complete;
  settings->on_headers_complete = headers_complete;
}

void jx_http_parser_init(jx_http_parser *p, const llhttp_settings_t *settings) {
  llhttp_init(&p->parser, HTTP_REQUEST, settings);
  p->parser.data = p;
  p->fields = p->local_fields;
  p->field_capacity = sizeof(p->local_fields) / sizeof(p->local_fields[0]);
}

void jx_http_parser_free(jx_http_parser *p) {
  if (p->fields != p->local_fields) free(p->fields);
}

int jx_http_parse(jx_http_parser *p, const char *base, size_t used, size_t count) {
  if (used > HEADER_LIMIT || count > HEADER_LIMIT - used) return 431;
  p->header = base;
  llhttp_errno_t result = llhttp_execute(&p->parser, base + used, count);
  if (result == HPE_OK) return used + count < HEADER_LIMIT ? 0 : 431;
  if (result != HPE_PAUSED || p->parser.http_major != 1 || p->parser.http_minor > 1 ||
      p->parser.upgrade || (p->parser.flags & F_TRANSFER_ENCODING) || p->parser.content_length)
    return 400;
  return p->parser.method == HTTP_GET || p->parser.method == HTTP_HEAD ? 200 : 405;
}
