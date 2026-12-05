#include <Arduino.h>
#include <FastLED.h>
#include <Preferences.h>
#include <Wire.h>
#include <SensorQMI8658.hpp>
#include <string.h>
#include "Bulb.h"
#include "Control.h"
#include "Orientation.h"
#include "ShakeDetector.h"
#include "Finale.h"
#include "QuestConfig.h"
#if QUEST_ENABLE_BLE_TEST
#include "RadioControl.h"
#include <esp_system.h>
#else
#include "QuestRadio.h"
#endif

namespace {
constexpr uint32_t BulbSaveDelayMs = 2000;
CRGB leds[64];
SensorQMI8658 imu;
Preferences storage;
quest::Game game;
quest::Bulb bulb;
quest::Controller controller;
quest::Frame frame;
quest::Frame displayed;
quest::OrientationTracker orientation(config::RotationTurns);
quest::ShakeDetector shakeDetector;
#if !QUEST_ENABLE_BLE_TEST
quest::UprightHold finalOrientation(config::RotationTurns);
quest::WhiteSparkle finalSparkle;
quest::FinalMode previousFinalMode = quest::FinalMode::None;
uint32_t finalTreeStartedMs = 0;
uint32_t previousFinalRevision = 0;
#endif
quest::Acceleration latestAcceleration = {};
bool paired = false;
bool bulbDirty = false;
uint32_t bulbChangedMs = 0;
bool imuReady = false;
uint32_t lastSampleMs = 0;
uint32_t lastAttemptMs = 0;
uint32_t lastPollMs = 0;
uint32_t lastFrameMs = 0;
quest::Identity identity() {
#if QUEST_ENABLE_BLE_TEST
  return config::TestIdentity;
#else
  const auto &assignment = production::session().assignment();
  return {assignment.color, assignment.position, assignment.letter, quest::teamShape(assignment.team)};
#endif
}

#if QUEST_SHAKE_DIAGNOSTICS
#if QUEST_ENABLE_BLE_TEST
#error "QUEST_SHAKE_DIAGNOSTICS requires the production radio (QUEST_ENABLE_BLE_TEST=0)"
#endif
void logShakeDiagnostic() {
  quest::ShakeDetector::Diagnostic diagnostic;
  if (!shakeDetector.takeDiagnostic(diagnostic)) { return; }
  const char *event = diagnostic.kind == quest::ShakeDetector::DiagnosticKind::Variation ? "variation" :
                      diagnostic.kind == quest::ShakeDetector::DiagnosticKind::RejectedCalm ? "reject-calm" :
                      diagnostic.kind == quest::ShakeDetector::DiagnosticKind::RejectedWindow ? "reject-window" :
                      diagnostic.kind == quest::ShakeDetector::DiagnosticKind::RejectedGap ? "reject-gap" :
                      diagnostic.kind == quest::ShakeDetector::DiagnosticKind::RearmedCalm ? "rearmed-calm" :
                      diagnostic.kind == quest::ShakeDetector::DiagnosticKind::Gesture ? "recognized" : "none";
  Serial.printf("SHAKE %s variations=%u activity=%.2fg peak=%.2fg prominence=%.2fg strong=%.0fms span=%lums\n",
                event, unsigned(diagnostic.variations), diagnostic.activityG,
                diagnostic.peakG, diagnostic.variationG, diagnostic.strongMs,
                static_cast<unsigned long>(diagnostic.spanMs));
}

// Opt-in raw IMU capture for offline replay: samples are buffered in RAM while recording and
// exported a few lines per loop afterwards so serial output never stalls the IMU cadence.
constexpr uint32_t CaptureDurationMs = 6000;
constexpr uint16_t CaptureCapacity = 800;
constexpr uint8_t CaptureLinesPerLoop = 8;
constexpr uint32_t CaptureLateSampleMs = 12;
struct CaptureSample {
  uint32_t ms;
  float x, y, z;
  uint8_t flags;
};
enum class CaptureState : uint8_t { Idle, Recording, Exporting };
CaptureSample captureSamples[CaptureCapacity];
CaptureState captureState = CaptureState::Idle;
const char *captureLabel = "";
uint16_t captureId = 0;
uint16_t captureCount = 0;
uint16_t captureExported = 0;
uint32_t captureOverflow = 0;
uint32_t captureStartedMs = 0;

void startCapture(const char *label) {
  if (captureState != CaptureState::Idle) {
    Serial.println("SC-BUSY");
    return;
  }
  captureLabel = label;
  captureCount = captureExported = 0;
  captureOverflow = 0;
  captureStartedMs = millis();
  ++captureId;
  captureState = CaptureState::Recording;
  Serial.printf("SC-START id=%u label=%s durationMs=%lu race=%u\n", unsigned(captureId), label,
                static_cast<unsigned long>(CaptureDurationMs),
                unsigned(production::session().raceActive()));
}

void recordCapture(uint32_t ms, const quest::Acceleration &value, uint8_t flags) {
  if (captureState != CaptureState::Recording) { return; }
  if (captureCount < CaptureCapacity) {
    captureSamples[captureCount++] = {ms, value.x, value.y, value.z, flags};
  } else {
    ++captureOverflow;
  }
}

void serviceCapture(uint32_t nowMs) {
  if (captureState == CaptureState::Recording && nowMs - captureStartedMs >= CaptureDurationMs) {
    uint32_t maxGapMs = 0;
    unsigned lateSamples = 0;
    for (uint16_t i = 1; i < captureCount; ++i) {
      const uint32_t gap = captureSamples[i].ms - captureSamples[i - 1].ms;
      if (gap > maxGapMs) { maxGapMs = gap; }
      if (gap > CaptureLateSampleMs) { ++lateSamples; }
    }
    Serial.printf("SC-BEGIN id=%u label=%s samples=%u overflow=%lu maxGapMs=%lu gapsOver%lums=%u\n",
                  unsigned(captureId), captureLabel, unsigned(captureCount),
                  static_cast<unsigned long>(captureOverflow), static_cast<unsigned long>(maxGapMs),
                  static_cast<unsigned long>(CaptureLateSampleMs), lateSamples);
    Serial.println("SC-COLUMNS t_ms,ax_g,ay_g,az_g,flags");
    captureState = CaptureState::Exporting;
  }
  if (captureState != CaptureState::Exporting) { return; }
  for (uint8_t i = 0; i < CaptureLinesPerLoop && captureExported < captureCount; ++i) {
    const CaptureSample &sample = captureSamples[captureExported++];
    Serial.printf("SC,%lu,%.4f,%.4f,%.4f,%u\n",
                  static_cast<unsigned long>(sample.ms - captureStartedMs),
                  sample.x, sample.y, sample.z, unsigned(sample.flags));
  }
  if (captureExported == captureCount) {
    Serial.printf("SC-END id=%u samples=%u\n", unsigned(captureId), unsigned(captureCount));
    captureState = CaptureState::Idle;
  }
}
#endif

bool gameEnabled() {
#if QUEST_ENABLE_BLE_TEST
  return !paired && !controller.active(millis());
#else
  return production::session().playing();
#endif
}

bool startImu() {
  for (uint8_t address : {uint8_t(0x6B), uint8_t(0x6A)}) {
    Wire.beginTransmission(address);
    if (Wire.endTransmission() != 0) {
      continue;
    }
    if (imu.begin(Wire, address) &&
      imu.configAccelerometer(SensorQMI8658::ACC_RANGE_8G,
                  SensorQMI8658::ACC_ODR_125Hz,
                  SensorQMI8658::LPF_OFF) == 0 &&
      imu.enableAccelerometer()) {
      Serial.printf("QMI8658 ready at 0x%02X\n", address);
      return true;
    }
  }
  Serial.println("QMI8658 unavailable; retrying in 2 seconds");
  return false;
}

void publishBulb() {
#if QUEST_ENABLE_BLE_TEST
  uint8_t bytes[quest::PacketSize];
  quest::encodeBulbState(bulb.settings(), paired, bytes);
  radio::publishBulbState(bytes);
#endif
}

void saveBulb() {
  const quest::BulbSettings settings = bulb.settings();
  storage.putBytes("bulb", &settings, sizeof(settings));
  bulbDirty = false;
}

void setPaired(bool value) {
  paired = value;
  storage.putBool("paired", value);
#if QUEST_ENABLE_BLE_TEST
  radio::setBulbMode(value);
  if (value) { orientation = quest::OrientationTracker(config::BulbRotationTurns); }
#endif
  if (!value) { game = quest::Game{}; }
  publishBulb();
  Serial.printf("Mode %s\n", value ? "ampoule" : "jeu");
}

// Result codes match the BLE status: 1 applied, 2 duplicate, 3 ignored in game mode, 4 invalid.
uint8_t handleOrder(const quest::Order &order, uint32_t nowMs) {
  if (!controller.accept(order, nowMs)) { return 2; }
  if (order.command == quest::Command::ResetGame) {
    game = quest::Game{};
    return 1;
  }
  if (order.command == quest::Command::Pair) {
    if (paired != (order.value == 1)) { setPaired(order.value == 1); }
    return 1;
  }
  if (!quest::isBulbCommand(order.command)) { return 1; }
  if (!paired) { return 3; }
  if (!quest::applyToBulb(bulb, order, nowMs)) { return 4; }
  bulbDirty = true;
  bulbChangedMs = nowMs;
  publishBulb();
  return 1;
}

// The tilt-driven ball game keeps the fixed rotation; bulb and unlocked reveal (color/digit/letter) follow gravity.
bool autoOriented() {
#if QUEST_ENABLE_BLE_TEST
  return config::AutoOrient && (paired || game.state() != quest::State::Locked);
#else
  return config::AutoOrient && (paired || (gameEnabled() && game.state() != quest::State::Locked));
#endif
}

uint8_t displayTurns() {
#if QUEST_ENABLE_BLE_TEST
  const bool finalActive = false;
  if (paired || controller.active(millis())) {
    return quest::selectDisplayTurns(config::BulbRotationTurns, false, autoOriented(),
                                     orientation.quarterTurns());
  }
#else
  // The growing tree and its validation keep fixed pixel coordinates; detection ignores in-plane rotation.
  const bool finalActive = production::session().finalMode() != quest::FinalMode::None;
#endif
  return quest::selectDisplayTurns(config::RotationTurns, finalActive, autoOriented(),
                                   orientation.quarterTurns());
}

void showFrame(bool sensorFault, uint32_t nowMs) {
  bulb.update(nowMs);
#if QUEST_ENABLE_BLE_TEST
  const bool remoteActive = controller.active(nowMs);
#else
  const bool remoteActive = false;
#endif
  if (remoteActive) {
    controller.render(nowMs, frame);
  } else if (paired) {
    bulb.render(nowMs, frame);
  } else {
#if !QUEST_ENABLE_BLE_TEST
    const quest::FinalMode finalMode = production::session().finalMode();
    if (finalMode == quest::FinalMode::White) {
      finalSparkle.render(nowMs, frame);
    } else if (finalMode == quest::FinalMode::Orient) {
      quest::renderTreeGrowth(finalOrientation.progress(), frame);
    } else if (finalMode == quest::FinalMode::Tree) {
      quest::renderScene(quest::ChristmasScene, nowMs - finalTreeStartedMs, frame);
    } else if (production::session().finalCelebrationActive(nowMs)) {
      quest::renderCelebration(0x22CC66, production::session().celebrationElapsed(nowMs), frame);
    } else if (finalMode == quest::FinalMode::LocalLocked || finalMode == quest::FinalMode::Validated) {
      quest::renderTreeGrowth(1.0f, frame);
    } else if (production::session().raceActive()) {
      quest::renderSymbol(production::session().assignment().symbol,
                          production::session().assignment().color, frame);
    } else if (production::session().celebrating()) {
      quest::renderCelebration(production::session().assignment().color,
        production::session().celebrationElapsed(nowMs), frame);
    } else if (!production::session().playing()) {
      production::session().renderWaiting(nowMs, frame.pixels);
    } else {
      quest::render(game, identity(), frame);
      if (production::session().lossFlash(nowMs)) { frame.pixels[63] = 0x800000; }
    }
#else
    quest::render(game, identity(), frame);
#endif
  }
  if (sensorFault && !remoteActive && !paired && gameEnabled()) {
    frame = quest::Frame{};
    for (unsigned index = 0; index < 8; ++index) {
      frame.pixels[index * 8 + index] = 0xFF0000;
      frame.pixels[index * 8 + 7 - index] = 0xFF0000;
    }
  }
  quest::rotateFrame(frame, displayTurns(), displayed);
  for (unsigned index = 0; index < 64; ++index) {
    leds[index] = CRGB(displayed.pixels[index]);
  }
  FastLED.show();
}
}

void setup() {
  Serial.begin(115200);
  FastLED.addLeds<WS2812B, config::LedPin, RGB>(leds, 64);
  FastLED.setBrightness(QUEST_BRIGHTNESS);
  FastLED.setMaxPowerInVoltsAndMilliamps(5, 500);
  FastLED.clear(true);
  Wire.begin(config::SdaPin, config::SclPin);
  Wire.setClock(400000);
  Wire.setTimeOut(20);
  imuReady = startImu();
  lastSampleMs = millis();
  lastAttemptMs = millis();
#if QUEST_ENABLE_BLE_TEST
  if (!storage.begin("enki", false)) { Serial.println("BLE test: NVS open failed"); }
  paired = storage.getBool("paired", false);
  if (paired) { orientation = quest::OrientationTracker(config::BulbRotationTurns); }
  quest::BulbSettings settings;
  if (storage.getBytesLength("bulb") == sizeof(settings) &&
      storage.getBytes("bulb", &settings, sizeof(settings)) == sizeof(settings)) {
    bulb.restore(settings, millis());
  }
  radio::setBulbMode(paired);
  uint8_t mac[6] = {};
  if (esp_efuse_mac_get_default(mac) != ESP_OK) { Serial.println("BLE test: eFuse MAC read failed"); }
  if (!radio::begin((uint16_t(mac[4]) << 8) | mac[5])) { Serial.println("BLE test: radio initialization failed"); }
  publishBulb();
  Serial.printf("Mode %s\n", paired ? "ampoule" : "jeu");
#else
  if (!production::begin()) { Serial.println("Quest: startup failed; waiting, no autonomous game"); }
  uint32_t seed = 2166136261UL;
  for (const char *id = production::hardware(); *id; ++id) { seed = (seed ^ uint8_t(*id)) * 16777619UL; }
  finalSparkle.setSeed(seed);
#endif
}

void loop() {
  const uint32_t nowMs = millis();
#if QUEST_ENABLE_BLE_TEST
  radio::poll(nowMs);
  quest::Order order;
  bool fromBle = false;
  for (unsigned count = 0; count < 8 && radio::receive(order, fromBle); ++count) {
    const uint8_t result = handleOrder(order, nowMs);
    if (result != 2) {
      Serial.printf("Remote command=%u value=%lu sequence=%lu source=%s result=%u\n", unsigned(order.command),
                    static_cast<unsigned long>(order.value), static_cast<unsigned long>(order.sequence),
                    fromBle ? "BLE" : "ESP-NOW", unsigned(result));
    }
    if (fromBle) {
      const bool sent = radio::broadcast(order, nowMs);
      radio::acknowledge(order, sent ? result : 5);
    }
  }
  if (bulbDirty && nowMs - bulbChangedMs >= BulbSaveDelayMs) { saveBulb(); }
#else
  const bool wasPlaying = production::session().playing();
  char previousSession[37];
  strcpy(previousSession, production::session().sessionId());
  production::poll(nowMs);
  const quest::FinalMode currentFinalMode = production::session().finalMode();
  const uint32_t currentFinalRevision = production::session().finalRevision();
  if (currentFinalMode != previousFinalMode || currentFinalRevision != previousFinalRevision) {
    if (currentFinalMode == quest::FinalMode::White) { finalSparkle.begin(nowMs); }
    if (currentFinalMode == quest::FinalMode::Tree && previousFinalMode != quest::FinalMode::Tree) {
      finalTreeStartedMs = nowMs;
    }
    if (currentFinalMode != quest::FinalMode::Orient) { finalOrientation.reset(); }
    previousFinalMode = currentFinalMode;
    previousFinalRevision = currentFinalRevision;
  }
  if (production::session().playing() &&
      (!wasPlaying || strcmp(previousSession, production::session().sessionId()) != 0)) {
    game = quest::Game{};
  }
  if (production::session().state() == quest::SessionState::Clues && game.state() == quest::State::Locked) {
    game.revealClues();
  }
  if (!production::session().raceActive()) { shakeDetector.reset(); }
#endif
  if (!imuReady && nowMs - lastAttemptMs >= 2000) {
    lastAttemptMs = nowMs;
    imuReady = startImu();
    lastSampleMs = millis();
  }
  if (imuReady && nowMs - lastPollMs >= 10) {
    lastPollMs = nowMs;
    quest::Acceleration raw;
    const bool accelerationReady = imu.update() & SensorQMI8658::STATUS0_ACCEL_DATA_READY;
    if (accelerationReady && imu.getAccelerometer(raw.x, raw.y, raw.z)) {
      const quest::Acceleration physical = config::boardToMatrix(raw.x, raw.y, raw.z);
      const quest::State previous = game.state();
      lastSampleMs = millis();
      latestAcceleration = physical;
      if (gameEnabled()) {
        game.update(lastSampleMs, quest::toContent(physical, config::RotationTurns));
      }
#if !QUEST_ENABLE_BLE_TEST
  if (production::session().finalMode() == quest::FinalMode::Orient) {
    if (finalOrientation.update(lastSampleMs, physical, true)) {
      production::session().finalLock(lastSampleMs);
    }
  }
      const bool raceActive = production::session().raceActive();
      bool shakeRecognized = false;
      if (raceActive) {
        shakeRecognized = shakeDetector.update(lastSampleMs, physical);
#if QUEST_SHAKE_DIAGNOSTICS
        logShakeDiagnostic();
#endif
        if (shakeRecognized) { production::sendShake(); }
      }
#if QUEST_SHAKE_DIAGNOSTICS
      recordCapture(lastSampleMs, physical,
                    uint8_t(raceActive ? 1 : 0) | uint8_t(shakeRecognized ? 2 : 0));
#endif
#endif
      if (previous == quest::State::Locked && game.state() != quest::State::Locked) {
        orientation = quest::OrientationTracker(config::RotationTurns);
#if !QUEST_ENABLE_BLE_TEST
        production::session().cluesReached();
#endif
      }
      if (autoOriented()) {
        orientation.update(lastSampleMs, physical);
      }
      if (game.state() != previous) {
        Serial.printf("Game state=%u, color=%06lX, position=%u, letter=%c\n",
                unsigned(game.state()), static_cast<unsigned long>(identity().color),
                unsigned(identity().digit), identity().letter);
      }
    }
#if !QUEST_ENABLE_BLE_TEST
    else if (accelerationReady && production::session().finalMode() == quest::FinalMode::Orient) {
      finalOrientation.update(nowMs, {}, false);
    }
#endif
    if (millis() - lastSampleMs > 1000) {
      imuReady = false;
      lastAttemptMs = millis();
      Serial.println("IMU data timeout");
    }
  }
#if !QUEST_ENABLE_BLE_TEST
  if (production::session().finalMode() == quest::FinalMode::Orient &&
      millis() - lastSampleMs > 100) {
    finalOrientation.update(millis(), {}, false);
  }
#endif
  const uint32_t displayMs = millis();
  if (displayMs - lastFrameMs >= 20) {
    lastFrameMs = displayMs;
    showFrame(!imuReady || displayMs - lastSampleMs > 250, displayMs);
  }
  const int command = Serial.available() ? Serial.read() : -1;
#if QUEST_SHAKE_DIAGNOSTICS
  if (command == '1') { startCapture("tap"); }
  if (command == '2') { startCapture("handling"); }
  if (command == '3') { startCapture("shake"); }
  if (command == '4') { startCapture("prolonged"); }
  if (command == '5') { startCapture("double"); }
  serviceCapture(millis());
#endif
  if (command == '?') {
    Serial.printf("Color=%06lX position=%u letter=%c state=%u imu=%s age=%lu acc=%.3f,%.3f,%.3f\n",
            static_cast<unsigned long>(identity().color),
            unsigned(identity().digit), identity().letter ? identity().letter : '-', unsigned(game.state()),
            imuReady ? "OK" : "ERROR", static_cast<unsigned long>(millis() - lastSampleMs),
            latestAcceleration.x, latestAcceleration.y, latestAcceleration.z);
#if QUEST_ENABLE_BLE_TEST
    Serial.printf("BLE test radio=%s dropped=%lu\n", radio::ready() ? "OK" : "ERROR",
                  static_cast<unsigned long>(radio::dropped()));
#else
    Serial.printf("Quest h=%s session=%s state=%u radio=%s link=%s\n", production::hardware(),
                  production::session().sessionId(), unsigned(production::session().state()),
                  production::ready() ? "OK" : "ERROR", production::session().linkLost(millis()) ? "LOST" : "OK");
#endif
    Serial.printf("Mode %s bulb on=%u brightness=%u source=%u color=%06lX kelvin=%u scene=%u (%s)\n",
            paired ? "ampoule" : "jeu", unsigned(bulb.on()), unsigned(bulb.brightness()),
            unsigned(bulb.source()), static_cast<unsigned long>(bulb.color()), unsigned(bulb.kelvin()),
            unsigned(bulb.scene()), quest::sceneName(bulb.scene()));
    Serial.printf("Rotation %u deg (fixe %u, auto %s)\n", unsigned(displayTurns()) * 90,
            unsigned(config::RotationTurns) * 90, config::AutoOrient ? "oui" : "non");
  }
  delay(1);
}