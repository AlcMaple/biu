#include <stdint.h>
#include <stdbool.h>

int32_t BiuStart(double *sampleRate);
int32_t BiuRead(float *target, uint32_t capacity);
void BiuStop(void);
