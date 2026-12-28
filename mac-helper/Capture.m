#import "Capture.h"
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#include <stdatomic.h>
#include <mach/mach_time.h>

// Core Audio 回调不分配内存或等锁。主线程若超时，宁可终止本轮也不拼接断音。
enum { capacity = 262144 };
static struct {
    AudioObjectID tap, device, output;
    AudioDeviceIOProcID io;
    Float64 rate;
    _Atomic uint32_t read, write;
    atomic_bool invalid;
    _Atomic uint64_t deadline;
    float mono[capacity];
} stream;

static AudioObjectID outputID(void) {
    AudioObjectID id = 0;
    AudioObjectPropertyAddress key = { kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, 0 };
    UInt32 size = sizeof id;
    return AudioObjectGetPropertyData(kAudioObjectSystemObject, &key, 0, NULL, &size, &id) ? 0 : id;
}

static double deviceRate(void) {
    double hz = 0;
    AudioObjectPropertyAddress key = { kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, 0 };
    UInt32 size = sizeof hz;
    return AudioObjectGetPropertyData(stream.device, &key, 0, NULL, &size, &hz) ? 0 : hz;
}

static OSStatus samples(AudioDeviceID d, const AudioTimeStamp *now, const AudioBufferList *input,
                        const AudioTimeStamp *start, AudioBufferList *out, const AudioTimeStamp *end, void *ctx) {
    if (mach_continuous_time() >= atomic_load(&stream.deadline) || !input || !input->mNumberBuffers) return noErr;
    const AudioBuffer *first = &input->mBuffers[0];
    if (!first->mData || !first->mNumberChannels || first->mNumberChannels > 2) return noErr;
    uint32_t channels = first->mNumberChannels;
    uint32_t frames = first->mDataByteSize / (channels * sizeof(float));
    uint32_t w = atomic_load(&stream.write);
    if (frames > capacity - (w - atomic_load(&stream.read))) {
        atomic_store(&stream.invalid, true);
        return noErr;
    }
    const float *left = first->mData;
    const float *right = left;
    if (channels == 2) right++;
    else if (input->mNumberBuffers == 2 && input->mBuffers[1].mData &&
             input->mBuffers[1].mNumberChannels == 1 && input->mBuffers[1].mDataByteSize == first->mDataByteSize)
        right = input->mBuffers[1].mData;
    for (uint32_t i = 0; i < frames; i++)
        stream.mono[(w+i) % capacity] = (left[i*channels] + right[i*channels]) * .5f;
    atomic_store(&stream.write, w + frames);
    return noErr;
}

void BiuStop(void) {
    atomic_store(&stream.deadline, 0);
    if (stream.io) {
        AudioDeviceStop(stream.device, stream.io);
        AudioDeviceDestroyIOProcID(stream.device, stream.io);
        stream.io = NULL;
    }
    if (stream.device) AudioHardwareDestroyAggregateDevice(stream.device);
    if (stream.tap) AudioHardwareDestroyProcessTap(stream.tap);
    stream.device = stream.tap = stream.output = 0;
    atomic_store(&stream.read, 0);
    atomic_store(&stream.write, 0);
    atomic_store(&stream.invalid, false);
    memset(stream.mono, 0, sizeof(stream.mono));
}

int32_t BiuStart(double *sampleRate) {
    BiuStop();
    stream.output = outputID();
    if (!stream.output) return -2;
    CATapDescription *tap = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]];
    tap.private = YES;
    tap.muteBehavior = CATapUnmuted;
    OSStatus status = AudioHardwareCreateProcessTap(tap, &stream.tap);
    if (status) { BiuStop(); return -1; }
    NSDictionary *spec = @{
        @kAudioAggregateDeviceNameKey: @"Biu Mac 识曲助手",
        @kAudioAggregateDeviceUIDKey: NSUUID.UUID.UUIDString,
        @kAudioAggregateDeviceIsPrivateKey: @YES,
        @kAudioAggregateDeviceTapAutoStartKey: @YES,
        @kAudioAggregateDeviceTapListKey: @[@{
            @kAudioSubTapUIDKey: tap.UUID.UUIDString,
            @kAudioSubTapDriftCompensationKey: @YES
        }]
    };
    status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)spec, &stream.device);
    if (status) { BiuStop(); return -2; }
    stream.rate = deviceRate();
    AudioObjectPropertyAddress format = { kAudioDevicePropertyStreamFormat, kAudioDevicePropertyScopeInput, 0 };
    AudioStreamBasicDescription desc = {0};
    UInt32 size = sizeof desc;
    if (AudioObjectGetPropertyData(stream.device, &format, 0, NULL, &size, &desc) ||
        stream.rate < 8000 || stream.rate > 192000 || desc.mFormatID != kAudioFormatLinearPCM ||
        desc.mBitsPerChannel != 32 || !(desc.mFormatFlags & kAudioFormatFlagIsFloat)) {
        BiuStop(); return -2;
    }
    status = AudioDeviceCreateIOProcID(stream.device, samples, NULL, &stream.io);
    if (!status) {
        mach_timebase_info_data_t clock;
        mach_timebase_info(&clock);
        atomic_store(&stream.deadline, mach_continuous_time() + 15000000000ULL * clock.denom / clock.numer);
        status = AudioDeviceStart(stream.device, stream.io);
    }
    if (status) { BiuStop(); return -1; }
    *sampleRate = stream.rate;
    return 0;
}

int32_t BiuRead(float *target, uint32_t maxFrames) {
    if (atomic_load(&stream.invalid) || outputID() != stream.output || stream.rate != deviceRate()) return -1;
    uint32_t r = atomic_load(&stream.read);
    uint32_t available = MIN(maxFrames, atomic_load(&stream.write) - r);
    for (uint32_t i = 0; i < available; i++) target[i] = stream.mono[(r+i) % capacity];
    atomic_store(&stream.read, r+available);
    return (int32_t)available;
}
