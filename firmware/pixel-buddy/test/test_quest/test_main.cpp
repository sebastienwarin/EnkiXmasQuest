#ifdef ARDUINO
#include <Arduino.h>
#endif
#include <unity.h>
#include <math.h>
#include <string.h>
#include "Quest.h"
#include "Display.h"
#include "Control.h"
#include "Bulb.h"
#include "Light.h"
#include "Orientation.h"
#include "ShakeDetector.h"
#include "Finale.h"
#include "../../include/QuestConfig.h"
#ifndef ARDUINO
#include <ArduinoJson.h>
#include <fstream>
#include <string>
#endif
namespace {
uint32_t nowMs;

void tick(quest::Game &game, quest::Acceleration acceleration, unsigned count = 1) {
    for (unsigned index = 0; index < count; ++index) {
        nowMs += 20;
        game.update(nowMs, acceleration);
    }
}

void reachTarget(quest::Game &game) {
    game.update(nowMs, {0, 0, -1});
    for (unsigned index = 0; index < 400; ++index) {
        const float tiltX = (quest::Game::TargetX - game.playerX()) * 0.6f;
        const float tiltY = (quest::Game::TargetY - game.playerY()) * 0.6f;
        tick(game, {tiltX, tiltY, -1});
    }
}

void test_requires_target_and_hold() {
    nowMs = 0;
    quest::Game game;
    tick(game, {0, 0, -1}, 200);
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Locked), static_cast<int>(game.state()));
    reachTarget(game);
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Color), static_cast<int>(game.state()));
}

void test_shake_cycles_once_until_quiet() {
    nowMs = 0;
    quest::Game game;
    reachTarget(game);
    tick(game, {0, 0, -1}, 50);
    tick(game, {0, 0, -3});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Digit), static_cast<int>(game.state()));
    tick(game, {0, 0, -3}, 100);
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Digit), static_cast<int>(game.state()));
    tick(game, {0, 0, -1}, 50);
    tick(game, {0, 0, -3});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Letter), static_cast<int>(game.state()));
    tick(game, {0, 0, -1}, 50);
    tick(game, {0, 0, -3});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Color), static_cast<int>(game.state()));
}

void test_edges_and_timer_wrap() {
    nowMs = UINT32_MAX - 200;
    quest::Game game;
    tick(game, {-0.7f, 0.7f, -1}, 150);
    TEST_ASSERT_EQUAL_UINT8(0, game.pixelX());
    TEST_ASSERT_EQUAL_UINT8(7, game.pixelY());
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0, game.playerX());
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 7, game.playerY());
}

void test_small_shakes_in_all_directions_and_orientations() {
    const quest::Acceleration orientations[] = {{0, 0, -1}, {1, 0, 0}, {0, 1, 0}};
    const quest::Acceleration motions[] = {{0.65f, 0, 0}, {-0.65f, 0, 0},
        {0, 0.65f, 0}, {0, -0.65f, 0}, {0, 0, 0.65f}, {0, 0, -0.65f}};
    for (const auto &orientation : orientations) {
        for (const auto &motion : motions) {
            nowMs = 0;
            quest::Game game;
            reachTarget(game);
            nowMs += 200;
            game.update(nowMs, orientation);
            tick(game, orientation, 50);
            tick(game, {orientation.x + motion.x, orientation.y + motion.y, orientation.z + motion.z});
            TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Digit), static_cast<int>(game.state()));
        }
    }
}

void test_continuous_shaking_requires_a_pause() {
    nowMs = 0;
    quest::Game game;
    reachTarget(game);
    tick(game, {0, 0, -1}, 50);
    tick(game, {0.65f, 0, -1});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Digit), static_cast<int>(game.state()));
    for (unsigned index = 0; index < 100; ++index) {
        tick(game, {index % 2 ? 0.65f : -0.65f, 0, -1});
    }

    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Digit), static_cast<int>(game.state()));
    tick(game, {0, 0, -1}, 15);
    tick(game, {0, 0.65f, -1});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Letter), static_cast<int>(game.state()));
}

struct ShakeTrace {
    quest::ShakeDetector detector;
    uint32_t now = 0;
    uint32_t stepMs = 10;
    quest::Acceleration gravity = {0, 0, -1};
    unsigned emissions = 0;

    void sample(const quest::Acceleration &acceleration) {
        now += stepMs;
        if (detector.update(now, acceleration)) { ++emissions; }
    }

    void calm(uint32_t durationMs) {
        const uint32_t end = now + durationMs;
        while (now < end) { sample(gravity); }
    }

    void start() {
        TEST_ASSERT_FALSE(detector.update(now, gravity));
        calm(300);
    }

    void pulseAt(uint32_t targetMs, const quest::Acceleration &axis, float amplitudeG) {
        while (now + stepMs < targetMs) { sample(gravity); }
        const quest::Acceleration pulse = {
            gravity.x + axis.x * amplitudeG,
            gravity.y + axis.y * amplitudeG,
            gravity.z + axis.z * amplitudeG
        };
        sample(pulse);
        sample(pulse);
        sample(gravity);
        sample(gravity);
    }

    void rotatingShake(uint32_t durationMs, uint32_t periodMs, float amplitudeG,
                       float decayMs = 0.0f) {
        const uint32_t startedMs = now;
        while (now - startedMs < durationMs) {
            const float elapsed = float(now - startedMs);
            const float decay = decayMs > 0.0f ? expf(-elapsed / decayMs) : 1.0f;
            const float phase = 6.2831853f * elapsed / float(periodMs);
            const float radius = amplitudeG * decay;
            sample({gravity.x + radius * cosf(phase),
                    gravity.y + radius * sinf(phase), gravity.z});
        }
    }

    // Hand shake with sharp reversal jolts on one side and a softer opposite phase,
    // as logged physically (2.81 g then 0.89 g).
    void asymmetricShake(uint32_t durationMs, uint32_t periodMs, float positiveG, float negativeG,
                         const quest::Acceleration &axis = {1, 0, 0}) {
        const uint32_t startedMs = now;
        while (now - startedMs < durationMs) {
            const float wave = sinf(6.2831853f * float(now - startedMs) / float(periodMs));
            const float a = wave * (wave >= 0.0f ? positiveG : negativeG);
            sample({gravity.x + a * axis.x, gravity.y + a * axis.y, gravity.z + a * axis.z});
        }
    }
};

const quest::Acceleration ShakeX = {1, 0, 0};
const quest::Acceleration ShakeY = {0, 1, 0};
const quest::Acceleration ShakeZ = {0, 0, 1};

void test_race_shake_rejects_idle_taps_and_ordinary_motion() {
    ShakeTrace idle;
    idle.start();
    idle.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, idle.emissions);

    ShakeTrace lightTap;
    lightTap.start();
    lightTap.pulseAt(310, ShakeX, 0.35f);
    lightTap.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, lightTap.emissions);

    ShakeTrace shock;
    shock.start();
    shock.pulseAt(310, ShakeX, 1.6f);
    shock.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, shock.emissions);

    ShakeTrace ringing;
    ringing.start();
    ringing.pulseAt(310, ShakeX, 0.8f);
    ringing.pulseAt(390, ShakeX, 0.8f);
    ringing.pulseAt(470, ShakeX, 0.8f);
    ringing.pulseAt(550, ShakeX, 0.8f);
    ringing.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, ringing.emissions);

    ShakeTrace ordinary;
    ordinary.start();
    for (unsigned i = 0; i < 220; ++i) {
        const float phase = float(i) * 3.14159265f / 220.0f;
        const float x = 0.45f * sinf(phase);
        ordinary.sample({x, 0, -sqrtf(1.0f - x * x)});
    }
    ordinary.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, ordinary.emissions);
}

void test_race_shake_requires_three_well_spaced_impulses() {
    const quest::Acceleration axes[] = {ShakeX, {-1, 0, 0}, ShakeY, {0, -1, 0},
                                        ShakeZ, {0, 0, -1}};
    const quest::Acceleration gravity[] = {{0, 0, -1}, {1, 0, 0}, {0, 1, 0}};
    for (const auto &orientation : gravity) {
        for (const auto &axis : axes) {
            // Handling-level jolts (measured <= ~1.3 g) are well spaced but not a shake.
            ShakeTrace jolts;
            jolts.gravity = orientation;
            jolts.stepMs = 8;
            jolts.start();
            const uint32_t first = jolts.now + jolts.stepMs;
            jolts.pulseAt(first, axis, 0.62f);
            jolts.pulseAt(first + 256, axis, 0.62f);
            jolts.pulseAt(first + 552, axis, 0.62f);
            jolts.calm(1000);
            TEST_ASSERT_EQUAL_UINT32(0, jolts.emissions);

            ShakeTrace trace;
            trace.gravity = orientation;
            trace.stepMs = 8;
            trace.start();
            trace.asymmetricShake(600, 280, 2.0f, 2.0f, axis);
            trace.calm(1000);
            TEST_ASSERT_EQUAL_UINT32(1, trace.emissions);
        }
    }

    ShakeTrace oneOrTwo;
    oneOrTwo.start();
    oneOrTwo.pulseAt(310, ShakeX, 0.65f);
    oneOrTwo.pulseAt(560, ShakeX, 0.65f);
    oneOrTwo.calm(1100);
    TEST_ASSERT_EQUAL_UINT32(0, oneOrTwo.emissions);

    ShakeTrace tooFast;
    tooFast.stepMs = 1;
    tooFast.start();
    tooFast.pulseAt(301, ShakeX, 0.65f);
    tooFast.pulseAt(401, ShakeX, 0.65f);
    tooFast.pulseAt(501, ShakeX, 0.65f);
    tooFast.calm(900);
    TEST_ASSERT_EQUAL_UINT32(0, tooFast.emissions);
}

void test_race_shake_timing_boundaries_and_sample_cadence() {
    for (const uint32_t step : {8u, 10u, 12u}) {
        ShakeTrace trace;
        trace.stepMs = step;
        trace.start();
        trace.rotatingShake(650, 280, 2.0f);
        TEST_ASSERT_EQUAL_UINT32(1, trace.emissions);
    }

    // Moderate symmetric 2 g shake (about 3.5 Hz, a few centimetres of travel).
    for (const uint32_t duration : {500u, 600u, 700u}) {
        ShakeTrace trace;
        trace.start();
        trace.asymmetricShake(duration, 280, 2.0f, 2.0f);
        trace.calm(1000);
        TEST_ASSERT_EQUAL_UINT32(1, trace.emissions);
    }

    // Oscillation at handling amplitude: three variations but no sustained intensity.
    for (const float amplitude : {0.62f, 0.80f, 1.20f}) {
        ShakeTrace handling;
        handling.start();
        handling.rotatingShake(700, 400, amplitude);
        handling.calm(1000);
        TEST_ASSERT_EQUAL_UINT32(0, handling.emissions);
    }

    ShakeTrace slow;
    slow.start();
    slow.rotatingShake(900, 850, 0.85f);
    slow.calm(900);
    TEST_ASSERT_EQUAL_UINT32(0, slow.emissions);
}

void test_race_shake_latches_until_calm_and_allows_next_gesture() {
    ShakeTrace continuous;
    continuous.start();
    continuous.rotatingShake(2500, 280, 2.0f);
    continuous.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(1, continuous.emissions);

    ShakeTrace twoGestures;
    twoGestures.start();
    twoGestures.rotatingShake(600, 280, 2.0f);
    twoGestures.calm(600);
    twoGestures.rotatingShake(600, 280, 2.0f);
    TEST_ASSERT_EQUAL_UINT32(2, twoGestures.emissions);

    // A saturated asymmetric shake biases the gravity filter; a 450 ms real pause must still
    // re-arm because calm is measured on raw samples.
    ShakeTrace saturated;
    saturated.start();
    saturated.asymmetricShake(600, 140, 8.0f, 3.0f);
    saturated.calm(450);
    saturated.asymmetricShake(600, 140, 8.0f, 3.0f);
    saturated.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(2, saturated.emissions);
}

void test_race_shake_rejects_damped_vibration_and_late_two_variations() {
    // Desk tap ringing: high-frequency, fast decay, strong first peak.
    for (const uint32_t step : {8u, 10u}) {
        ShakeTrace ringing;
        ringing.stepMs = step;
        ringing.start();
        ringing.rotatingShake(400, 30, 3.0f, 40.0f);
        ringing.calm(1000);
        TEST_ASSERT_EQUAL_UINT32(0, ringing.emissions);
    }
    ShakeTrace slowRinging;
    slowRinging.start();
    slowRinging.rotatingShake(800, 125, 2.0f, 200.0f);
    slowRinging.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, slowRinging.emissions);

    ShakeTrace lateTwo;
    lateTwo.start();
    lateTwo.pulseAt(310, ShakeX, 1.36f);
    lateTwo.rotatingShake(700, 500, 0.40f);
    lateTwo.pulseAt(1060, {-1, 0, 0}, 2.04f);
    lateTwo.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(0, lateTwo.emissions);
}

void test_race_shake_accepts_logged_asymmetric_profile_and_recovers_after_window() {
    // Borderline profile rebuilt from early filtered UART peaks (2.8 g / 0.9 g): less intense than
    // every physical capture, so it needs about 700 ms; 500-700 ms shakes are covered at 2 g.
    for (const uint32_t step : {8u, 10u, 12u}) {
        ShakeTrace asymmetric;
        asymmetric.stepMs = step;
        asymmetric.start();
        asymmetric.asymmetricShake(700, 280, 2.8f, 0.9f);
        asymmetric.calm(1000);
        TEST_ASSERT_EQUAL_UINT32(1, asymmetric.emissions);
    }

    ShakeTrace prolonged;
    prolonged.start();
    prolonged.asymmetricShake(2500, 280, 2.8f, 0.9f);
    prolonged.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(1, prolonged.emissions);

    // A stray jolt expires its candidate while the hand keeps moving; the shake that follows
    // without any calm must still be recognized.
    ShakeTrace recovered;
    recovered.start();
    recovered.pulseAt(310, ShakeX, 1.5f);
    recovered.rotatingShake(700, 900, 0.30f);
    recovered.asymmetricShake(700, 280, 2.8f, 0.9f);
    recovered.calm(1000);
    TEST_ASSERT_EQUAL_UINT32(1, recovered.emissions);
}

void test_race_shake_resets_on_sample_gap_or_context_reset() {
    ShakeTrace gap;
    gap.start();
    gap.pulseAt(310, ShakeX, 0.65f);
    gap.now += 120;
    TEST_ASSERT_FALSE(gap.detector.update(gap.now, gap.gravity));
    gap.calm(320);
    const uint32_t afterGap = gap.now + gap.stepMs;
    gap.pulseAt(afterGap, ShakeX, 0.65f);
    gap.pulseAt(afterGap + 250, ShakeX, 0.65f);
    gap.calm(900);
    TEST_ASSERT_EQUAL_UINT32(0, gap.emissions);

    ShakeTrace reset;
    reset.start();
    reset.pulseAt(310, ShakeX, 0.65f);
    reset.pulseAt(560, ShakeX, 0.65f);
    reset.detector.reset();
    reset.calm(320);
    reset.pulseAt(reset.now + reset.stepMs, ShakeX, 0.65f);
    reset.calm(900);
    TEST_ASSERT_EQUAL_UINT32(0, reset.emissions);
}

// Matrix-space measurement (pointing to the floor) for a Buddy that starts USB down with the
// screen vertical, is rolled in the screen plane, then leaned forward/backward. The angle between
// the tree axis and the vertical is acos(cos(roll) * cos(lean)).
static quest::Acceleration posture(float rollDegrees, float leanDegrees, float g = 1.0f) {
    const float roll = rollDegrees * 3.14159265f / 180.0f;
    const float lean = leanDegrees * 3.14159265f / 180.0f;
    return {g * cosf(lean) * sinf(roll), -g * cosf(lean) * cosf(roll), g * sinf(lean)};
}

static unsigned feedUpright(quest::UprightHold &hold, uint32_t &now, uint32_t durationMs,
                            const quest::Acceleration &acceleration, uint32_t stepMs = 20, bool valid = true) {
    unsigned completions = 0;
    for (uint32_t end = now + durationMs; now < end;) {
        now += stepMs;
        if (hold.update(now, acceleration, valid)) { ++completions; }
    }
    return completions;
}

void test_final_upright_axis_sign_is_usb_down() {
    // Shared convention with the ball and auto-rotation: matrix-space acceleration points to the floor.
    const quest::Acceleration usbDown = {0, -1, 0};
    TEST_ASSERT_EQUAL_UINT8(2, config::RotationTurns);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, posture(0, 0).x);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, -1.0f, posture(0, 0).y);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 1.0f, quest::toContent(usbDown, config::RotationTurns).y);
    quest::OrientationTracker tracker(0);
    for (uint32_t ms = 0; ms <= 1200; ms += 20) { tracker.update(ms, usbDown); }
    TEST_ASSERT_EQUAL_UINT8(config::RotationTurns, tracker.quarterTurns());

    quest::UprightHold upright(config::RotationTurns);
    uint32_t now = 0;
    TEST_ASSERT_FALSE(upright.update(now, usbDown, true));
    TEST_ASSERT_TRUE(upright.upright());
    TEST_ASSERT_EQUAL_UINT32(1, feedUpright(upright, now, quest::UprightHold::FillMs, usbDown));
    TEST_ASSERT_EQUAL_UINT32(quest::UprightHold::FillMs, now);

    quest::UprightHold inverted(config::RotationTurns);
    now = 0;
    TEST_ASSERT_EQUAL_UINT32(0, feedUpright(inverted, now, 10000, {0, 1, 0}));
    TEST_ASSERT_FALSE(inverted.upright());
}

void test_final_upright_requires_tree_pointing_up_and_fills_in_three_seconds() {
    const float angles[] = {0, 15, -15};
    const float magnitudes[] = {0.8f, 1.0f, 1.2f};
    for (float roll : angles) {
        for (float lean : angles) {
            for (float g : magnitudes) {
                const quest::Acceleration standing = posture(roll, lean, g);
                quest::UprightHold hold(config::RotationTurns);
                TEST_ASSERT_FALSE(hold.update(0, standing, true));
                for (uint32_t now = 20; now < quest::UprightHold::FillMs; now += 20) {
                    TEST_ASSERT_FALSE(hold.update(now, standing, true));
                    TEST_ASSERT_TRUE(hold.upright());
                }
                TEST_ASSERT_TRUE(hold.update(quest::UprightHold::FillMs, standing, true));
                TEST_ASSERT_TRUE(hold.completed());
                uint32_t now = quest::UprightHold::FillMs;
                TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 2000, standing));
                TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 2000, posture(90, 0)));
                TEST_ASSERT_FLOAT_WITHIN(0.001f, 1.0f, hold.progress());
            }
        }
    }
    // Lying on either side, upside down, flat face up/down and strong leans never grow.
    const quest::Acceleration rejected[] = {
        posture(45, 0), posture(-45, 0), posture(90, 0), posture(-90, 0), posture(180, 0),
        posture(135, 0), posture(0, 90), posture(0, -90), posture(0, 45), posture(0, -45),
        posture(25, 20), {0, 0, 1}, {0, 0, -1}};
    for (const auto &sample : rejected) {
        quest::UprightHold hold(config::RotationTurns);
        uint32_t now = 0;
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 10000, sample));
        TEST_ASSERT_FALSE(hold.upright());
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, hold.progress());
    }
}

void test_final_upright_thresholds_hysteresis_and_oscillations() {
    const quest::Acceleration entering[] = {posture(29, 0), posture(-29, 0), posture(0, 29), posture(0, -29)};
    for (const auto &sample : entering) {
        quest::UprightHold hold(config::RotationTurns);
        hold.update(0, sample, true);
        TEST_ASSERT_TRUE(hold.upright());
    }
    const quest::Acceleration outside[] = {posture(31, 0), posture(-31, 0), posture(0, 31)};
    for (const auto &sample : outside) {
        quest::UprightHold hold(config::RotationTurns);
        uint32_t now = 0;
        feedUpright(hold, now, 2000, sample);
        TEST_ASSERT_FALSE(hold.upright());
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, hold.progress());
    }

    quest::UprightHold hold(config::RotationTurns);
    uint32_t now = 0;
    hold.update(now, posture(0, 0), true);
    feedUpright(hold, now, 500, posture(0, 0));
    feedUpright(hold, now, 1000, posture(-38, 0));
    TEST_ASSERT_TRUE(hold.upright());
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.5f, hold.progress());
    feedUpright(hold, now, 200, posture(-42, 0));
    TEST_ASSERT_FALSE(hold.upright());
    TEST_ASSERT_TRUE(hold.progress() < 0.5f);

    quest::UprightHold oscillating(config::RotationTurns);
    now = 0;
    oscillating.update(now, posture(20, 0), true);
    float previous = 0;
    unsigned completions = 0;
    while (now < 2980) {
        now += 20;
        if (oscillating.update(now, posture((now / 20) % 2 ? 28.0f : 38.0f, 0), true)) { ++completions; }
        TEST_ASSERT_TRUE(oscillating.upright());
        TEST_ASSERT_TRUE(oscillating.progress() >= previous);
        previous = oscillating.progress();
    }
    TEST_ASSERT_EQUAL_UINT32(0, completions);
    now += 20;
    TEST_ASSERT_TRUE(oscillating.update(now, posture(33, 0), true));

    quest::UprightHold fromLying(config::RotationTurns);
    now = 0;
    fromLying.update(now, posture(90, 0), true);
    while (now < 5000) {
        now += 20;
        TEST_ASSERT_FALSE(fromLying.update(now, posture((now / 20) % 2 ? 32.0f : 38.0f, 0), true));
        TEST_ASSERT_FALSE(fromLying.upright());
    }
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, fromLying.progress());
}

void test_final_upright_rejects_invalid_or_missing_measurements() {
    const quest::Acceleration vertical = posture(0, 0);
    quest::UprightHold hold(config::RotationTurns);
    uint32_t now = 0;
    hold.update(now, vertical, true);
    feedUpright(hold, now, 1500, vertical);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.5f, hold.progress());
    const quest::Acceleration invalid[] = {{NAN, -1, 0}, {0, -INFINITY, 0}, {0, -0.3f, 0}, {0, -2.0f, 0}};
    for (const auto &sample : invalid) {
        now += 20;
        TEST_ASSERT_FALSE(hold.update(now, sample, true));
        TEST_ASSERT_FALSE(hold.upright());
        now += 20;
        TEST_ASSERT_FALSE(hold.update(now, vertical, true));
        TEST_ASSERT_TRUE(hold.upright());
    }
    now += 20;
    TEST_ASSERT_FALSE(hold.update(now, vertical, false));
    TEST_ASSERT_FALSE(hold.upright());

    quest::UprightHold gap(config::RotationTurns);
    now = 0;
    gap.update(now, vertical, true);
    feedUpright(gap, now, 1500, vertical);
    now += 600;
    TEST_ASSERT_FALSE(gap.update(now, vertical, true));
    TEST_ASSERT_FALSE(gap.upright());
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.1f, gap.progress());

    quest::UprightHold absent(config::RotationTurns);
    now = 0;
    TEST_ASSERT_EQUAL_UINT32(0, feedUpright(absent, now, 10000, {}, 100, false));
    TEST_ASSERT_EQUAL_UINT32(0, feedUpright(absent, now, 10000, vertical, 100, false));
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, absent.progress());
}

void test_final_upright_progress_drains_resumes_and_validates_once() {
    const quest::Acceleration vertical = posture(5, 5);
    const quest::Acceleration lying = posture(90, 0);
    const uint32_t steps[] = {10, 20, 50};
    float halfway[3];
    float drained[3];
    for (unsigned index = 0; index < 3; ++index) {
        quest::UprightHold hold(config::RotationTurns);
        uint32_t now = 0;
        hold.update(now, vertical, true);
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 1500, vertical, steps[index]));
        halfway[index] = hold.progress();
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 400, lying, steps[index]));
        drained[index] = hold.progress();
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 2050, vertical, steps[index]));
        TEST_ASSERT_FALSE(hold.completed());
        TEST_ASSERT_EQUAL_UINT32(1, feedUpright(hold, now, 400, vertical, steps[index]));
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 5000, vertical, steps[index]));
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(hold, now, 5000, lying, steps[index]));
        TEST_ASSERT_TRUE(hold.completed());
    }
    for (unsigned index = 0; index < 3; ++index) {
        TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.5f, halfway[index]);
        TEST_ASSERT_FLOAT_WITHIN(0.06f, 0.25f, drained[index]);
    }

    const quest::Acceleration wrong[] = {lying, posture(180, 0), {0.05f, 0, -1}};
    for (const auto &sample : wrong) {
        quest::UprightHold full(config::RotationTurns);
        uint32_t now = 0;
        full.update(now, vertical, true);
        feedUpright(full, now, 2900, vertical);
        feedUpright(full, now, 750, sample);
        // About 1.5 s from full to empty; the ~60 ms filter lag only delays the start of the drain.
        TEST_ASSERT_FLOAT_WITHIN(0.07f, 0.5f, full.progress());
        TEST_ASSERT_EQUAL_UINT32(0, feedUpright(full, now, 850, sample));
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, full.progress());
    }

    quest::UprightHold flicker(config::RotationTurns);
    uint32_t now = 0;
    unsigned completions = 0;
    for (unsigned cycle = 0; cycle < 20; ++cycle) {
        completions += feedUpright(flicker, now, 300, vertical);
        completions += feedUpright(flicker, now, 1000, lying);
    }
    TEST_ASSERT_EQUAL_UINT32(0, completions);
    TEST_ASSERT_TRUE(flicker.progress() < 0.15f);

    flicker.reset();
    TEST_ASSERT_FALSE(flicker.completed());
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, flicker.progress());
    now = 0;
    flicker.update(now, posture(0, 0), true);
    TEST_ASSERT_EQUAL_UINT32(1, feedUpright(flicker, now, quest::UprightHold::FillMs, posture(0, 0)));
}
void test_final_tree_grows_bottom_up_in_enki_green() {
    static const uint8_t mask[8] = {0x18, 0x3C, 0x7E, 0x3C, 0x7E, 0xFF, 0x18, 0x18};
    const float progresses[] = {0.0f, 0.5f, 0.5625f, 1.0f, NAN, -1.0f, 2.0f};
    for (float progress : progresses) {
        quest::Frame frame;
        quest::renderTreeGrowth(progress, frame);
        for (unsigned y = 0; y < 8; ++y) {
            for (unsigned x = 0; x < 8; ++x) {
                const uint32_t pixel = frame.pixels[y * 8 + x];
                TEST_ASSERT_EQUAL_UINT32(frame.pixels[y * 8 + 7 - x], pixel);
                if (!(mask[y] & (0x80 >> x))) {
                    TEST_ASSERT_EQUAL_UINT32(0, pixel);
                    continue;
                }
                TEST_ASSERT_TRUE(pixel != 0);
                TEST_ASSERT_TRUE(((pixel >> 16) & 0xFF) <= 0x22);
                TEST_ASSERT_TRUE(((pixel >> 8) & 0xFF) > ((pixel >> 16) & 0xFF));
                TEST_ASSERT_TRUE(pixel == 0x22CC66 || ((pixel >> 8) & 0xFF) < 0xCC);
                if (y < 7) {
                    TEST_ASSERT_TRUE(((frame.pixels[(y + 1) * 8 + 3] >> 8) & 0xFF) >= ((pixel >> 8) & 0xFF));
                }
            }
        }
    }
    quest::Frame frame;
    quest::renderTreeGrowth(0, frame);
    for (uint32_t pixel : frame.pixels) { TEST_ASSERT_TRUE(pixel == 0 || pixel == 0x020C06); }
    quest::renderTreeGrowth(0.5f, frame);
    for (unsigned y = 0; y < 8; ++y) {
        TEST_ASSERT_EQUAL_UINT32(y >= 4 ? 0x22CC66 : 0x020C06, frame.pixels[y * 8 + 3]);
    }
    quest::renderTreeGrowth(0.5625f, frame);
    const uint32_t partial = frame.pixels[3 * 8 + 3];
    TEST_ASSERT_TRUE(partial != 0x22CC66 && partial != 0x020C06);
    quest::renderTreeGrowth(1, frame);
    unsigned lit = 0;
    for (uint32_t pixel : frame.pixels) {
        if (pixel) {
            ++lit;
            TEST_ASSERT_EQUAL_HEX32(0x22CC66, pixel);
        }
    }
    TEST_ASSERT_EQUAL_UINT32(34, lit);
    TEST_ASSERT_EQUAL_UINT32(0, frame.pixels[56]);
    TEST_ASSERT_EQUAL_UINT32(0, frame.pixels[63]);
}

void test_final_white_sparkle_is_bounded_and_smooth() {
    quest::Frame frame;    quest::WhiteSparkle sparkle(0x12345678);
    sparkle.begin(0);
    sparkle.render(0, frame);
    unsigned initialLit = 0;
    for (uint32_t pixel : frame.pixels) { if (pixel) { ++initialLit; } }
    TEST_ASSERT_EQUAL_UINT32(20, initialLit);
    TEST_ASSERT_EQUAL_UINT32(20, sparkle.targetCount());
    sparkle.render(333, frame);
    const uint8_t renewed = sparkle.lastRenewed();
    TEST_ASSERT_TRUE(renewed >= 3 && renewed <= 5);
    sparkle.render(353, frame);
    unsigned transitional = 0;
    for (uint32_t pixel : frame.pixels) {
        TEST_ASSERT_TRUE(pixel <= 0xFFFFFF);
        const uint8_t level = pixel & 0xFF;
        if (level && level < 198) { ++transitional; }
    }
    TEST_ASSERT_TRUE(transitional >= renewed);
    sparkle.render(583, frame);
    unsigned settledLit = 0;
    for (uint32_t pixel : frame.pixels) { if (pixel) { ++settledLit; } }
    TEST_ASSERT_TRUE(settledLit >= 17 && settledLit <= 23);
    TEST_ASSERT_EQUAL_UINT32(20, sparkle.targetCount());
    sparkle.render(3600000, frame);
    TEST_ASSERT_EQUAL_UINT32(20, sparkle.targetCount());
}

void test_noise_slow_tilt_and_single_sample_do_not_switch() {
    nowMs = 0;
    quest::Game game;
    reachTarget(game);
    tick(game, {0, 0, -1}, 50);
    for (unsigned index = 0; index < 100; ++index) {
        const float noise = index % 2 ? 0.08f : -0.08f;
        tick(game, {noise, -noise, -1 + noise});
    }
    for (unsigned index = 0; index <= 150; ++index) {
        const float angle = index * 1.5707963f / 150;
        tick(game, {sinf(angle), 0, -cosf(angle)});
    }
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Color), static_cast<int>(game.state()));
    tick(game, {1, 0, 0}, 50);
    nowMs += 10;
    game.update(nowMs, {1, 0.65f, 0});
    nowMs += 10;
    game.update(nowMs, {1, 0, 0});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Color), static_cast<int>(game.state()));
}

void test_shake_transition_blanks_for_80_ms() {
    nowMs = 0;
    quest::Game game;
    reachTarget(game);
    tick(game, {0, 0, -1}, 50);
    tick(game, {0.65f, 0, -1});
    TEST_ASSERT_TRUE(game.transitioning());
    quest::Frame frame;
    quest::render(game, {0x22CC66, 7, 'A'}, frame);
    for (uint32_t pixel : frame.pixels) { TEST_ASSERT_EQUAL_HEX32(0, pixel); }
    tick(game, {0, 0, -1}, 3);
    TEST_ASSERT_TRUE(game.transitioning());
    tick(game, {0, 0, -1});
    TEST_ASSERT_FALSE(game.transitioning());
    quest::render(game, {0x22CC66, 7, 'A'}, frame);
    unsigned lit = 0;
    for (uint32_t pixel : frame.pixels) { if (pixel) { ++lit; } }
    TEST_ASSERT_GREATER_THAN_UINT(0, lit);
}

void test_missing_samples_do_not_unlock() {
    nowMs = 0;
    quest::Game game;
    game.update(nowMs, {0, 0, -1});
    for (unsigned index = 0; index < 200; ++index) {
        tick(game, {(3.0f - game.playerX()) * 0.6f, (3.0f - game.playerY()) * 0.6f, -1});
        nowMs += 200;
        game.update(nowMs, {0, 0, -1});
    }
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Locked), static_cast<int>(game.state()));
    tick(game, {NAN, 0, -1});
    TEST_ASSERT_EQUAL_FLOAT(0, game.progress());
}

void test_hold_requires_five_seconds_and_resets_on_exit() {
    nowMs = 0;
    quest::Game game;
    game.update(nowMs, {0, 0, -1});
    for (unsigned index = 0; index < 200 && game.progress() == 0; ++index) {
        tick(game, {(3.0f - game.playerX()) * 0.6f, (3.0f - game.playerY()) * 0.6f, -1});
    }
    TEST_ASSERT_GREATER_THAN_FLOAT(0, game.progress());
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Locked), static_cast<int>(game.state()));
    tick(game, {0, 0, -1}, 15);
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Locked), static_cast<int>(game.state()));
    tick(game, {-0.7f, 0, -1}, 20);
    TEST_ASSERT_EQUAL_FLOAT(0, game.progress());
    reachTarget(game);
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Color), static_cast<int>(game.state()));
}

void test_hold_exact_threshold_and_progress() {
    nowMs = UINT32_MAX - 3000;
    quest::Game game;
    game.update(nowMs, {0, 0, -1});
    unsigned heldMs = 0;
    for (unsigned i = 0; i < 1000 && heldMs < 4980; ++i) {
        tick(game, {(3.0f - game.playerX()) * 0.6f, (3.0f - game.playerY()) * 0.6f, -1});
        heldMs = game.progress() > 0 ? heldMs + 20 : 0;
        TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Locked), static_cast<int>(game.state()));
    }
    TEST_ASSERT_EQUAL_UINT32(4980, heldMs);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.996f, game.progress());
    tick(game, {(3.0f - game.playerX()) * 0.6f, (3.0f - game.playerY()) * 0.6f, -1});
    TEST_ASSERT_EQUAL_INT(static_cast<int>(quest::State::Color), static_cast<int>(game.state()));
    TEST_ASSERT_EQUAL_FLOAT(1, game.progress());
}

void test_protocol_validation_and_duplicates() {
    quest::Order order;
    order.command = quest::Command::Solid;
    order.session = 0x12345678;
    order.sequence = 1;
    order.durationMs = 1000;
    order.value = 0x22CC66;
    uint8_t bytes[quest::PacketSize];
    quest::encodeOrder(order, bytes);
    const uint8_t expected[] = {69, 81, 1, 2, 120, 86, 52, 18, 1, 0, 0, 0, 232, 3, 34, 204, 102, 0, 0, 0};
    TEST_ASSERT_EQUAL_UINT8_ARRAY(expected, bytes, sizeof(bytes));
    quest::Order decoded;
    TEST_ASSERT_TRUE(quest::decodeOrder(bytes, sizeof(bytes), decoded));
    TEST_ASSERT_EQUAL_HEX32(order.session, decoded.session);
    TEST_ASSERT_EQUAL_HEX32(order.value, decoded.value);
    TEST_ASSERT_EQUAL_UINT16(1000, decoded.durationMs);
    TEST_ASSERT_FALSE(quest::decodeOrder(bytes, 19, decoded));
    bytes[2] = 2;
    TEST_ASSERT_FALSE(quest::decodeOrder(bytes, sizeof(bytes), decoded));
    bytes[2] = 1;
    bytes[3] = 255;
    TEST_ASSERT_FALSE(quest::decodeOrder(bytes, sizeof(bytes), decoded));
    bytes[3] = uint8_t(order.command);
    bytes[19] = 1;
    TEST_ASSERT_FALSE(quest::decodeOrder(bytes, sizeof(bytes), decoded));
    quest::Controller controller;
    TEST_ASSERT_TRUE(controller.accept(order, 0));
    TEST_ASSERT_FALSE(controller.accept(order, 500));
    TEST_ASSERT_FALSE(controller.active(1000));
    ++order.sequence;
    TEST_ASSERT_TRUE(controller.accept(order, 1000));
    order.sequence = 10;
    TEST_ASSERT_TRUE(controller.accept(order, 1100));
    order.sequence = 9;
    TEST_ASSERT_FALSE(controller.accept(order, 1200));
}

void test_remote_animation_expiry_and_resume() {
    quest::Controller controller;
    quest::Order order;
    order.command = quest::Command::Solid;
    order.session = 10;
    order.sequence = 1;
    order.durationMs = 100;
    order.value = 0x12AB34;
    const uint32_t start = UINT32_MAX - 50;
    TEST_ASSERT_TRUE(controller.accept(order, start));
    quest::Frame frame;
    controller.render(start + 30, frame);
    for (uint32_t pixel : frame.pixels) { TEST_ASSERT_EQUAL_HEX32(order.value, pixel); }
    TEST_ASSERT_TRUE(controller.active(start + 99));
    TEST_ASSERT_FALSE(controller.active(start + 100));
    order.command = quest::Command::Blackout;
    order.sequence++;
    order.durationMs = 0;
    TEST_ASSERT_TRUE(controller.accept(order, 0));
    TEST_ASSERT_TRUE(controller.active(100000));
    controller.render(100000, frame);
    for (uint32_t pixel : frame.pixels) { TEST_ASSERT_EQUAL_HEX32(0, pixel); }
    order.command = quest::Command::Game;
    order.sequence++;
    TEST_ASSERT_TRUE(controller.accept(order, 100001));
    TEST_ASSERT_FALSE(controller.active(100001));
}

void test_celebration_reuses_team_color_and_yields_to_new_phase() {
    quest::Controller controller;
    quest::Order celebration;
    celebration.command = quest::Command::Celebrate;
    celebration.session = 10;
    celebration.sequence = 1;
    celebration.durationMs = 4000;
    celebration.value = 0x22CC66;
    TEST_ASSERT_TRUE(controller.accept(celebration, 1000));
    quest::Frame actual;
    quest::Frame expected;
    controller.render(1150, actual);
    quest::renderCelebration(celebration.value, 150, expected);
    TEST_ASSERT_EQUAL_MEMORY(&expected, &actual, sizeof(expected));
    TEST_ASSERT_TRUE(controller.active(4999));
    TEST_ASSERT_FALSE(controller.active(5000));

    quest::Order nextPhase;
    nextPhase.command = quest::Command::Game;
    nextPhase.session = 10;
    nextPhase.sequence = 2;
    TEST_ASSERT_TRUE(controller.accept(nextPhase, 1200));
    TEST_ASSERT_FALSE(controller.active(1200));
}

unsigned litPixels(const quest::Frame &frame) {
    unsigned lit = 0;
    for (uint32_t pixel : frame.pixels) { if (pixel) { ++lit; } }
    return lit;
}

uint32_t totalLight(const quest::Frame &frame) {
    uint32_t sum = 0;
    for (uint32_t pixel : frame.pixels) { sum += (pixel >> 16) + ((pixel >> 8) & 255) + (pixel & 255); }
    return sum;
}

void test_bulb_controls_fade_and_validation() {
    quest::Bulb bulb;
    quest::Frame frame;
    TEST_ASSERT_FALSE(bulb.setBrightness(101));
    TEST_ASSERT_FALSE(bulb.setWhite(2199));
    TEST_ASSERT_FALSE(bulb.setWhite(6501));
    TEST_ASSERT_FALSE(bulb.setScene(0, 0));
    TEST_ASSERT_FALSE(bulb.setScene(16, 0));
    TEST_ASSERT_TRUE(bulb.setBrightness(50));
    bulb.setPower(false);
    TEST_ASSERT_TRUE(bulb.setColor(0xFF0000));
    TEST_ASSERT_TRUE(bulb.on());
    bulb.update(0);
    bulb.update(1000);
    bulb.render(1000, frame);
    for (uint32_t pixel : frame.pixels) { TEST_ASSERT_EQUAL_HEX32(0x800000, pixel); }
    bulb.setPower(false);
    bulb.update(1100);
    bulb.render(1100, frame);
    TEST_ASSERT_EQUAL_UINT(64, litPixels(frame));
    bulb.update(1300);
    bulb.render(1300, frame);
    TEST_ASSERT_EQUAL_UINT(0, litPixels(frame));
    TEST_ASSERT_TRUE(bulb.setWhite(2200));
    bulb.update(2000);
    bulb.render(2000, frame);
    TEST_ASSERT_TRUE((frame.pixels[0] >> 16) > (frame.pixels[0] & 255) * 2);
    TEST_ASSERT_TRUE(bulb.setWhite(6500));
    bulb.render(2000, frame);
    TEST_ASSERT_TRUE((frame.pixels[0] & 255) >= 120);
    TEST_ASSERT_TRUE(bulb.setBrightness(0));
    bulb.update(3000);
    bulb.render(3000, frame);
    TEST_ASSERT_EQUAL_UINT(0, litPixels(frame));
}

void test_bulb_orders_state_and_persistence() {
    struct Case { quest::Command command; uint32_t value; bool valid; };
    const Case cases[] = {
        {quest::Command::Pair, 1, true}, {quest::Command::Pair, 2, false},
        {quest::Command::Power, 0, true}, {quest::Command::Power, 2, false},
        {quest::Command::Brightness, 100, true}, {quest::Command::Brightness, 101, false},
        {quest::Command::Color, 0xFFFFFF, true}, {quest::Command::White, 2200, true},
        {quest::Command::White, 2100, false}, {quest::Command::White, 6600, false},
        {quest::Command::Scene, 1, true}, {quest::Command::Scene, 15, true},
        {quest::Command::Scene, 0, false}, {quest::Command::Scene, 16, false}
    };
    quest::Order order;
    order.session = 7;
    order.sequence = 1;
    uint8_t bytes[quest::PacketSize];
    quest::Order decoded;
    for (const Case &item : cases) {
        order.command = item.command;
        order.value = item.value;
        quest::encodeOrder(order, bytes);
        TEST_ASSERT_EQUAL(item.valid, quest::decodeOrder(bytes, sizeof(bytes), decoded));
    }
    TEST_ASSERT_FALSE(quest::isBulbCommand(quest::Command::Pair));
    TEST_ASSERT_FALSE(quest::isBulbCommand(quest::Command::Pulse));
    quest::Bulb bulb;
    order.command = quest::Command::Scene;
    order.value = 15;
    TEST_ASSERT_TRUE(quest::isBulbCommand(order.command));
    TEST_ASSERT_TRUE(quest::applyToBulb(bulb, order, 500));
    TEST_ASSERT_EQUAL_UINT8(15, bulb.scene());
    TEST_ASSERT_EQUAL_INT(int(quest::LightSource::Scene), int(bulb.source()));
    order.command = quest::Command::Brightness;
    order.value = 40;
    TEST_ASSERT_TRUE(quest::applyToBulb(bulb, order, 600));
    order.command = quest::Command::Power;
    order.value = 0;
    TEST_ASSERT_TRUE(quest::applyToBulb(bulb, order, 700));
    TEST_ASSERT_FALSE(bulb.on());
    const quest::BulbSettings saved = bulb.settings();
    quest::Bulb restored;
    TEST_ASSERT_TRUE(restored.restore(saved, 0));
    TEST_ASSERT_EQUAL_UINT8(15, restored.scene());
    TEST_ASSERT_EQUAL_UINT8(40, restored.brightness());
    TEST_ASSERT_FALSE(restored.on());
    quest::BulbSettings broken = saved;
    broken.brightness = 120;
    TEST_ASSERT_FALSE(restored.restore(broken, 0));
    broken = saved;
    broken.version = 99;
    TEST_ASSERT_FALSE(restored.restore(broken, 0));
    quest::encodeBulbState(saved, true, bytes);
    const uint8_t expected[] = {'E', 'B', 1, 0, 40, 2, 255, 255, 255, 0x8C, 0x0A, 15, 1, 0, 0, 0, 0, 0, 0, 0};
    TEST_ASSERT_EQUAL_UINT8_ARRAY(expected, bytes, sizeof(bytes));
    quest::Controller controller;
    order.session = 99;
    order.sequence = 1;
    order.command = quest::Command::Pulse;
    order.value = 0xFF00FF;
    order.durationMs = 0;
    TEST_ASSERT_TRUE(controller.accept(order, 10));
    TEST_ASSERT_TRUE(controller.active(20));
    order.sequence = 2;
    order.command = quest::Command::Brightness;
    order.value = 50;
    TEST_ASSERT_TRUE(controller.accept(order, 30));
    TEST_ASSERT_FALSE(controller.active(40));
}

void test_all_scenes_render_and_animate() {
    quest::Frame first;
    quest::Frame second;
    for (uint8_t scene = 1; scene <= quest::SceneCount; ++scene) {
        const char *name = quest::sceneName(scene);
        TEST_ASSERT_TRUE_MESSAGE(strlen(name) > 0, "scene name");
        quest::renderScene(scene, 5000, first);
        TEST_ASSERT_TRUE_MESSAGE(litPixels(first) > 0, name);
        quest::renderScene(scene, 5000, second);
        TEST_ASSERT_EQUAL_HEX32_ARRAY(first.pixels, second.pixels, 64);
        bool changed = false;
        for (uint32_t ms = 5100; ms <= 9000 && !changed; ms += 100) {
            quest::renderScene(scene, ms, second);
            changed = memcmp(first.pixels, second.pixels, sizeof(first.pixels)) != 0;
        }
        TEST_ASSERT_TRUE_MESSAGE(changed, name);
        quest::renderScene(scene, UINT32_MAX, second);
    }
    quest::renderScene(0, 1000, first);
    TEST_ASSERT_EQUAL_UINT(0, litPixels(first));
    quest::renderScene(16, 1000, first);
    TEST_ASSERT_EQUAL_UINT(0, litPixels(first));
    quest::renderScene(1, 1000, first);
    quest::renderScene(1, 30000, second);
    TEST_ASSERT_TRUE(totalLight(second) > totalLight(first) * 4);
    quest::renderScene(2, 1000, first);
    TEST_ASSERT_TRUE(litPixels(first) > 0);
    quest::renderScene(2, 31000, first);
    TEST_ASSERT_EQUAL_UINT(0, litPixels(first));
    quest::renderScene(15, 5000, first);
    TEST_ASSERT_EQUAL_HEX32(0x5A2C0A, first.pixels[6 * 8 + 3]);
    const uint32_t star = first.pixels[3];
    TEST_ASSERT_TRUE((star >> 16) > (star & 255) && ((star >> 8) & 255) > (star & 255));
}

void test_final_tree_reuses_christmas_scene_and_usb_down_rotation() {
    TEST_ASSERT_EQUAL_UINT8(15, quest::ChristmasScene);
    TEST_ASSERT_EQUAL_STRING("Christmas", quest::sceneName(quest::ChristmasScene));
    TEST_ASSERT_EQUAL_UINT8(2, config::RotationTurns);

    quest::Frame start;
    quest::Frame later;
    quest::Frame longRunning;
    quest::Frame displayed;
    quest::renderScene(quest::ChristmasScene, 0, start);
    quest::renderScene(quest::ChristmasScene, 600, later);
    TEST_ASSERT_EQUAL_HEX32(0xFF1010, start.pixels[2 * 8 + 2]);
    TEST_ASSERT_EQUAL_HEX32(0xFFC020, later.pixels[2 * 8 + 2]);
    TEST_ASSERT_EQUAL_HEX32(0x5A2C0A, start.pixels[6 * 8 + 3]);
    TEST_ASSERT_TRUE(memcmp(start.pixels, later.pixels, sizeof(start.pixels)) != 0);

    quest::rotateFrame(start, config::RotationTurns, displayed);
    TEST_ASSERT_EQUAL_HEX32(start.pixels[3], displayed.pixels[7 * 8 + 4]);
    TEST_ASSERT_EQUAL_HEX32(start.pixels[6 * 8 + 3], displayed.pixels[4]);

    quest::renderScene(quest::ChristmasScene, 12 * 60 * 60 * 1000UL + 600, longRunning);
    TEST_ASSERT_EQUAL_HEX32_ARRAY(later.pixels, longRunning.pixels, 64);
}

void assertCloseFrame(const uint32_t *expected, const quest::Frame &frame) {
    for (unsigned index = 0; index < 64; ++index) {
        for (unsigned shift = 0; shift <= 16; shift += 8) {
            const int delta = int((expected[index] >> shift) & 255) - int((frame.pixels[index] >> shift) & 255);
            TEST_ASSERT_INT_WITHIN(2, 0, delta);
        }
    }
}

// Golden values produced by web/scenes.js: the browser preview must match the firmware.
void test_scenes_match_web_preview() {
    TEST_ASSERT_EQUAL_HEX32(0x912EFCF7, quest::hash32(12345));
    const uint32_t christmas[64] = {
        0x000000, 0x000000, 0x000000, 0xf8ca00, 0xf8ca00, 0x000000, 0xb3b3b3, 0x000000,
        0x000000, 0x000000, 0x000000, 0x0a8127, 0x0a8027, 0x000000, 0x000000, 0x000000,
        0x000000, 0xb3b3b3, 0xff1010, 0x0a7724, 0x0a8127, 0x097022, 0x000000, 0x000000,
        0x000000, 0x000000, 0x0a7c26, 0xff1010, 0x0a8228, 0xffc020, 0x000000, 0x000000,
        0x000000, 0xffc020, 0x097323, 0x097524, 0xff1010, 0x096d21, 0x097624, 0x000000,
        0x0a7824, 0x0a7925, 0xffc020, 0x097022, 0x097423, 0x0a8027, 0xff1010, 0x0a7b26,
        0x000000, 0x000000, 0x000000, 0x5a2c0a, 0x5a2c0a, 0x000000, 0x000000, 0x000000,
        0x595959, 0x595959, 0x595959, 0x5a2c0a, 0x5a2c0a, 0x595959, 0x595959, 0x595959
    };
    const uint32_t party[64] = {
        0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff,
        0x007bff, 0xffee00, 0xffee00, 0xffee00, 0xffee00, 0xffee00, 0xffee00, 0x007bff,
        0x007bff, 0xffee00, 0x00ffbf, 0x00ffbf, 0x00ffbf, 0x00ffbf, 0xffee00, 0x007bff,
        0x007bff, 0xffee00, 0x00ffbf, 0x00ff6d, 0x00ff6d, 0x00ffbf, 0xffee00, 0x007bff,
        0x007bff, 0xffee00, 0x00ffbf, 0x00ff6d, 0x00ff6d, 0x00ffbf, 0xffee00, 0x007bff,
        0x007bff, 0xffee00, 0x00ffbf, 0x00ffbf, 0x00ffbf, 0x00ffbf, 0xffee00, 0x007bff,
        0x007bff, 0xffee00, 0xffee00, 0xffee00, 0xffee00, 0xffee00, 0xffee00, 0x007bff,
        0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff, 0x007bff
    };
    quest::Frame frame;
    quest::renderScene(15, 5000, frame);
    assertCloseFrame(christmas, frame);
    quest::renderScene(12, 5000, frame);
    assertCloseFrame(party, frame);
}

int litIndex(const quest::Frame &frame) {
    for (int index = 0; index < 64; ++index) { if (frame.pixels[index]) { return index; } }
    return -1;
}

void test_rotation_moves_pixels_clockwise() {
    quest::Frame source;
    quest::Frame target;
    source.pixels[0] = 0xFFFFFF;
    const int expected[4] = {0, 7, 63, 56};
    for (uint8_t turns = 0; turns < 4; ++turns) {
        quest::rotateFrame(source, turns, target);
        TEST_ASSERT_EQUAL_INT(expected[turns], litIndex(target));
    }
    quest::renderScene(15, 5000, source);
    quest::Frame turned = source;
    for (unsigned count = 0; count < 4; ++count) {
        quest::rotateFrame(turned, 1, target);
        turned = target;
    }
    TEST_ASSERT_EQUAL_HEX32_ARRAY(source.pixels, turned.pixels, 64);
    quest::rotateFrame(source, 2, target);
    TEST_ASSERT_EQUAL_HEX32(source.pixels[3], target.pixels[63 - 3]);
}

void test_auto_orientation_keeps_content_upright() {
    struct Case { quest::Acceleration gravity; uint8_t turns; int edgeX; int edgeY; };
    const Case cases[] = {{{0, 1, 0}, 0, -1, 7}, {{-1, 0, 0}, 1, 0, -1}, {{0, -1, 0}, 2, -1, 0}, {{1, 0, 0}, 3, 7, -1}};
    for (const Case &item : cases) {
        quest::OrientationTracker tracker(item.turns == 0 ? 2 : 0);
        for (uint32_t ms = 0; ms <= 1200; ms += 20) { tracker.update(ms, item.gravity); }
        TEST_ASSERT_EQUAL_UINT8(item.turns, tracker.quarterTurns());
        quest::Frame content;
        quest::Frame shown;
        content.pixels[7 * 8 + 3] = 0xFFFFFF;
        quest::rotateFrame(content, tracker.quarterTurns(), shown);
        const int index = litIndex(shown);
        if (item.edgeX >= 0) { TEST_ASSERT_EQUAL_INT(item.edgeX, index % 8); }
        if (item.edgeY >= 0) { TEST_ASSERT_EQUAL_INT(item.edgeY, index / 8); }
        const quest::Acceleration local = quest::toContent(item.gravity, item.turns);
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, local.x);
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 1.0f, local.y);
    }
}

// USB-down reference: content (x, y) is shown at matrix (7 - x, 7 - y); matrix row 0 is the physical bottom.
static int shownIndex(unsigned x, unsigned y) { return int((7 - y) * 8 + (7 - x)); }

void test_usb_down_reference_rotation_maps_corners_and_asymmetric_content() {
    TEST_ASSERT_EQUAL_UINT8(2, config::RotationTurns);
    const unsigned corners[4][2] = {{0, 0}, {7, 0}, {0, 7}, {7, 7}};
    const int expected[4] = {63, 56, 7, 0};
    for (unsigned index = 0; index < 4; ++index) {
        quest::Frame content;
        quest::Frame shown;
        content.pixels[corners[index][1] * 8 + corners[index][0]] = 0xFFFFFF;
        quest::rotateFrame(content, config::RotationTurns, shown);
        TEST_ASSERT_EQUAL_INT(expected[index], litIndex(shown));
    }
    quest::Frame letter;
    quest::Frame shown;
    for (unsigned y = 0; y < 8; ++y) { letter.pixels[y * 8 + 1] = 0x112233; }
    for (unsigned x = 1; x < 6; ++x) { letter.pixels[7 * 8 + x] = 0x112233; }
    quest::rotateFrame(letter, config::RotationTurns, shown);
    for (unsigned y = 0; y < 8; ++y) {
        for (unsigned x = 0; x < 8; ++x) {
            TEST_ASSERT_EQUAL_HEX32(letter.pixels[y * 8 + x], shown.pixels[shownIndex(x, y)]);
        }
    }
    TEST_ASSERT_EQUAL_HEX32(0x112233, shown.pixels[0 * 8 + 2]);
    TEST_ASSERT_EQUAL_HEX32(0, shown.pixels[7 * 8 + 2]);
}

void test_usb_down_tree_check_celebration_and_symbols_are_upright() {
    const float progresses[] = {0.0f, 0.5f, 1.0f};
    for (float progress : progresses) {
        quest::Frame tree;
        quest::Frame shown;
        quest::renderTreeGrowth(progress, tree);
        quest::rotateFrame(tree, config::RotationTurns, shown);
        TEST_ASSERT_EQUAL_HEX32(0, shown.pixels[0 * 8 + 2]);
        TEST_ASSERT_TRUE(shown.pixels[0 * 8 + 3] != 0);
        TEST_ASSERT_TRUE(shown.pixels[2 * 8 + 0] != 0);
        TEST_ASSERT_TRUE(shown.pixels[7 * 8 + 3] != 0);
        TEST_ASSERT_EQUAL_HEX32(0, shown.pixels[7 * 8 + 2]);
        if (progress == 0.5f) {
            TEST_ASSERT_EQUAL_HEX32(0x22CC66, shown.pixels[0 * 8 + 3]);
            TEST_ASSERT_EQUAL_HEX32(0x020C06, shown.pixels[7 * 8 + 3]);
        }
    }

    const unsigned check[] = {25, 34, 43, 36, 29, 22};
    quest::Frame mark;
    quest::Frame shown;
    for (unsigned pixel : check) { mark.pixels[pixel] = 0x004000; }
    quest::rotateFrame(mark, config::RotationTurns, shown);
    unsigned lowestRow = 8;
    unsigned lowestColumn = 0;
    unsigned rightRow = 0;
    for (unsigned index = 0; index < 64; ++index) {
        if (!shown.pixels[index]) { continue; }
        if (index / 8 < lowestRow) { lowestRow = index / 8; lowestColumn = index % 8; }
    }
    for (unsigned index = 0; index < 64; ++index) {
        if (shown.pixels[index] && index % 8 == 1) { rightRow = index / 8; }
    }
    TEST_ASSERT_EQUAL_UINT(2, lowestRow);
    TEST_ASSERT_EQUAL_UINT(4, lowestColumn);
    TEST_ASSERT_EQUAL_UINT(5, rightRow);

    quest::Frame rings;
    for (uint32_t elapsed = 0; elapsed <= 3000; elapsed += 150) {
        quest::renderCelebration(0x22CC66, elapsed, rings);
        quest::rotateFrame(rings, config::RotationTurns, shown);
        TEST_ASSERT_EQUAL_HEX32_ARRAY(rings.pixels, shown.pixels, 64);
    }

    uint8_t symbols = 0;
    for (uint8_t symbol = 1; symbol <= 16; ++symbol) {
        quest::Frame drawn;
        if (!quest::renderSymbol(symbol, 0x3366FF, drawn)) { break; }
        ++symbols;
        quest::rotateFrame(drawn, config::RotationTurns, shown);
        for (unsigned y = 0; y < 8; ++y) {
            for (unsigned x = 0; x < 8; ++x) {
                TEST_ASSERT_EQUAL_HEX32(drawn.pixels[y * 8 + x], shown.pixels[shownIndex(x, y)]);
            }
        }
        if (symbol == 3 || symbol == 6) {
            // Triangle apex and heart lobes must sit toward the physical top (matrix row 7).
            unsigned top = 0;
            unsigned bottom = 0;
            for (unsigned x = 0; x < 8; ++x) {
                if (shown.pixels[(symbol == 3 ? 7 : 5) * 8 + x]) { ++top; }
                if (shown.pixels[(symbol == 3 ? 0 : 1) * 8 + x]) { ++bottom; }
            }
            TEST_ASSERT_TRUE(symbol == 3 ? top < bottom : top > bottom);
        }
    }
    TEST_ASSERT_TRUE(symbols >= 7);
}

void test_usb_down_ball_follows_tilt_and_final_keeps_reference_rotation() {
    struct Tilt { quest::Acceleration physical; int dx; int dy; };
    const Tilt tilts[] = {{{0.5f, 0, -0.85f}, 1, 0}, {{-0.5f, 0, -0.85f}, -1, 0},
                          {{0, 0.5f, -0.85f}, 0, 1}, {{0, -0.5f, -0.85f}, 0, -1}};
    for (const Tilt &tilt : tilts) {
        nowMs = 0;
        quest::Game game;
        const quest::Acceleration content = quest::toContent(tilt.physical, config::RotationTurns);
        game.update(nowMs, {0, 0, -1});
        tick(game, {0, 0, -1}, 10);
        const int startX = 7 - int(game.pixelX());
        const int startY = 7 - int(game.pixelY());
        tick(game, content, 150);
        const int endX = 7 - int(game.pixelX());
        const int endY = 7 - int(game.pixelY());
        if (tilt.dx) { TEST_ASSERT_TRUE((endX - startX) * tilt.dx > 0); }
        if (tilt.dy) { TEST_ASSERT_TRUE((endY - startY) * tilt.dy > 0); }
    }

    for (uint8_t autoTurns = 0; autoTurns < 4; ++autoTurns) {
        TEST_ASSERT_EQUAL_UINT8(config::RotationTurns,
            quest::selectDisplayTurns(config::RotationTurns, true, true, autoTurns));
        TEST_ASSERT_EQUAL_UINT8(config::RotationTurns,
            quest::selectDisplayTurns(config::RotationTurns, false, false, autoTurns));
        TEST_ASSERT_EQUAL_UINT8(autoTurns,
            quest::selectDisplayTurns(config::RotationTurns, false, true, autoTurns));
    }

    // Only the USB-down quarter turn (matrix gravity -y, i.e. 270 deg here) makes the tree grow.
    for (unsigned degrees = 0; degrees < 360; degrees += 90) {
        quest::UprightHold hold(config::RotationTurns);
        const float angle = float(degrees) * 3.14159265f / 180.0f;
        const quest::Acceleration vertical = {cosf(angle), sinf(angle), 0};
        unsigned completions = 0;
        for (uint32_t now = 0; now <= quest::UprightHold::FillMs; now += 20) {
            if (hold.update(now, vertical, true)) { ++completions; }
        }
        TEST_ASSERT_EQUAL_UINT(degrees == 270 ? 1 : 0, completions);
    }
}
void test_auto_orientation_ignores_flat_shake_diagonal_and_brief_tilts() {
    quest::OrientationTracker tracker(2);
    for (uint32_t ms = 0; ms <= 3000; ms += 20) { tracker.update(ms, {0.2f, 0.3f, -0.93f}); }
    TEST_ASSERT_EQUAL_UINT8(2, tracker.quarterTurns());
    for (uint32_t ms = 3000; ms <= 6000; ms += 20) { tracker.update(ms, {0.0f, 1.8f, 0.0f}); }
    TEST_ASSERT_EQUAL_UINT8(2, tracker.quarterTurns());
    for (uint32_t ms = 6000; ms <= 9000; ms += 20) { tracker.update(ms, {0.7f, 0.7f, 0.0f}); }
    TEST_ASSERT_EQUAL_UINT8(2, tracker.quarterTurns());
    for (uint32_t ms = 9000; ms <= 9900; ms += 20) { tracker.update(ms, {0.0f, 1.0f, 0.0f}); }
    TEST_ASSERT_EQUAL_UINT8(2, tracker.quarterTurns());
    tracker.update(9920, {0.0f, 1.0f, 0.9f});
    for (uint32_t ms = 9940; ms <= 10800; ms += 20) { tracker.update(ms, {0.0f, 1.0f, 0.0f}); }
    TEST_ASSERT_EQUAL_UINT8(2, tracker.quarterTurns());
    for (uint32_t ms = 10820; ms <= 12000; ms += 20) { tracker.update(ms, {0.1f, 0.98f, 0.1f}); }
    TEST_ASSERT_EQUAL_UINT8(0, tracker.quarterTurns());
    tracker.update(12020, {NAN, 0.0f, 0.0f});
    TEST_ASSERT_EQUAL_UINT8(0, tracker.quarterTurns());
}

void test_ball_does_not_depend_on_team_identity() {
    nowMs = 0;
    quest::Game game;
    for (unsigned sample = 0; sample < 100; ++sample) {
        tick(game, {0.1f, -0.1f, -1});
        TEST_ASSERT_EQUAL_INT(int(quest::State::Locked), int(game.state()));
        quest::Frame reference;
        quest::render(game, {0, 1, 'A'}, reference);
        for (unsigned shape = 0; shape < 3; ++shape) {
            quest::Frame actual;
            quest::render(game, {0x00B060, 7, 'Z', static_cast<quest::TeamShape>(shape)}, actual);
            TEST_ASSERT_EQUAL_HEX32_ARRAY(reference.pixels, actual.pixels, 64);
        }
    }
}

void test_personal_symbol_registry_and_8x8_rendering() {
    const uint8_t expected[7][8] = {
        {0x3C, 0x66, 0xC3, 0xC3, 0xC3, 0xC3, 0x66, 0x3C},
        {0x7E, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x7E},
        {0x18, 0x24, 0x42, 0x42, 0x81, 0x81, 0x81, 0xFF},
        {0xC3, 0x66, 0x3C, 0x18, 0x18, 0x3C, 0x66, 0xC3},
        {0x00, 0x00, 0x00, 0x7E, 0x7E, 0x00, 0x00, 0x00},
        {0x00, 0x66, 0xFF, 0xFF, 0x7E, 0x3C, 0x18, 0x00},
        {0x18, 0x18, 0x5A, 0x3C, 0xFF, 0x66, 0x42, 0x00},
    };
    const char *names[] = {"Rond", "Carré", "Triangle", "Croix", "Trait", "Cœur", "Étoile"};
    quest::Frame frame;
    for (uint8_t id = 1; id <= 7; ++id) {
        const quest::SymbolDefinition *definition = quest::symbolDefinition(id);
        TEST_ASSERT_NOT_NULL(definition);
        TEST_ASSERT_EQUAL_UINT8(id, definition->id);
        TEST_ASSERT_EQUAL_STRING(names[id - 1], definition->name);
        TEST_ASSERT_TRUE(quest::renderSymbol(id, 0x22CC66, frame));
        unsigned lit = 0;
        for (unsigned row = 0; row < 8; ++row) {
            TEST_ASSERT_EQUAL_UINT8(expected[id - 1][row], definition->rows[row]);
            for (unsigned column = 0; column < 8; ++column) {
                const bool on = expected[id - 1][row] & (0x80 >> column);
                TEST_ASSERT_EQUAL_HEX32(on ? 0x22CC66 : 0, frame.pixels[row * 8 + column]);
                if (on) { ++lit; }
            }
        }
        TEST_ASSERT_GREATER_THAN_UINT(0, lit);
        for (uint8_t other = 1; other < id; ++other) {
            bool differs = false;
            for (unsigned row = 0; row < 8; ++row) {
                differs = differs || expected[id - 1][row] != expected[other - 1][row];
            }
            TEST_ASSERT_TRUE(differs);
        }
    }
    for (unsigned i = 0; i < 64; ++i) { frame.pixels[i] = 0xFFFFFF; }
    TEST_ASSERT_FALSE(quest::renderSymbol(0, 0x22CC66, frame));
    for (uint32_t pixel : frame.pixels) { TEST_ASSERT_EQUAL_HEX32(0, pixel); }
    TEST_ASSERT_NULL(quest::symbolDefinition(8));
}

void test_challenge1_renderer_never_uses_personal_symbols() {
    nowMs = 0;
    quest::Game game;
    game.update(nowMs, {0, 0, -1});
    reachTarget(game);
    quest::Frame frame;
    quest::render(game, {0x22CC66, 1, 'A', quest::TeamShape::Circle}, frame);
    const uint8_t teamRows[] = {0, 60, 126, 126, 126, 126, 60, 0};
    for (unsigned row = 0; row < 8; ++row) {
        for (unsigned column = 0; column < 8; ++column) {
            const bool on = teamRows[row] & (0x80 >> column);
            TEST_ASSERT_EQUAL_HEX32(on ? 0x22CC66 : 0, frame.pixels[row * 8 + column]);
        }
    }
}

void test_render_color_and_all_characters() {
    nowMs = 0;
    quest::Game game;
    quest::Frame frame;
    quest::Identity identity = {0x123456, 0, 'A'};
    quest::render(game, identity, frame);
    TEST_ASSERT_EQUAL_HEX32(0xFF5000, frame.pixels[27]);
    TEST_ASSERT_EQUAL_HEX32(0x0088FF, frame.pixels[49]);
    reachTarget(game);
    quest::render(game, identity, frame);
    unsigned lit = 0;
    for (uint32_t pixel : frame.pixels) {
        if (pixel != 0) {
            ++lit;
            TEST_ASSERT_EQUAL_HEX32(identity.color, pixel);
        }
    }
    TEST_ASSERT_EQUAL_UINT(32, lit);
    TEST_ASSERT_EQUAL_HEX32(0, frame.pixels[0]);
    tick(game, {0, 0, -1}, 50);
    tick(game, {0, 0, -3});
    tick(game, {0, 0, -1}, 4);
    for (unsigned digit = 0; digit < 10; ++digit) {
        identity.digit = digit;
        quest::render(game, identity, frame);
        lit = 0;
        for (uint32_t pixel : frame.pixels) {
            if (pixel) { ++lit; TEST_ASSERT_EQUAL_HEX32(identity.color, pixel); }
        }
        TEST_ASSERT_GREATER_THAN_UINT(0, lit);
        TEST_ASSERT_EQUAL_HEX32(0, frame.pixels[63]);
    }
    tick(game, {0, 0, -1}, 50);
    tick(game, {0, 0, -3});
    tick(game, {0, 0, -1}, 4);
    for (char letter = 'A'; letter <= 'Z'; ++letter) {
        identity.letter = letter;
        quest::render(game, identity, frame);
        lit = 0;
        for (uint32_t pixel : frame.pixels) {
            if (pixel) { ++lit; TEST_ASSERT_EQUAL_HEX32(identity.color, pixel); }
        }
        TEST_ASSERT_GREATER_THAN_UINT(0, lit);
        TEST_ASSERT_EQUAL_HEX32(0, frame.pixels[63]);
    }
}

#ifndef ARDUINO
const char *identityVectors;
void test_shared_team_identities_and_symmetric_8x8_silhouettes() {
    for (unsigned first = 0; first < 3; ++first) {
        quest::Frame reference;
        quest::renderTeamIdentity(static_cast<quest::TeamShape>(first), 0xFFFFFF, reference.pixels);
        quest::Frame rotated;
        quest::rotateFrame(reference, 1, rotated);
        TEST_ASSERT_EQUAL_HEX32_ARRAY(reference.pixels, rotated.pixels, 64);
        for (unsigned second = first + 1; second < 3; ++second) {
            quest::Frame other;
            quest::renderTeamIdentity(static_cast<quest::TeamShape>(second), 0xFFFFFF, other.pixels);
            unsigned different = 0;
            for (unsigned pixel = 0; pixel < 64; ++pixel) {
                if (reference.pixels[pixel] != other.pixels[pixel]) { ++different; }
            }
            TEST_ASSERT_GREATER_OR_EQUAL_UINT(8, different);
        }
    }
    std::ifstream input(identityVectors);
    TEST_ASSERT_TRUE(input.good());
    std::string line;
    unsigned count = 0;
    while (std::getline(input, line)) {
        StaticJsonDocument<1024> doc;
        TEST_ASSERT_FALSE(bool(deserializeJson(doc, line)));
        const char *names[] = {"circle", "square", "diamond"};
        const auto shape = quest::teamShape(doc["team_id"]);
        TEST_ASSERT_EQUAL_STRING(doc["team_shape"].as<const char *>(), names[unsigned(shape)]);
        const uint32_t color = strtoul(doc["color"], nullptr, 16);
        nowMs = 0;
        quest::Game game;
        game.update(nowMs, {0, 0, -1});
        reachTarget(game);
        TEST_ASSERT_EQUAL_INT(int(quest::State::Color), int(game.state()));
        quest::Frame frame;
        quest::render(game, {color, 1, 'A', shape}, frame);
        unsigned lit = 0;
        for (unsigned row = 0; row < 8; ++row) {
            for (unsigned column = 0; column < 8; ++column) {
                const uint32_t pixel = frame.pixels[row * 8 + column];
                const bool expected = doc["rows"][row].as<unsigned>() & (0x80 >> column);
                TEST_ASSERT_EQUAL_HEX32(expected ? color : 0, pixel);
                TEST_ASSERT_EQUAL_HEX32(pixel, frame.pixels[row * 8 + 7 - column]);
                TEST_ASSERT_EQUAL_HEX32(pixel, frame.pixels[(7 - row) * 8 + column]);
                if (row == 0 || row == 7 || column == 0 || column == 7) {
                    TEST_ASSERT_EQUAL_HEX32(0, pixel);
                }
                if (pixel) { ++lit; }
            }
        }
        const unsigned expectedLit[] = {32, 16, 24};
        TEST_ASSERT_EQUAL_UINT(expectedLit[unsigned(shape)], lit);
        for (unsigned clue = 0; clue < 2; ++clue) {
            tick(game, {0, 0, -1}, 50);
            tick(game, {0, 0, -3});
            tick(game, {0, 0, -1}, 4);
            TEST_ASSERT_EQUAL_INT(int(clue == 0 ? quest::State::Digit : quest::State::Letter), int(game.state()));
            for (unsigned glyph = 0; glyph < (clue == 0 ? 10U : 26U); ++glyph) {
                const char letter = char('A' + (clue == 0 ? 0 : glyph));
                const uint8_t digit = clue == 0 ? glyph : 1;
                quest::Frame white;
                quest::render(game, {0xFFFFFF, digit, letter, shape}, white);
                quest::render(game, {color, digit, letter, shape}, frame);
                for (unsigned pixel = 0; pixel < 64; ++pixel) {
                    TEST_ASSERT_EQUAL_HEX32(white.pixels[pixel] ? color : 0, frame.pixels[pixel]);
                }
            }
        }
        ++count;
    }
    TEST_ASSERT_EQUAL_UINT(10, count);
}
#endif
}

void setup() {
#ifdef ARDUINO
    delay(2000);
#endif
    UNITY_BEGIN();
    RUN_TEST(test_requires_target_and_hold);
    RUN_TEST(test_shake_cycles_once_until_quiet);
    RUN_TEST(test_edges_and_timer_wrap);
    RUN_TEST(test_missing_samples_do_not_unlock);
    RUN_TEST(test_hold_requires_five_seconds_and_resets_on_exit);
    RUN_TEST(test_hold_exact_threshold_and_progress);
    RUN_TEST(test_render_color_and_all_characters);
    RUN_TEST(test_ball_does_not_depend_on_team_identity);
    RUN_TEST(test_personal_symbol_registry_and_8x8_rendering);
    RUN_TEST(test_challenge1_renderer_never_uses_personal_symbols);
#ifndef ARDUINO
    RUN_TEST(test_shared_team_identities_and_symmetric_8x8_silhouettes);
#endif
    RUN_TEST(test_protocol_validation_and_duplicates);
    RUN_TEST(test_remote_animation_expiry_and_resume);
    RUN_TEST(test_celebration_reuses_team_color_and_yields_to_new_phase);
    RUN_TEST(test_small_shakes_in_all_directions_and_orientations);
    RUN_TEST(test_continuous_shaking_requires_a_pause);
    RUN_TEST(test_race_shake_rejects_idle_taps_and_ordinary_motion);
    RUN_TEST(test_race_shake_requires_three_well_spaced_impulses);
    RUN_TEST(test_race_shake_timing_boundaries_and_sample_cadence);
    RUN_TEST(test_race_shake_latches_until_calm_and_allows_next_gesture);
    RUN_TEST(test_race_shake_rejects_damped_vibration_and_late_two_variations);
    RUN_TEST(test_race_shake_accepts_logged_asymmetric_profile_and_recovers_after_window);
    RUN_TEST(test_race_shake_resets_on_sample_gap_or_context_reset);
    RUN_TEST(test_final_upright_axis_sign_is_usb_down);
    RUN_TEST(test_final_upright_requires_tree_pointing_up_and_fills_in_three_seconds);
    RUN_TEST(test_final_upright_thresholds_hysteresis_and_oscillations);
    RUN_TEST(test_final_upright_rejects_invalid_or_missing_measurements);
    RUN_TEST(test_final_upright_progress_drains_resumes_and_validates_once);
    RUN_TEST(test_final_tree_grows_bottom_up_in_enki_green);
    RUN_TEST(test_final_white_sparkle_is_bounded_and_smooth);
    RUN_TEST(test_noise_slow_tilt_and_single_sample_do_not_switch);
    RUN_TEST(test_shake_transition_blanks_for_80_ms);
    RUN_TEST(test_bulb_controls_fade_and_validation);
    RUN_TEST(test_bulb_orders_state_and_persistence);
    RUN_TEST(test_all_scenes_render_and_animate);
    RUN_TEST(test_final_tree_reuses_christmas_scene_and_usb_down_rotation);
    RUN_TEST(test_scenes_match_web_preview);
    RUN_TEST(test_rotation_moves_pixels_clockwise);
    RUN_TEST(test_auto_orientation_keeps_content_upright);
    RUN_TEST(test_auto_orientation_ignores_flat_shake_diagonal_and_brief_tilts);
    RUN_TEST(test_usb_down_reference_rotation_maps_corners_and_asymmetric_content);
    RUN_TEST(test_usb_down_tree_check_celebration_and_symbols_are_upright);
    RUN_TEST(test_usb_down_ball_follows_tilt_and_final_keeps_reference_rotation);
    UNITY_END();
}

void loop() {}

#ifndef ARDUINO
void setUp() {}
void tearDown() {}
int main(int argc, char **argv) {
    if (argc != 2) { return 2; }
    identityVectors = argv[1];
    setup();
    return Unity.TestFailures ? 1 : 0;
}
#endif