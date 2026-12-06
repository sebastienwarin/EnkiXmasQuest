#pragma once

#include "Gateway.h"
#include <string.h>

namespace gateway {
// The adapter serializes push/pop/snapshot with the same short critical section.
class OrderedRx {
public:
    struct Packet {
        uint8_t source[6] = {};
        char bytes[RadioLimit + 1] = {};
        size_t length = 0;
        uint32_t rank = 0, ms = 0;
        bool gap = false, invalid = false;
    };
    void observeTime(uint32_t ms) {
        if (seenTime_ && ms < lastTime_) fault_ = true;
        lastTime_ = ms; seenTime_ = true;
    }
    bool push(const uint8_t source[6], const char *bytes, size_t length, uint32_t ms) {
        if (!source || !bytes || !length || length > RadioLimit) { ++critical_; return false; }
        char text[RadioLimit + 1];
        memcpy(text, bytes, length); text[length] = 0;
        const bool shake = strstr(text, "\"t\":\"SHAKE\"") != nullptr &&
            (strstr(text, "\"v\":2,") != nullptr || strstr(text, "\"v\":2}") != nullptr);
        const bool telemetry = !shake && strstr(text, "\"t\":\"PRESENCE\"") != nullptr;
        observeTime(ms);
        if (shake && high_ == UINT32_MAX) { fault_ = true; ++critical_; return false; }
        const uint32_t rank = shake ? ++high_ : 0;
        // While a gap is pending every packet is refused so ranks stay strictly ordered.
        if (count_ == OrderedSize || gapFirst_ || (telemetry && count_ >= TelemetryLimit)) {
            if (rank) {
                if (!gapFirst_) { gapFirst_ = rank; }
                gapLast_ = rank;
                ++lost_;
            } else if (telemetry) { ++telemetry_; }
            else { ++critical_; }
            return false;
        }
        Packet &packet = packets_[(head_ + count_++) % OrderedSize];
        if (count_ > peak_) { peak_ = count_; }
        memcpy(packet.source, source, 6);
        memcpy(packet.bytes, bytes, length); packet.bytes[length] = 0;
        packet.length = length; packet.ms = ms; packet.rank = rank;
        packet.gap = shake && fault_; packet.invalid = packet.gap;
        return true;
    }
    bool pop(Packet &packet) {
        if (count_) {
            packet = packets_[head_]; head_ = (head_ + 1) % OrderedSize; --count_;
            return true;
        }
        if (!gapFirst_) { return false; }
        packet = Packet(); packet.gap = true; packet.rank = gapFirst_++;
        if (packet.rank == gapLast_) { gapFirst_ = gapLast_ = 0; }
        return true;
    }
    uint32_t high() const { return high_; }
    // Ranked SHAKE losses, reported later as RX_GAP markers.
    uint32_t lost() const { return lost_; }
    // Unranked non-telemetry losses (ACKs, HELLO...): race losses, never silent.
    uint32_t critical() const { return critical_; }
    uint32_t telemetry() const { return telemetry_; }
    uint32_t peak() const { return peak_; }
    size_t count() const { return count_; }
    bool fault() const { return fault_; }
private:
    Packet packets_[OrderedSize];
    size_t head_ = 0, count_ = 0;
    uint32_t high_ = 0, lost_ = 0, gapFirst_ = 0, gapLast_ = 0;
    uint32_t critical_ = 0, telemetry_ = 0, peak_ = 0;
    bool fault_ = false;
    bool seenTime_ = false;
    uint32_t lastTime_ = 0;
};
}
