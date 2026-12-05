#include "Light.h"

#include <math.h>

namespace quest {
namespace {
uint32_t channel(float value) {
    return value <= 0.0f ? 0 : value >= 255.0f ? 255 : uint32_t(value + 0.5f);
}
}

float clamp01(float value) {
    return value < 0.0f ? 0.0f : value > 1.0f ? 1.0f : value;
}

uint32_t rgb(float red, float green, float blue) {
    return (channel(red) << 16) | (channel(green) << 8) | channel(blue);
}

// Tanner Helland's black-body approximation.
uint32_t kelvinToRgb(uint16_t kelvin) {
    const float t = kelvin / 100.0f;
    float red, green, blue;
    if (t <= 66.0f) {
        red = 255.0f;
        green = 99.4708025861f * logf(t) - 161.1195681661f;
        blue = t <= 19.0f ? 0.0f : 138.5177312231f * logf(t - 10.0f) - 305.0447927307f;
    } else {
        red = 329.698727446f * powf(t - 60.0f, -0.1332047592f);
        green = 288.1221695283f * powf(t - 60.0f, -0.0755148492f);
        blue = 255.0f;
    }
    return rgb(red, green, blue);
}

uint32_t mix(uint32_t from, uint32_t to, float amount) {
    const float a = clamp01(amount);
    auto lerp = [a](uint32_t x, uint32_t y) { return float(x) + (float(y) - float(x)) * a; };
    return rgb(lerp((from >> 16) & 255, (to >> 16) & 255),
               lerp((from >> 8) & 255, (to >> 8) & 255),
               lerp(from & 255, to & 255));
}

uint32_t dim(uint32_t color, float level) {
    const float l = clamp01(level);
    return rgb(((color >> 16) & 255) * l, ((color >> 8) & 255) * l, (color & 255) * l);
}

uint32_t hsv(float hue, float saturation, float value) {
    const float h = (hue - floorf(hue)) * 6.0f;
    const int sector = int(h) % 6;
    const float f = h - floorf(h);
    const float v = clamp01(value) * 255.0f;
    const float s = clamp01(saturation);
    const float p = v * (1.0f - s);
    const float q = v * (1.0f - s * f);
    const float t = v * (1.0f - s * (1.0f - f));
    switch (sector) {
    case 0: return rgb(v, t, p);
    case 1: return rgb(q, v, p);
    case 2: return rgb(p, v, t);
    case 3: return rgb(p, q, v);
    case 4: return rgb(t, p, v);
    default: return rgb(v, p, q);
    }
}

uint32_t hash32(uint32_t value) {
    value ^= value >> 16;
    value *= 0x7FEB352Du;
    value ^= value >> 15;
    value *= 0x846CA68Bu;
    value ^= value >> 16;
    return value;
}

float random01(uint32_t value) {
    return hash32(value) / 4294967295.0f;
}

float noise(uint32_t seed, float position) {
    const float cell = floorf(position);
    const float f = position - cell;
    const uint32_t base = seed * 0x9E3779B9u + uint32_t(int32_t(cell));
    const float a = random01(base);
    const float b = random01(base + 1);
    return a + (b - a) * (f * f * (3.0f - 2.0f * f));
}

}
