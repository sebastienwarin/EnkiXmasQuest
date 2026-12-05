#pragma once

#include "Quest.h"

#ifndef QUEST_SHAKE_DIAGNOSTICS
#define QUEST_SHAKE_DIAGNOSTICS 0
#endif

namespace quest {

class ShakeDetector {
public:
    bool update(uint32_t nowMs, const Acceleration &acceleration);
    void reset();

#if QUEST_SHAKE_DIAGNOSTICS
    enum class DiagnosticKind : uint8_t {
        None,
        Variation,
        RejectedCalm,
        RejectedWindow,
        RejectedGap,
        RearmedCalm,
        Gesture
    };

    struct Diagnostic {
        DiagnosticKind kind = DiagnosticKind::None;
        float activityG = 0.0f;
        float peakG = 0.0f;
        float variationG = 0.0f;
        uint32_t spanMs = 0;
        uint8_t variations = 0;
        float strongMs = 0.0f;
    };

    bool takeDiagnostic(Diagnostic &diagnostic);

    struct StateSnapshot {
        bool armed;
        bool candidateActive;
        uint8_t variations;
    };

    StateSnapshot snapshot() const { return {armed_, candidateActive_, variationCount_}; }
#endif

private:
    Acceleration gravity_ = {};
    Acceleration previousAcceleration_ = {};
    float strongMs_ = 0.0f;
    uint32_t previousMs_ = 0;
    uint32_t quietMs_ = 0;
    uint32_t lastGestureMs_ = 0;
    uint32_t candidateStartedMs_ = 0;
    uint32_t firstVariationMs_ = 0;
    uint32_t lastVariationMs_ = 0;
    float peakProjectionG_ = 0.0f;
    Acceleration shakeAxis_ = {};
    uint32_t peakMs_ = 0;
    uint8_t variationCount_ = 0;
    bool started_ = false;
    bool armed_ = false;
    bool gestureSeen_ = false;
    bool trackingPositive_ = true;
    bool candidateActive_ = false;
#if QUEST_SHAKE_DIAGNOSTICS
    Diagnostic diagnostic_ = {};
#endif
};

}
