#pragma once

#include "Control.h"

namespace quest {

constexpr uint8_t ChristmasScene = 15;

enum class LightSource : uint8_t { Color, White, Scene };

struct BulbSettings {
    uint8_t version;
    uint8_t on;
    uint8_t brightness;
    LightSource source;
    uint32_t color;
    uint16_t kelvin;
    uint8_t scene;
};

const char *sceneName(uint8_t scene);
void renderScene(uint8_t scene, uint32_t elapsedMs, Frame &frame);

class Bulb {
public:
    void setPower(bool on) { on_ = on; }
    bool setBrightness(uint8_t percent);
    bool setColor(uint32_t color);
    bool setWhite(uint16_t kelvin);
    bool setScene(uint8_t scene, uint32_t nowMs);
    bool on() const { return on_; }
    uint8_t brightness() const { return brightness_; }
    LightSource source() const { return source_; }
    uint32_t color() const { return color_; }
    uint16_t kelvin() const { return kelvin_; }
    uint8_t scene() const { return scene_; }
    BulbSettings settings() const;
    bool restore(const BulbSettings &settings, uint32_t nowMs);
    void update(uint32_t nowMs);
    void render(uint32_t nowMs, Frame &frame) const;

private:
    bool on_ = true;
    uint8_t brightness_ = 80;
    LightSource source_ = LightSource::White;
    uint32_t color_ = 0xFFFFFF;
    uint16_t kelvin_ = 2700;
    uint8_t scene_ = 1;
    uint32_t sceneStartMs_ = 0;
    uint32_t previousMs_ = 0;
    float level_ = 0.0f;
    bool started_ = false;
};

bool isBulbCommand(Command command);
bool applyToBulb(Bulb &bulb, const Order &order, uint32_t nowMs);
void encodeBulbState(const BulbSettings &settings, bool paired, uint8_t *bytes);

}
