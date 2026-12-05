#include "ShakeDetector.h"

#include <math.h>

namespace quest {
namespace {
constexpr float MotionThresholdG = 0.50f;
constexpr float PeakProminenceG = 0.30f;
// Calm is measured on raw samples, not on the gravity filter, which lags after a saturated shake.
constexpr float StillNormToleranceG = 0.10f;
constexpr float StillSampleDeltaG = 0.08f;
// Sustained intensity: exponentially weighted time spent above StrongMotionG.
constexpr float StrongMotionG = 1.50f;
constexpr float StrongWindowMs = 500.0f;
constexpr float MinStrongMs = 100.0f;
constexpr uint32_t QuietDurationMs = 300;
constexpr uint32_t MinVariationSeparationMs = 120;
constexpr uint32_t MinGestureSpanMs = 350;
constexpr uint32_t MaxGestureWindowMs = 800;
constexpr uint32_t DebounceMs = 450;
constexpr uint32_t MaxSampleGapMs = 100;

float magnitude(const Acceleration &value) {
    return sqrtf(value.x * value.x + value.y * value.y + value.z * value.z);
}

bool finite(const Acceleration &value) {
    return isfinite(value.x) && isfinite(value.y) && isfinite(value.z);
}

#if QUEST_SHAKE_DIAGNOSTICS
void recordDiagnostic(ShakeDetector::Diagnostic &diagnostic,
                      ShakeDetector::DiagnosticKind kind, float activityG,
                      float peakG, float variationG, uint32_t spanMs, uint8_t variations) {
    if (diagnostic.kind == ShakeDetector::DiagnosticKind::None) {
        diagnostic.kind = kind;
        diagnostic.activityG = activityG;
        diagnostic.peakG = peakG;
        diagnostic.variationG = variationG;
        diagnostic.spanMs = spanMs;
        diagnostic.variations = variations;
    }
}
#endif
}

void ShakeDetector::reset() {
    gravity_ = previousAcceleration_ = {};
    strongMs_ = 0.0f;
    previousMs_ = quietMs_ = lastGestureMs_ = candidateStartedMs_ = 0;
    firstVariationMs_ = lastVariationMs_ = 0;
    peakProjectionG_ = 0.0f;
    shakeAxis_ = {};
    peakMs_ = 0;
    variationCount_ = 0;
    started_ = armed_ = gestureSeen_ = candidateActive_ = false;
    trackingPositive_ = true;
#if QUEST_SHAKE_DIAGNOSTICS
    diagnostic_ = {};
#endif
}

#if QUEST_SHAKE_DIAGNOSTICS
bool ShakeDetector::takeDiagnostic(Diagnostic &diagnostic) {
    if (diagnostic_.kind == DiagnosticKind::None) { return false; }
    diagnostic = diagnostic_;
    diagnostic.strongMs = strongMs_;
    diagnostic_ = {};
    return true;
}
#endif

bool ShakeDetector::update(uint32_t nowMs, const Acceleration &acceleration) {
#if QUEST_SHAKE_DIAGNOSTICS
    diagnostic_ = {};
#endif
    if (!finite(acceleration)) {
        reset();
        return false;
    }
    if (!started_) {
        gravity_ = previousAcceleration_ = acceleration;
        previousMs_ = nowMs;
        started_ = true;
        return false;
    }

    const uint32_t elapsedMs = nowMs - previousMs_;
    previousMs_ = nowMs;
    if (!elapsedMs || elapsedMs > MaxSampleGapMs) {
#if QUEST_SHAKE_DIAGNOSTICS
        if (candidateActive_) {
            recordDiagnostic(diagnostic_, DiagnosticKind::RejectedGap, 0.0f, 0.0f, 0.0f,
                             nowMs - candidateStartedMs_, variationCount_);
        }
#endif
        gravity_ = previousAcceleration_ = acceleration;
        strongMs_ = 0.0f;
        quietMs_ = 0;
        variationCount_ = 0;
        armed_ = candidateActive_ = false;
        return false;
    }

    const float seconds = elapsedMs * 0.001f;
    const Acceleration delta = {
        acceleration.x - previousAcceleration_.x,
        acceleration.y - previousAcceleration_.y,
        acceleration.z - previousAcceleration_.z
    };
    previousAcceleration_ = acceleration;
    const float totalG = magnitude(acceleration);
    const bool quiet = fabsf(totalG - 1.0f) <= StillNormToleranceG &&
                       magnitude(delta) <= StillSampleDeltaG;
    // A still device measures gravity directly; this clears the filter lag left by a shake.
    if (quiet) { gravity_ = acceleration; }

    const Acceleration motion = {
        acceleration.x - gravity_.x,
        acceleration.y - gravity_.y,
        acceleration.z - gravity_.z
    };
    const float motionG = magnitude(motion);
    const float projectionG = motion.x * shakeAxis_.x + motion.y * shakeAxis_.y +
                              motion.z * shakeAxis_.z;
    const float gravityBlend = seconds / (0.25f + seconds);
    gravity_.x += gravityBlend * motion.x;
    gravity_.y += gravityBlend * motion.y;
    gravity_.z += gravityBlend * motion.z;
    strongMs_ = strongMs_ * (StrongWindowMs / (StrongWindowMs + elapsedMs)) +
                (motionG >= StrongMotionG ? float(elapsedMs) : 0.0f);

    if (quiet) {
        const uint32_t remaining = QuietDurationMs - quietMs_;
        quietMs_ += elapsedMs < remaining ? elapsedMs : remaining;
    } else {
        quietMs_ = 0;
    }

    if (candidateActive_ && quietMs_ >= QuietDurationMs) {
#if QUEST_SHAKE_DIAGNOSTICS
        recordDiagnostic(diagnostic_, DiagnosticKind::RejectedCalm, motionG, 0.0f, 0.0f,
                         nowMs - candidateStartedMs_, variationCount_);
#endif
        candidateActive_ = false;
        variationCount_ = 0;
    }

    if (!armed_ && quietMs_ >= QuietDurationMs &&
        (!gestureSeen_ || nowMs - lastGestureMs_ >= DebounceMs)) {
        armed_ = true;
        gestureSeen_ = false;
#if QUEST_SHAKE_DIAGNOSTICS
        recordDiagnostic(diagnostic_, DiagnosticKind::RearmedCalm, motionG, 0.0f, 0.0f, 0, 0);
#endif
    }

    if (!armed_) { return false; }

    if (candidateActive_ && nowMs - candidateStartedMs_ > MaxGestureWindowMs) {
#if QUEST_SHAKE_DIAGNOSTICS
        recordDiagnostic(diagnostic_, DiagnosticKind::RejectedWindow, motionG,
                         fabsf(peakProjectionG_), 0.0f,
                         nowMs - candidateStartedMs_, variationCount_);
#endif
        // Stay armed: an expired candidate during continued shaking must not block the next one.
        candidateActive_ = false;
        variationCount_ = 0;
        return false;
    }

    if (!candidateActive_) {
        if (motionG < MotionThresholdG) { return false; }
        candidateActive_ = true;
        candidateStartedMs_ = nowMs;
        shakeAxis_.x = motion.x / motionG;
        shakeAxis_.y = motion.y / motionG;
        shakeAxis_.z = motion.z / motionG;
        peakProjectionG_ = motionG;
        trackingPositive_ = true;
        peakMs_ = nowMs;
        return false;
    }

    const bool moreExtreme = trackingPositive_ ?
        projectionG > peakProjectionG_ : projectionG < peakProjectionG_;
    if (moreExtreme) {
        peakProjectionG_ = projectionG;
        peakMs_ = nowMs;
    }
    const float prominenceG = trackingPositive_ ?
        peakProjectionG_ - projectionG : projectionG - peakProjectionG_;
    if (prominenceG >= PeakProminenceG) {
        const bool sufficientlySeparated = variationCount_ == 0 ||
            peakMs_ - lastVariationMs_ >= MinVariationSeparationMs;
        const float variationPeakG = fabsf(peakProjectionG_);
        if (variationPeakG >= MotionThresholdG && sufficientlySeparated) {
            if (!variationCount_) { firstVariationMs_ = peakMs_; }
            lastVariationMs_ = peakMs_;
            if (variationCount_ < 3) { ++variationCount_; }
#if QUEST_SHAKE_DIAGNOSTICS
            recordDiagnostic(diagnostic_, DiagnosticKind::Variation, motionG, variationPeakG,
                             prominenceG, nowMs - candidateStartedMs_, variationCount_);
#endif
        }
        trackingPositive_ = !trackingPositive_;
        peakProjectionG_ = projectionG;
        peakMs_ = nowMs;
    }
    // Three variations prove oscillation; sustained intensity separates a shake from handling.
    if (variationCount_ >= 3 && lastVariationMs_ - firstVariationMs_ >= MinGestureSpanMs &&
        strongMs_ >= MinStrongMs) {
        armed_ = false;
        gestureSeen_ = true;
        lastGestureMs_ = nowMs;
        quietMs_ = 0;
#if QUEST_SHAKE_DIAGNOSTICS
        diagnostic_.kind = DiagnosticKind::Gesture;
        diagnostic_.activityG = motionG;
        diagnostic_.peakG = fabsf(projectionG);
        diagnostic_.variationG = 0.0f;
        diagnostic_.spanMs = lastVariationMs_ - firstVariationMs_;
        diagnostic_.variations = variationCount_;
#endif
        candidateActive_ = false;
        variationCount_ = 0;
        return true;
    }
    return false;
}
}
