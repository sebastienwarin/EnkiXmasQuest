#include "Control.h"

namespace quest {
namespace {
uint32_t read32(const uint8_t *bytes) {
    return uint32_t(bytes[0]) | (uint32_t(bytes[1]) << 8) |
           (uint32_t(bytes[2]) << 16) | (uint32_t(bytes[3]) << 24);
}

void write32(uint8_t *bytes, uint32_t value) {
    for (unsigned index = 0; index < 4; ++index) {
        bytes[index] = static_cast<uint8_t>(value >> (8 * index));
    }
}

uint32_t scaleColor(uint32_t color, unsigned brightness) {
    return (((((color >> 16) & 255) * brightness) / 255) << 16) |
           (((((color >> 8) & 255) * brightness) / 255) << 8) |
           (((color & 255) * brightness) / 255);
}

uint32_t wheel(unsigned phase) {
    phase %= 768;
    const unsigned section = phase / 256;
    const unsigned offset = phase % 256;
    if (section == 0) { return ((255 - offset) << 16) | (offset << 8); }
    if (section == 1) { return ((255 - offset) << 8) | offset; }
    return (offset << 16) | (255 - offset);
}

bool validValue(Command command, uint32_t value) {
    switch (command) {
    case Command::Pair:
    case Command::Power: return value <= 1;
    case Command::Brightness: return value <= 100;
    case Command::White: return value >= MinKelvin && value <= MaxKelvin;
    case Command::Scene: return value >= 1 && value <= SceneCount;
    default: return value <= 0xFFFFFF;
    }
}
}

bool decodeOrder(const uint8_t *bytes, size_t length, Order &order) {
    if (!bytes || length != PacketSize || bytes[0] != 'E' || bytes[1] != 'Q' ||
        bytes[2] != ProtocolVersion || bytes[3] >= uint8_t(Command::Count) ||
        bytes[17] != 0 || bytes[18] != 0 || bytes[19] != 0) {
        return false;
    }
    Order decoded;
    decoded.command = static_cast<Command>(bytes[3]);
    decoded.session = read32(bytes + 4);
    decoded.sequence = read32(bytes + 8);
    decoded.durationMs = uint16_t(bytes[12]) | (uint16_t(bytes[13]) << 8);
    decoded.value = (uint32_t(bytes[14]) << 16) | (uint32_t(bytes[15]) << 8) | bytes[16];
    if (decoded.session == 0 || decoded.sequence == 0 || decoded.durationMs > 60000 ||
        !validValue(decoded.command, decoded.value)) {
        return false;
    }
    order = decoded;
    return true;
}

void encodeOrder(const Order &order, uint8_t *bytes) {
    for (size_t index = 0; index < PacketSize; ++index) { bytes[index] = 0; }
    bytes[0] = 'E';
    bytes[1] = 'Q';
    bytes[2] = ProtocolVersion;
    bytes[3] = uint8_t(order.command);
    write32(bytes + 4, order.session);
    write32(bytes + 8, order.sequence);
    bytes[12] = order.durationMs & 255;
    bytes[13] = order.durationMs >> 8;
    bytes[14] = order.value >> 16;
    bytes[15] = order.value >> 8;
    bytes[16] = order.value;
}

void renderCelebration(uint32_t color, uint32_t elapsedMs, Frame &frame) {
    for (unsigned index = 0; index < 64; ++index) {
        const int doubledX = int(index % 8) * 2 - 7;
        const int doubledY = int(index / 8) * 2 - 7;
        const unsigned radiusSquared = doubledX * doubledX + doubledY * doubledY;
        const unsigned ring = (elapsedMs / 100) % 8;
        frame.pixels[index] = radiusSquared / 8 == ring ? color : 0;
    }
}

bool Controller::accept(const Order &order, uint32_t nowMs) {
    if (uint8_t(order.command) >= uint8_t(Command::Count) || order.session == 0 ||
        order.sequence == 0 || order.durationMs > 60000 || !validValue(order.command, order.value)) {
        return false;
    }
    bool knownSession = false;
    for (size_t index = 0; index < seenCount_; ++index) {
        if (seen_[index].session == order.session) {
            if (order.sequence <= seen_[index].sequence) { return false; }
            seen_[index].sequence = order.sequence;
            knownSession = true;
            break;
        }
    }
    if (!knownSession) {
        seen_[nextSeen_] = {order.session, order.sequence};
        nextSeen_ = (nextSeen_ + 1) % 32;
        if (seenCount_ < 32) { ++seenCount_; }
    }
    order_ = order;
    startedMs_ = nowMs;
    return true;
}

bool Controller::active(uint32_t nowMs) const {
    return order_.command >= Command::Blackout && order_.command <= Command::Celebrate &&
           (order_.durationMs == 0 || nowMs - startedMs_ < order_.durationMs);
}

void Controller::render(uint32_t nowMs, Frame &frame) const {
    frame = Frame{};
    if (!active(nowMs) || order_.command == Command::Blackout) { return; }
    const uint32_t elapsedMs = nowMs - startedMs_;
    if (order_.command == Command::Celebrate) {
        renderCelebration(order_.value, elapsedMs, frame);
        return;
    }
    for (unsigned index = 0; index < 64; ++index) {
        uint32_t color = order_.value;
        if (order_.command == Command::Pulse) {
            const unsigned phase = (elapsedMs % 1600) * 510 / 1600;
            const unsigned level = phase < 255 ? phase : 510 - phase;
            color = scaleColor(color, 12 + level * 243 / 255);
        } else if (order_.command == Command::Rainbow) {
            color = wheel(elapsedMs / 4 + (index % 8) * 48 + (index / 8) * 24);
        }
        frame.pixels[index] = color;
    }
}

}