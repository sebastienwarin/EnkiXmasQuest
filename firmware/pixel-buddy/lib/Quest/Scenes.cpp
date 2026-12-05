#include "Bulb.h"

#include <math.h>
#include "Light.h"

// Each scene is a pure function of (x, y, seconds); web/scenes.js mirrors it for the preview.
namespace quest {
namespace {
constexpr float Tau = 6.2831853f;
constexpr float WakeUpSeconds = 30.0f;
constexpr float BedtimeSeconds = 30.0f;

const char *const Names[SceneCount] = {
    "Wake up", "Bedtime", "Candlelight", "White spectrum", "Hot white",
    "Cold white", "Fireplace", "Ocean", "Glamour", "Forest",
    "Aurora", "Party", "Desert", "Club", "Christmas"
};

float wave(float cycles) { return 0.5f + 0.5f * sinf(Tau * cycles); }

uint32_t wakeUp(int, int y, float t) {
    const float progress = fminf(t / WakeUpSeconds, 1.0f);
    const float level = fmaxf(0.03f, clamp01(progress * 1.3f - (7 - y) * 0.04f));
    return dim(kelvinToRgb(uint16_t(2000 + 4000 * progress)), level);
}

uint32_t bedtime(int, int y, float t) {
    const float progress = fminf(t / BedtimeSeconds, 1.0f);
    const float level = clamp01((1.0f - progress) * 1.3f - (7 - y) * 0.04f);
    return dim(kelvinToRgb(uint16_t(3000 - 1100 * progress)), level);
}

uint32_t candlelight(int x, int y, float t) {
    const float flicker = 0.6f + 0.4f * noise(1, t * 8.0f);
    const int tip = noise(2, t * 2.5f) < 0.5f ? 3 : 4;
    if (x == 3 || x == 4) {
        if (y >= 4) { return dim(0xFFE2B8, 0.28f + 0.08f * flicker); }
        if (y == 3) { return dim(0xFF6A00, flicker); }
        if (y == 2) { return dim(0xFFA020, flicker * 0.9f); }
        if (y == 1 && x == tip) { return dim(0xFFD060, flicker * 0.8f); }
        if (y == 0 && x == tip && noise(3, t * 5.0f) > 0.55f) { return dim(0xFFE6A0, flicker * 0.5f); }
    }
    if ((x == 2 || x == 5) && (y == 2 || y == 3)) { return dim(0xFF5000, 0.18f * flicker); }
    return 0;
}

uint32_t whiteSpectrum(int x, int y, float t) {
    return kelvinToRgb(uint16_t(2200 + 4300 * wave(t / 12.0f + x / 16.0f + y / 32.0f)));
}

uint32_t hotWhite(int x, int y, float t) {
    const float level = 0.8f + 0.2f * noise(100 + y * 8 + x, t * 0.6f);
    return dim(kelvinToRgb(uint16_t(1900 + 2100 * wave(t / 10.0f + (x + y) / 28.0f))), level);
}

uint32_t coldWhite(int x, int y, float t) {
    const uint32_t slot = uint32_t(t * 4.0f);
    if (random01(uint32_t(y * 8 + x) * 977u + slot * 7919u) > 0.975f) { return 0xE6F6FF; }
    return dim(kelvinToRgb(uint16_t(4500 + 4500 * wave(t / 8.0f + (x - y) / 20.0f))), 0.85f);
}

uint32_t heatColor(float heat) {
    if (heat < 0.33f) { return mix(0x000000, 0xB01000, heat / 0.33f); }
    if (heat < 0.66f) { return mix(0xB01000, 0xFF6000, (heat - 0.33f) / 0.33f); }
    return mix(0xFF6000, 0xFFD040, (heat - 0.66f) / 0.34f);
}

uint32_t fireplace(int x, int y, float t) {
    const float base = 0.25f + 0.85f * y / 7.0f;
    const float heat = clamp01(base - 0.55f * noise(20 + x, y * 0.7f + t * 3.0f) +
                               0.15f * noise(40 + x, t * 6.0f));
    return dim(heatColor(heat), 0.85f + 0.15f * noise(5, t * 7.0f));
}

uint32_t ocean(int x, int y, float t) {
    const float swell = 0.5f + 0.5f * sinf(x * 0.7f + t * 1.3f + sinf(y * 0.6f + t * 0.7f) * 1.5f);
    const uint32_t water = mix(0x00B4FF, 0x00125A, clamp01(y / 14.0f + (1.0f - swell) * 0.5f));
    return swell > 0.93f && y < 5 ? mix(water, 0xC8F2FF, 0.55f) : water;
}

const uint8_t Heart[8] = {0x66, 0xFF, 0xFF, 0xFF, 0x7E, 0x3C, 0x18, 0x00};

uint32_t glamour(int x, int y, float t) {
    const uint32_t tone = mix(0xFF0018, 0xFF3C8C, wave(t / 9.0f));
    if (Heart[y] & (0x80 >> x)) { return dim(tone, 0.55f + 0.45f * wave(t / 4.0f)); }
    return dim(tone, 0.1f);
}

uint32_t forest(int x, int y, float t) {
    const float leaves = noise(60 + x, y * 0.5f + t * 0.4f) * 0.6f + noise(80 + y, x * 0.5f - t * 0.3f) * 0.4f;
    const uint32_t green = mix(0x7CD83A, 0x0B4012, clamp01(y * 0.08f + (1.0f - leaves) * 0.6f));
    const uint32_t slot = uint32_t(t * 3.0f);
    const bool sunFleck = y < 4 && random01(uint32_t(y * 8 + x) * 4513u + slot * 104729u) > 0.985f;
    return sunFleck ? mix(green, 0xE8FF80, 0.7f) : green;
}

uint32_t aurora(int x, int y, float t) {
    const float center = 3.0f + 2.2f * sinf(t * 0.25f + x * 0.55f) + 0.8f * sinf(t * 0.13f + x * 1.1f);
    const float band = clamp01(1.0f - fabsf(y - center) / 2.2f);
    const uint32_t tone = mix(0x00FFB0, 0x7040FF, wave(t / 50.0f + x / 22.0f));
    return mix(0x000818, tone, band * band * (0.6f + 0.4f * noise(90 + x, t * 0.6f)));
}

uint32_t party(int x, int y, float t) {
    const uint32_t slot = uint32_t(t * 4.0f);
    unsigned region;
    switch (slot % 3) {
    case 0: region = x / 4 + (y / 4) * 2; break;
    case 1: region = x / 2; break;
    default: region = unsigned(fmaxf(fabsf(x - 3.5f), fabsf(y - 3.5f))); break;
    }
    return hsv(random01(slot * 16u + region), 1.0f, 1.0f);
}

uint32_t desert(int x, int y, float t) {
    const float dune = 4.6f + 0.9f * sinf(x * 0.8f + t * 0.35f) + 0.4f * sinf(x * 1.7f - t * 0.2f);
    if (y >= dune) { return mix(0xD9822B, 0x9A4A12, clamp01((y - dune) / 3.0f)); }
    const float sunX = 1.0f + 5.0f * wave(t / 40.0f);
    const float distance = sqrtf((x - sunX) * (x - sunX) + (y - 1.2f) * (y - 1.2f));
    const uint32_t sky = mix(0xFF8A1E, 0xFFD27A, y / 4.0f);
    return distance < 1.1f ? 0xFFF0B0 : mix(0xFFE8A0, sky, clamp01((distance - 1.1f) / 1.2f));
}

const uint32_t ClubPalette[3] = {0x2040FF, 0x8A00FF, 0xFF00C8};
constexpr float ClubBeatSeconds = 0.9f;
constexpr float ClubTwinkleSeconds = 1.2f;

uint32_t club(int x, int y, float t) {
    const float beats = t / ClubBeatSeconds;
    const uint32_t beat = uint32_t(beats);
    const float pulse = 1.0f - (beats - beat);
    const uint32_t base = dim(ClubPalette[beat % 3], 0.04f + 0.14f * pulse * pulse);
    const uint32_t index = uint32_t(y * 8 + x);
    // Per-pixel phase offset so twinkles fade in and out independently.
    const float local = t / ClubTwinkleSeconds + random01(index * 7919u + 13u);
    const uint32_t slot = uint32_t(local);
    if (random01(index * 2654435761u + slot * 40503u) > 0.6f) {
        const float envelope = 1.0f - fabsf((local - slot) * 2.0f - 1.0f);
        return mix(base, hsv(random01(index + slot * 64u + 7u), 1.0f, 1.0f), envelope);
    }
    return base;
}

const char *const Tree[8] = {
    "...SS...", "...GG...", "..GGGG..", "..GGGG..", ".GGGGGG.", "GGGGGGGG", "...TT...", "...TT..."
};
const uint8_t Baubles[][2] = {{2, 2}, {5, 3}, {3, 3}, {1, 4}, {4, 4}, {2, 5}, {6, 5}};

uint32_t christmas(int x, int y, float t) {
    const bool swap = uint32_t(t / 0.6f) % 2 == 1;
    for (unsigned index = 0; index < sizeof(Baubles) / sizeof(Baubles[0]); ++index) {
        if (Baubles[index][0] == x && Baubles[index][1] == y) {
            return (index % 2 == 0) != swap ? 0xFF1010 : 0xFFC020;
        }
    }
    const char cell = Tree[y][x];
    if (cell == 'S') { return dim(0xFFD000, 0.6f + 0.4f * wave(t / 1.2f)); }
    if (cell == 'G') { return dim(0x0B8A2A, 0.75f + 0.25f * noise(200 + y * 8 + x, t * 1.5f)); }
    if (cell == 'T') { return 0x5A2C0A; }
    if (y == 7) { return dim(0xFFFFFF, 0.35f); }
    const float flake = t / 3.0f + random01(500u + x);
    const float fall = (flake - floorf(flake)) * 10.0f - 1.0f;
    return int(floorf(fall)) == y ? dim(0xFFFFFF, 0.7f) : 0;
}

using ScenePixel = uint32_t (*)(int, int, float);
const ScenePixel Scenes[SceneCount] = {
    wakeUp, bedtime, candlelight, whiteSpectrum, hotWhite, coldWhite, fireplace, ocean,
    glamour, forest, aurora, party, desert, club, christmas
};
}

const char *sceneName(uint8_t scene) {
    return scene >= 1 && scene <= SceneCount ? Names[scene - 1] : "";
}

void renderScene(uint8_t scene, uint32_t elapsedMs, Frame &frame) {
    frame = Frame{};
    if (scene < 1 || scene > SceneCount) { return; }
    // Wake up / Bedtime hold their final frame; loops wrap hourly to keep float precision.
    const uint32_t wrapped = scene <= 2 ? (elapsedMs < 3599999u ? elapsedMs : 3599999u) : elapsedMs % 3600000u;
    const float t = wrapped / 1000.0f;
    for (int y = 0; y < 8; ++y) {
        for (int x = 0; x < 8; ++x) {
            frame.pixels[y * 8 + x] = Scenes[scene - 1](x, y, t);
        }
    }
}

}
