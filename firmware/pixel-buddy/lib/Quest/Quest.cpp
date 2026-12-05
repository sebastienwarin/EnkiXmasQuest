#include "Quest.h"

#include <math.h>

namespace quest {
namespace {
constexpr float GravityFilterSeconds = 0.25f;
constexpr float ShakeThresholdG = 0.50f;
constexpr float QuietThresholdG = 0.18f;
constexpr uint32_t QuietDurationMs = 250;
constexpr uint32_t ChangeCooldownMs = 600;
constexpr uint32_t ShakeDurationMs = 20;
constexpr uint32_t TransitionDurationMs = 80;

float clampPosition(float position) {
    return fmaxf(0.0f, fminf(7.0f, position));
}

float velocity(float tilt) {
    if (fabsf(tilt) < 0.08f) {
        return 0.0f;
    }
    return fmaxf(-10.0f, fminf(10.0f, tilt * 14.0f));
}
}

uint8_t Game::pixelX() const {
    return static_cast<uint8_t>(playerX_ + 0.5f);
}

uint8_t Game::pixelY() const {
    return static_cast<uint8_t>(playerY_ + 0.5f);
}

void Game::update(uint32_t nowMs, const Acceleration &acceleration) {
    if (!isfinite(acceleration.x) || !isfinite(acceleration.y) || !isfinite(acceleration.z)) {
        holdMs_ = 0;
        quietMs_ = 0;
        shakeMs_ = 0;
        transitionMs_ = 0;
        shakeArmed_ = false;
        started_ = false;
        return;
    }
    if (!started_) {
        previousMs_ = nowMs;
        gravity_ = acceleration;
        started_ = true;
        return;
    }
    const uint32_t elapsedMs = nowMs - previousMs_;
    previousMs_ = nowMs;
    transitionMs_ = elapsedMs >= transitionMs_ ? 0 : transitionMs_ - elapsedMs;
    if (elapsedMs > 100) {
        holdMs_ = 0;
        quietMs_ = 0;
        shakeMs_ = 0;
        shakeArmed_ = false;
        gravity_ = acceleration;
        filteredX_ = 0.0f;
        filteredY_ = 0.0f;
        return;
    }
    const float magnitude = sqrtf(acceleration.x * acceleration.x +
                                  acceleration.y * acceleration.y +
                                  acceleration.z * acceleration.z);
    const float seconds = elapsedMs * 0.001f;
    const float motionX = acceleration.x - gravity_.x;
    const float motionY = acceleration.y - gravity_.y;
    const float motionZ = acceleration.z - gravity_.z;
    const float motion = sqrtf(motionX * motionX + motionY * motionY + motionZ * motionZ);
    const float gravityBlend = seconds / (GravityFilterSeconds + seconds);
    gravity_.x += gravityBlend * motionX;
    gravity_.y += gravityBlend * motionY;
    gravity_.z += gravityBlend * motionZ;
    if (state_ != State::Locked) {
        if (motion < QuietThresholdG && fabsf(magnitude - 1.0f) < 0.25f) {
            if (quietMs_ < QuietDurationMs) { quietMs_ += elapsedMs; }
            if (quietMs_ >= QuietDurationMs && nowMs - lastChangeMs_ >= ChangeCooldownMs) {
                shakeArmed_ = true;
            }
        } else {
            quietMs_ = 0;
        }
        if (shakeArmed_ && motion >= ShakeThresholdG) {
            shakeMs_ += elapsedMs;
        } else {
            shakeMs_ = 0;
        }
        if (shakeArmed_ && shakeMs_ >= ShakeDurationMs) {
            state_ = state_ == State::Color ? State::Digit :
                     state_ == State::Digit ? State::Letter : State::Color;
            lastChangeMs_ = nowMs;
            shakeArmed_ = false;
            quietMs_ = 0;
            shakeMs_ = 0;
            transitionMs_ = TransitionDurationMs;
        }
        return;
    }

    const float blend = seconds / (0.10f + seconds);
    filteredX_ += blend * (acceleration.x - filteredX_);
    filteredY_ += blend * (acceleration.y - filteredY_);
    playerX_ = clampPosition(playerX_ + velocity(filteredX_) * seconds);
    playerY_ = clampPosition(playerY_ + velocity(filteredY_) * seconds);

    if (pixelX() == TargetX && pixelY() == TargetY && fabsf(magnitude - 1.0f) < 0.25f) {
        holdMs_ += elapsedMs;
        if (holdMs_ >= HoldDurationMs) {
            holdMs_ = HoldDurationMs;
            state_ = State::Color;
            lastChangeMs_ = nowMs;
            quietMs_ = 0;
            shakeMs_ = 0;
            shakeArmed_ = false;
            gravity_ = acceleration;
        }
    } else {
        holdMs_ = 0;
    }
}

}