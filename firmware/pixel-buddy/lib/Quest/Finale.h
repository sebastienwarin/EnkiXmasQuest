#pragma once

#include <stdint.h>
#include "Display.h"

namespace quest {

// Grows only while the drawn tree stands upright: its top points to the ceiling.
// Acceleration is in matrix space (boardToMatrix), pointing to the physical floor; displayTurns is
// the fixed display rotation, so toContent() expresses it in tree coordinates (y down).
// update() returns true exactly once.
class UprightHold {
public:
    static constexpr uint32_t FillMs = 3000;
    static constexpr uint32_t DrainMs = 1500;
    explicit UprightHold(uint8_t displayTurns = 0) : turns_(displayTurns & 3) {}
    bool update(uint32_t nowMs, const Acceleration &acceleration, bool valid);
    void reset();
    float progress() const;
    bool upright() const { return upright_; }
    bool completed() const { return completed_; }

private:
    uint8_t turns_;
    uint32_t lastMs_ = 0;
    uint32_t levelMs_ = 0;
    Acceleration filtered_ = {};
    bool started_ = false;
    bool filterReady_ = false;
    bool upright_ = false;
    bool completed_ = false;
};

// Fixed-orientation Enki green tree lit from the bottom row up to the top as progress goes 0..1.
void renderTreeGrowth(float progress, Frame &frame);

class WhiteSparkle {
public:
    explicit WhiteSparkle(uint32_t seed = 1);
    void setSeed(uint32_t seed);
    void begin(uint32_t nowMs);
    void render(uint32_t nowMs, Frame &frame);
    size_t targetCount() const;
    uint8_t lastRenewed() const { return lastRenewed_; }

private:
    uint32_t random();
    void setTarget(size_t index, uint8_t value);
    uint32_t seed_;
    uint32_t random_;
    uint32_t lastCycleAt_ = 0;
    uint32_t lastRenderAt_ = 0;
    uint8_t current_[64] = {};
    uint8_t start_[64] = {};
    uint8_t destination_[64] = {};
    uint16_t elapsed_[64] = {};
    uint16_t duration_[64] = {};
    uint8_t lastRenewed_ = 0;
    bool started_ = false;
};
}