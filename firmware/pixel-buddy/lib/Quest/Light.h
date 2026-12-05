#pragma once

#include <stdint.h>

namespace quest {

float clamp01(float value);
uint32_t rgb(float red, float green, float blue);
uint32_t kelvinToRgb(uint16_t kelvin);
uint32_t mix(uint32_t from, uint32_t to, float amount);
uint32_t dim(uint32_t color, float level);
uint32_t hsv(float hue, float saturation, float value);
uint32_t hash32(uint32_t value);
float random01(uint32_t value);
// Smooth 1D value noise in 0..1; identical algorithm in web/scenes.js.
float noise(uint32_t seed, float position);

}
