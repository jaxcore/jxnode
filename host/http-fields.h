#ifndef JXNODE_HTTP_FIELDS_H
#define JXNODE_HTTP_FIELDS_H
#include <llhttp.h>
#include "quickjs.h"

enum { HEADER_LIMIT = 16384 };
typedef struct { uint16_t start, length; } jx_http_span;
typedef struct {
  llhttp_t parser;
  const char *header;
  jx_http_span token, local_fields[16], *fields;
  size_t field_count, field_capacity;
} jx_http_parser;

void jx_http_settings_init(llhttp_settings_t *settings);
/* Initialize a zeroed parser before feeding consecutive portions of one header. */
void jx_http_parser_init(jx_http_parser *p, const llhttp_settings_t *settings);
void jx_http_parser_free(jx_http_parser *p);
/* Return 0 for incomplete input, otherwise the HTTP status. */
int jx_http_parse(jx_http_parser *p, const char *base, size_t used, size_t count);
JSValue jx_http_fields(JSContext *ctx, const jx_http_parser *p);
#endif
