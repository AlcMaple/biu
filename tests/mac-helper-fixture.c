#include "../mac-helper/Capture.h"
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static uint64_t start;
static uint32_t count;
static uint32_t seed;

int32_t BiuStart(double *rate) {
    count = 0;
    seed = 73;
    *rate = 48000;
    start = clock_gettime_nsec_np(CLOCK_MONOTONIC);
    fprintf(stderr, "fixture:start\n");
    return 0;
}

int32_t BiuRead(float *output, uint32_t size) {
    uint32_t target = (clock_gettime_nsec_np(CLOCK_MONOTONIC) - start) * 48000 / 1000000000;
    if (getenv("BIU_TEST_CHANGE") && target > 48000) return -1;
    uint32_t n = target - count;
    if (n > size) n = size;
    for (uint32_t i = 0; i < n; i++) {
        seed = seed * 1664525u + 1013904223u;
        output[i] = ((float)(seed >> 8) / 8388608.f - 1.f) * .11f;
    }
    count += n;
    return (int32_t)n;
}

void BiuStop(void) {
    if (start) fprintf(stderr, "fixture:stop\n");
    start = 0;
}
