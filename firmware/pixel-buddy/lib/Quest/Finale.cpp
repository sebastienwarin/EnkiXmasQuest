#include "Finale.h"

#include <math.h>
#include <string.h>

#include "Orientation.h"

namespace quest {
namespace {
// Cosine between the tree's downward axis (content +y) and the measured gravity:
// cos(30 deg) to enter, cos(40 deg) to stay upright.
constexpr float EnterUprightCosine = 0.8660f;
constexpr float ExitUprightCosine = 0.7660f;
constexpr float MinMagnitudeSquared = 0.3025f;
constexpr float MaxMagnitudeSquared = 2.1025f;
constexpr uint32_t MaxSampleGapMs = 100;
constexpr float FilterTauMs = 60.0f;
constexpr uint32_t RenewalMs = 333;
constexpr uint32_t TreeColor = 0x22CC66;
constexpr uint32_t TreeShadow = 0x020C06;
constexpr uint8_t TreeRows[8] = {0x18, 0x3C, 0x7E, 0x3C, 0x7E, 0xFF, 0x18, 0x18};

bool finiteAcceleration(const Acceleration &value) {
    return isfinite(value.x) && isfinite(value.y) && isfinite(value.z);
}

uint32_t blend(uint32_t from, uint32_t to, float amount) {
    uint32_t result = 0;
    for (unsigned shift = 0; shift <= 16; shift += 8) {
        const float a = float((from >> shift) & 0xFF);
        const float b = float((to >> shift) & 0xFF);
        result |= uint32_t(a + (b - a) * amount + 0.5f) << shift;
    }
    return result;
}
}

bool UprightHold::update(uint32_t nowMs, const Acceleration &acceleration, bool valid) {
    const uint32_t elapsed = started_ ? nowMs - lastMs_ : 0;
    started_ = true;
    lastMs_ = nowMs;
    if (completed_) { return false; }
    const float magnitudeSquared = acceleration.x * acceleration.x +
        acceleration.y * acceleration.y + acceleration.z * acceleration.z;
    const bool usable = valid && finiteAcceleration(acceleration) &&
        magnitudeSquared >= MinMagnitudeSquared && magnitudeSquared <= MaxMagnitudeSquared &&
        (!filterReady_ || elapsed <= MaxSampleGapMs);
    if (!usable) {
        filterReady_ = false;
        upright_ = false;
    } else {
        if (!filterReady_) {
            filtered_ = acceleration;
            filterReady_ = true;
        } else {
            const float k = float(elapsed) / (FilterTauMs + float(elapsed));
            filtered_.x += (acceleration.x - filtered_.x) * k;
            filtered_.y += (acceleration.y - filtered_.y) * k;
            filtered_.z += (acceleration.z - filtered_.z) * k;
        }
        const float magnitude = sqrtf(filtered_.x * filtered_.x + filtered_.y * filtered_.y +
                                      filtered_.z * filtered_.z);
        const float down = toContent(filtered_, turns_).y;
        const float cosine = magnitude > 0.0f ? down / magnitude : -1.0f;
        upright_ = cosine >= (upright_ ? ExitUprightCosine : EnterUprightCosine);
    }
    if (upright_) {
        // A stalled loop never credits more than one sample gap of growth.
        levelMs_ += elapsed < MaxSampleGapMs ? elapsed : MaxSampleGapMs;
    } else {
        const uint32_t drain = uint32_t((uint64_t(elapsed) * FillMs) / DrainMs);
        levelMs_ = drain >= levelMs_ ? 0 : levelMs_ - drain;
    }
    if (levelMs_ < FillMs) { return false; }
    levelMs_ = FillMs;
    completed_ = true;
    return true;
}

void UprightHold::reset() {
    *this = UprightHold(turns_);
}

float UprightHold::progress() const {
    return float(levelMs_) / float(FillMs);
}

void renderTreeGrowth(float progress, Frame &frame) {
    memset(frame.pixels, 0, sizeof(frame.pixels));
    if (!isfinite(progress) || progress < 0) { progress = 0; }
    if (progress > 1) { progress = 1; }
    const float litRows = progress * 8.0f;
    for (unsigned y = 0; y < 8; ++y) {
        float amount = litRows - float(7 - y);
        if (amount < 0) { amount = 0; }
        if (amount > 1) { amount = 1; }
        const uint32_t color = blend(TreeShadow, TreeColor, amount);
        for (unsigned x = 0; x < 8; ++x) {
            if (TreeRows[y] & (0x80 >> x)) { frame.pixels[y * 8 + x] = color; }
        }
    }
}
WhiteSparkle::WhiteSparkle(uint32_t seed) : seed_(seed ? seed : 1), random_(seed_) {}

void WhiteSparkle::setSeed(uint32_t seed) {
    seed_ = seed ? seed : 1;
    random_ = seed_;
}

uint32_t WhiteSparkle::random() {
    uint32_t value = random_;
    value ^= value << 13;
    value ^= value >> 17;
    value ^= value << 5;
    random_ = value ? value : 1;
    return random_;
}

void WhiteSparkle::setTarget(size_t index, uint8_t value) {
    start_[index] = current_[index];
    destination_[index] = value;
    elapsed_[index] = 0;
    duration_[index] = uint16_t(200 + random() % 151);
}

void WhiteSparkle::begin(uint32_t nowMs) {
    random_ = seed_;
    memset(current_, 0, sizeof(current_));
    memset(start_, 0, sizeof(start_));
    memset(destination_, 0, sizeof(destination_));
    memset(elapsed_, 0, sizeof(elapsed_));
    memset(duration_, 0, sizeof(duration_));
    for (unsigned count = 0; count < 20; ++count) {
        size_t index;
        do { index = random() % 64; } while (destination_[index]);
        destination_[index] = uint8_t(198 + random() % 58);
        current_[index] = start_[index] = destination_[index];
    }
    lastCycleAt_ = lastRenderAt_ = nowMs;
    lastRenewed_ = 0;
    started_ = true;
}

size_t WhiteSparkle::targetCount() const {
    size_t count = 0;
    for (uint8_t value : destination_) { if (value) { ++count; } }
    return count;
}

void WhiteSparkle::render(uint32_t nowMs, Frame &frame) {
    if (!started_) { begin(nowMs); }
    const uint32_t delta = nowMs - lastRenderAt_;
    lastRenderAt_ = nowMs;
    for (size_t index = 0; index < 64; ++index) {
        if (elapsed_[index] < duration_[index]) {
            const uint32_t next = uint32_t(elapsed_[index]) + delta;
            elapsed_[index] = uint16_t(next > duration_[index] ? duration_[index] : next);
            const int difference = int(destination_[index]) - int(start_[index]);
            current_[index] = uint8_t(int(start_[index]) + difference * elapsed_[index] / duration_[index]);
        }
    }
    lastRenewed_ = 0;
    if (nowMs - lastCycleAt_ >= RenewalMs) {
        lastCycleAt_ = nowMs;
        lastRenewed_ = uint8_t(3 + random() % 3);
        size_t changed = 0;
        while (changed < lastRenewed_) {
            const size_t index = random() % 64;
            if (!destination_[index]) { continue; }
            setTarget(index, 0);
            ++changed;
        }
        changed = 0;
        while (changed < lastRenewed_) {
            const size_t index = random() % 64;
            if (destination_[index] || current_[index]) { continue; }
            setTarget(index, uint8_t(198 + random() % 58));
            ++changed;
        }
    }
    for (size_t index = 0; index < 64; ++index) {
        const uint32_t level = current_[index];
        frame.pixels[index] = (level << 16) | (level << 8) | level;
    }
}
}