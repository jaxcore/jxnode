#ifndef JXNODE_WORKER_EXPERIMENT_H
#define JXNODE_WORKER_EXPERIMENT_H
#include "spawn.h"
int worker_experiment_install(JSContext *ctx, JSValueConst natives, uv_loop_t *loop,
                              spawn_dispatch_fn dispatch);
#endif
