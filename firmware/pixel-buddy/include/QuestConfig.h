#pragma once

#include "Display.h"

#ifndef QUEST_ENABLE_BLE_TEST
#define QUEST_ENABLE_BLE_TEST 0
#endif
#ifndef QUEST_RADIO_CHANNEL
#define QUEST_RADIO_CHANNEL 1
#endif
#ifndef QUEST_BRIGHTNESS
#define QUEST_BRIGHTNESS 20
#endif
// Single display reference for every Quest renderer, applied once by rotateFrame() in main.cpp:
// Buddy held with its USB port down, LED matrix facing the player. Clockwise degrees; 180 maps
// content (x, y) to matrix (7 - x, 7 - y). Independent from the IMU mounting in boardToMatrix().
#ifndef QUEST_ROTATION
#define QUEST_ROTATION 180
#endif
// Legacy Bulb and BLE remote renderers (QUEST_ENABLE_BLE_TEST builds only) keep their historical reference.
#ifndef QUEST_BULB_ROTATION
#define QUEST_BULB_ROTATION 0
#endif
#ifndef QUEST_AUTO_ORIENT
#define QUEST_AUTO_ORIENT 1
#endif

static_assert(QUEST_ENABLE_BLE_TEST == 0 || QUEST_ENABLE_BLE_TEST == 1, "BLE test flag must be 0 or 1");
static_assert(QUEST_RADIO_CHANNEL >= 1 && QUEST_RADIO_CHANNEL <= 11, "Radio channel must be 1..11");
#if defined(QUEST_DEVICE_ID) || defined(QUEST_COLOR_RGB) || defined(QUEST_DIGIT) || defined(QUEST_LETTER_ASCII)
#error "Per-device game build flags are obsolete: use the common binary and server assignment."
#endif
static_assert(QUEST_BRIGHTNESS >= 1 && QUEST_BRIGHTNESS <= 32, "Brightness limited to 1..32 for board safety");
static_assert(QUEST_ROTATION == 0 || QUEST_ROTATION == 90 || QUEST_ROTATION == 180 || QUEST_ROTATION == 270,
              "Rotation must be 0, 90, 180 or 270 (clockwise)");
static_assert(QUEST_BULB_ROTATION == 0 || QUEST_BULB_ROTATION == 90 || QUEST_BULB_ROTATION == 180 ||
              QUEST_BULB_ROTATION == 270, "Bulb rotation must be 0, 90, 180 or 270 (clockwise)");
static_assert(QUEST_AUTO_ORIENT == 0 || QUEST_AUTO_ORIENT == 1, "Auto orientation must be 0 or 1");

namespace config {
constexpr uint8_t LedPin = 14;
constexpr uint8_t SdaPin = 11;
constexpr uint8_t SclPin = 12;
constexpr uint8_t RotationTurns = QUEST_ROTATION / 90;
constexpr uint8_t BulbRotationTurns = QUEST_BULB_ROTATION / 90;
constexpr bool AutoOrient = QUEST_AUTO_ORIENT == 1;
#if QUEST_ENABLE_BLE_TEST
constexpr quest::Identity TestIdentity = {0x22CC66, 7, 'A'};
#endif

// QMI8658 axes as mounted on the Waveshare board, expressed in matrix space (x right, y down).
inline quest::Acceleration boardToMatrix(float x, float y, float z) { return {-y, x, z}; }
}