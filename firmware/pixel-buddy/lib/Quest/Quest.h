#pragma once

#include <stdint.h>

namespace quest {

struct Acceleration {
    float x;
    float y;
    float z;
};

enum class State : uint8_t { Locked, Color, Digit, Letter };

class Game {
public:
    void update(uint32_t nowMs, const Acceleration &acceleration);
    State state() const { return state_; }
    float playerX() const { return playerX_; }
    float playerY() const { return playerY_; }
    uint8_t pixelX() const;
    uint8_t pixelY() const;
    float progress() const { return holdMs_ / float(HoldDurationMs); }
    void revealClues() { state_ = State::Color; }
    bool transitioning() const { return transitionMs_ != 0; }
    static constexpr uint8_t TargetX = 3;
    static constexpr uint8_t TargetY = 3;
    static constexpr uint32_t HoldDurationMs = 5000;

private:
    State state_ = State::Locked;
    float playerX_ = 1.0f;
    float playerY_ = 6.0f;
    float filteredX_ = 0.0f;
    float filteredY_ = 0.0f;
    Acceleration gravity_ = {};
    uint32_t previousMs_ = 0;
    uint32_t lastChangeMs_ = 0;
    uint32_t holdMs_ = 0;
    uint32_t quietMs_ = 0;
    uint32_t shakeMs_ = 0;
    uint32_t transitionMs_ = 0;
    bool started_ = false;
    bool shakeArmed_ = false;
};

}