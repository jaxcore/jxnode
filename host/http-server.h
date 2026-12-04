#ifndef JXNODE_HTTP_SERVER_H
#define JXNODE_HTTP_SERVER_H
#include "spawn.h"
int http_server_add_natives(JSContext *ctx, JSValueConst natives, uv_loop_t *loop,
                            spawn_dispatch_fn callback);
#endif
