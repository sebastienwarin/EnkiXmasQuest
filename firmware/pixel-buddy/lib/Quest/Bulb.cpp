#include "Bulb.h"

#include <math.h>
#include "Light.h"

namespace quest {
namespace {
constexpr uint8_t SettingsVersion = 1;
constexpr float FadeMs = 400.0f;
}

bool Bulb::setBrightness(uint8_t percent) {
    if (percent > 100) { return false; }
    brightness_ = percent;
    return true;
}

bool Bulb::setColor(uint32_t color) {
    if (color > 0xFFFFFF) { return false; }
    color_ = color;
    source_ = LightSource::Color;
    on_ = true;
    return true;
}

bool Bulb::setWhite(uint16_t kelvin) {
    if (kelvin < MinKelvin || kelvin > MaxKelvin) { return false; }
    kelvin_ = kelvin;
    source_ = LightSource::White;
    on_ = true;
    return true;
}

bool Bulb::setScene(uint8_t scene, uint32_t nowMs) {
    if (scene < 1 || scene > SceneCount) { return false; }
    scene_ = scene;
    sceneStartMs_ = nowMs;
    source_ = LightSource::Scene;
    on_ = true;
    return true;
}

BulbSettings Bulb::settings() const {
    return {SettingsVersion, uint8_t(on_ ? 1 : 0), brightness_, source_, color_, kelvin_, scene_};
}

bool Bulb::restore(const BulbSettings &settings, uint32_t nowMs) {
    if (settings.version != SettingsVersion || settings.on > 1 || settings.brightness > 100 ||
        uint8_t(settings.source) > uint8_t(LightSource::Scene) || settings.color > 0xFFFFFF ||
        settings.kelvin < MinKelvin || settings.kelvin > MaxKelvin ||
        settings.scene < 1 || settings.scene > SceneCount) {
        return false;
    }
    on_ = settings.on == 1;
    brightness_ = settings.brightness;
    source_ = settings.source;
    color_ = settings.color;
    kelvin_ = settings.kelvin;
    scene_ = settings.scene;
    sceneStartMs_ = nowMs;
    return true;
}

void Bulb::update(uint32_t nowMs) {
    if (!started_) {
        started_ = true;
        previousMs_ = nowMs;
        return;
    }
    const float step = (nowMs - previousMs_) / FadeMs;
    previousMs_ = nowMs;
    const float target = on_ ? brightness_ / 100.0f : 0.0f;
    level_ = level_ < target ? fminf(target, level_ + step) : fmaxf(target, level_ - step);
}

void Bulb::render(uint32_t nowMs, Frame &frame) const {
    frame = Frame{};
    if (level_ <= 0.0f) { return; }
    if (source_ == LightSource::Scene) {
        renderScene(scene_, nowMs - sceneStartMs_, frame);
    } else {
        const uint32_t color = source_ == LightSource::Color ? color_ : kelvinToRgb(kelvin_);
        for (uint32_t &pixel : frame.pixels) { pixel = color; }
    }
    for (uint32_t &pixel : frame.pixels) { pixel = dim(pixel, level_); }
}

bool isBulbCommand(Command command) {
    return command >= Command::Power && command <= Command::Scene;
}

bool applyToBulb(Bulb &bulb, const Order &order, uint32_t nowMs) {
    switch (order.command) {
    case Command::Power:
        if (order.value > 1) { return false; }
        bulb.setPower(order.value == 1);
        return true;
    case Command::Brightness: return order.value <= 100 && bulb.setBrightness(uint8_t(order.value));
    case Command::Color: return bulb.setColor(order.value);
    case Command::White: return order.value <= 0xFFFF && bulb.setWhite(uint16_t(order.value));
    case Command::Scene: return order.value <= 0xFF && bulb.setScene(uint8_t(order.value), nowMs);
    default: return false;
    }
}

void encodeBulbState(const BulbSettings &settings, bool paired, uint8_t *bytes) {
    for (size_t index = 0; index < PacketSize; ++index) { bytes[index] = 0; }
    bytes[0] = 'E';
    bytes[1] = 'B';
    bytes[2] = ProtocolVersion;
    bytes[3] = settings.on;
    bytes[4] = settings.brightness;
    bytes[5] = uint8_t(settings.source);
    bytes[6] = settings.color >> 16;
    bytes[7] = settings.color >> 8;
    bytes[8] = settings.color;
    bytes[9] = settings.kelvin & 255;
    bytes[10] = settings.kelvin >> 8;
    bytes[11] = settings.scene;
    bytes[12] = paired ? 1 : 0;
}

}
