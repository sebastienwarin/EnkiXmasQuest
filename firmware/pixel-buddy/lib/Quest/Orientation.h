#pragma once

#include "Display.h"

namespace quest {

// Quarter turns are clockwise as seen on the matrix (x right, y down).
void rotateFrame(const Frame &source, uint8_t quarterTurns, Frame &target);
// Converts a matrix-space acceleration into the coordinates of content rotated by quarterTurns.
Acceleration toContent(const Acceleration &physical, uint8_t quarterTurns);
// The finale always uses the fixed reference rotation; auto-orientation only applies outside it.
uint8_t selectDisplayTurns(uint8_t fixedTurns, bool finalActive, bool autoOriented, uint8_t autoTurns);

// Picks the quarter turn that keeps content upright when the matrix stands roughly vertical.
class OrientationTracker {
public:
    explicit OrientationTracker(uint8_t quarterTurns = 0) : turns_(quarterTurns & 3) {}
    void update(uint32_t nowMs, const Acceleration &gravity);
    uint8_t quarterTurns() const { return turns_; }

private:
    uint8_t turns_;
    uint8_t candidate_ = 0xFF;
    uint32_t candidateSinceMs_ = 0;
    uint32_t lastMs_ = 0;
};

}
