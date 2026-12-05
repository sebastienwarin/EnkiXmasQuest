#pragma once

#include <stddef.h>
#include "Display.h"

namespace quest {

enum class Command : uint8_t {
    Game = 0,
    Blackout = 1,
    Solid = 2,
    Pulse = 3,
    Rainbow = 4,
    Celebrate = 5,
    ResetGame = 6,
    Pair = 7,
    Power = 8,
    Brightness = 9,
    Color = 10,
    White = 11,
    Scene = 12,
    Count
};

constexpr size_t PacketSize = 20;
constexpr uint8_t ProtocolVersion = 1;
constexpr uint8_t SceneCount = 15;
constexpr uint16_t MinKelvin = 2200;
constexpr uint16_t MaxKelvin = 6500;

struct Order {
    Command command = Command::Game;
    uint32_t session = 0;
    uint32_t sequence = 0;
    uint16_t durationMs = 0;
    // RGB color, or the argument of Pair/Power/Brightness/White/Scene.
    uint32_t value = 0;
};

bool decodeOrder(const uint8_t *bytes, size_t length, Order &order);
void encodeOrder(const Order &order, uint8_t *bytes);
void renderCelebration(uint32_t color, uint32_t elapsedMs, Frame &frame);

class Controller {
public:
    bool accept(const Order &order, uint32_t nowMs);
    bool active(uint32_t nowMs) const;
    void render(uint32_t nowMs, Frame &frame) const;
    Command command() const { return order_.command; }

private:
    struct Seen { uint32_t session; uint32_t sequence; };
    Seen seen_[32] = {};
    size_t seenCount_ = 0;
    size_t nextSeen_ = 0;
    Order order_;
    uint32_t startedMs_ = 0;
};

}