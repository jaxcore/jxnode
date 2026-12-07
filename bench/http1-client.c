/* HTTP/1.1 benchmark client. One active transfer per lane; no pipelining. */
#include <curl/curl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

enum { LANES = 16 };
static const char expected[] = "Hello World\n";

static size_t check_body(char *data, size_t size, size_t count, void *opaque) {
    size_t n = size * count, *used = opaque;
    if (n > sizeof(expected) - 1 - *used || memcmp(data, expected + *used, n))
        return 0;
    *used += n;
    return n;
}

static double now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec / 1e9;
}

static void check(CURLMcode rc) {
    if (rc != CURLM_OK) {
        fprintf(stderr, "%s\n", curl_multi_strerror(rc));
        exit(1);
    }
}

int main(int argc, char **argv) {
    if (argc != 4 || (strcmp(argv[2], "close") && strcmp(argv[2], "reuse"))) return 2;
    int total = atoi(argv[3]);
    if (total < LANES || curl_global_init(CURL_GLOBAL_DEFAULT)) return 2;
    int close_each = !strcmp(argv[2], "close");
    struct curl_slist *headers = curl_slist_append(NULL, close_each ? "Connection: close" : "Connection: keep-alive");
    CURLM *multi = curl_multi_init();
    CURL *handles[LANES];
    size_t body_size[LANES] = {0};
    if (!headers || !multi) return 1;
    check(curl_multi_setopt(multi, CURLMOPT_MAX_HOST_CONNECTIONS, (long)LANES));
    for (int i = 0; i < LANES; i++) {
        CURL *h = handles[i] = curl_easy_init();
        if (!h) return 1;
        curl_easy_setopt(h, CURLOPT_URL, argv[1]);
        curl_easy_setopt(h, CURLOPT_NOPROXY, "*");
        curl_easy_setopt(h, CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
        curl_easy_setopt(h, CURLOPT_HTTPHEADER, headers);
        curl_easy_setopt(h, CURLOPT_TIMEOUT_MS, 10000L);
        curl_easy_setopt(h, CURLOPT_FRESH_CONNECT, (long)close_each);
        curl_easy_setopt(h, CURLOPT_FORBID_REUSE, (long)close_each);
        curl_easy_setopt(h, CURLOPT_WRITEFUNCTION, check_body);
        curl_easy_setopt(h, CURLOPT_WRITEDATA, &body_size[i]);
        curl_easy_setopt(h, CURLOPT_PRIVATE, &body_size[i]);
        check(curl_multi_add_handle(multi, h));
    }
    int started = LANES, finished = 0;
    long connections = 0;
    double start = now();
    while (finished < total) {
        int running, queued;
        check(curl_multi_perform(multi, &running));
        CURLMsg *msg;
        int added = 0;
        while ((msg = curl_multi_info_read(multi, &queued))) {
            if (msg->msg != CURLMSG_DONE) continue;
            CURL *h = msg->easy_handle;
            long status, version, opened;
            size_t *used;
            curl_easy_getinfo(h, CURLINFO_PRIVATE, &used);
            curl_easy_getinfo(h, CURLINFO_RESPONSE_CODE, &status);
            curl_easy_getinfo(h, CURLINFO_HTTP_VERSION, &version);
            curl_easy_getinfo(h, CURLINFO_NUM_CONNECTS, &opened);
            if (msg->data.result || status != 200 || version != CURL_HTTP_VERSION_1_1 ||
                *used != sizeof(expected) - 1) {
                fprintf(stderr, "Transfer failed: %s, HTTP status %ld\n", curl_easy_strerror(msg->data.result), status);
                return 1;
            }
            connections += opened;
            finished++;
            check(curl_multi_remove_handle(multi, h));
            if (started < total) {
                started++;
                *used = 0;
                check(curl_multi_add_handle(multi, h));
                added = 1;
            }
        }
        if (!added && finished < total) check(curl_multi_poll(multi, NULL, 0, 1000, NULL));
    }
    double elapsed = now() - start;
    if (connections != (close_each ? total : LANES)) {
        fprintf(stderr, "Unexpected TCP connection count: %ld\n", connections);
        return 1;
    }
    printf("%.2f %ld\n", total / elapsed, connections);
    for (int i = 0; i < LANES; i++) curl_easy_cleanup(handles[i]);
    curl_multi_cleanup(multi);
    curl_slist_free_all(headers);
    curl_global_cleanup();
    return 0;
}
