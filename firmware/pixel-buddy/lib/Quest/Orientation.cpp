#include "Orientation.h"

#include <math.h>

namespace quest {
namespace {
constexpr uint32_t StableMs = 1000;
constexpr uint32_t MaxSampleGapMs = 200;
constexpr float MinPlanarG = 0.7f;
constexpr float MaxShakeG = 0.25f;
// Gravity must lie within about 30 degrees of an edge; the band between edges keeps the current turn.
constexpr float EdgeCosine = 0.87f;
}

void rotateFrame(const Frame &source, uint8_t quarterTurns, Frame &target) {
    const uint8_t turns = quarterTurns & 3;
    for (unsigned y = 0; y < 8; ++y) {
        for (unsigned x = 0; x < 8; ++x) {
            unsigned targetX = x;
            unsigned targetY = y;
            if (turns == 1) { targetX = 7 - y; targetY = x; }
            else if (turns == 2) { targetX = 7 - x; targetY = 7 - y; }
            else if (turns == 3) { targetX = y; targetY = 7 - x; }
            target.pixels[targetY * 8 + targetX] = source.pixels[y * 8 + x];
        }
    }
}

Acceleration toContent(const Acceleration &physical, uint8_t quarterTurns) {
    Acceleration content = physical;
    for (uint8_t turn = 0; turn < (quarterTurns & 3); ++turn) {
        const float x = content.x;
        content.x = content.y;
        content.y = -x;
    }
    return content;
}

uint8_t selectDisplayTurns(uint8_t fixedTurns, bool finalActive, bool autoOriented, uint8_t autoTurns) {
    return (!finalActive && autoOriented ? autoTurns : fixedTurns) & 3;
}

void OrientationTracker::update(uint32_t nowMs, const Acceleration &gravity) {
    const uint32_t gapMs = nowMs - lastMs_;
    lastMs_ = nowMs;
    const float planar = sqrtf(gravity.x * gravity.x + gravity.y * gravity.y);
    const float total = sqrtf(planar * planar + gravity.z * gravity.z);
    if (!isfinite(total) || gapMs > MaxSampleGapMs || fabsf(total - 1.0f) > MaxShakeG || planar < MinPlanarG) {
        candidate_ = 0xFF;
        return;
    }
    uint8_t candidate;
    if (fabsf(gravity.y) >= planar * EdgeCosine) {
        candidate = gravity.y > 0.0f ? 0 : 2;
    } else if (fabsf(gravity.x) >= planar * EdgeCosine) {
        candidate = gravity.x < 0.0f ? 1 : 3;
    } else {
        candidate_ = 0xFF;
        return;
    }
    if (candidate == turns_) {
        candidate_ = 0xFF;
    } else if (candidate != candidate_) {
        candidate_ = candidate;
        candidateSinceMs_ = nowMs;
    } else if (nowMs - candidateSinceMs_ >= StableMs) {
        turns_ = candidate;
        candidate_ = 0xFF;
    }
}

}
