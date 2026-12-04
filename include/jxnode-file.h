#pragma once
#include "qjsnapi.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Install on a host-owned namespace before running application code. The
 * trusted root must already exist. On error, a JS exception is pending. */
QJSNAPI_EXTERN int jxnode_install_file(JSContext *ctx, JSValueConst jaxcore,
                                      const char *root);

/* Install the direct file binding on a context owned by host. */
QJSNAPI_EXTERN int jxnode_install_host_file(JSContext *ctx, qjsnapi_host *host,
                                           JSValueConst jaxcore, const char *root);

#ifdef __cplusplus
}
#endif
