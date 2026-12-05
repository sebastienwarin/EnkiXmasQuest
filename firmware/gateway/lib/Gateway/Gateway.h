#pragma once

#include <stddef.h>
#include <stdint.h>

namespace gateway {

constexpr size_t RadioLimit = 250;
constexpr size_t LineLimit = 1024;
constexpr size_t QueueSize = 8;
constexpr size_t OutputSize = 16;
constexpr size_t HistorySize = 32;
constexpr size_t DeviceLimit = 70;

using RadioSend = bool (*)(const char *, size_t);
struct ActivationQuota {
    char hardware[17] = {};
    char session[37] = {};
    char operation[37] = {};
    uint32_t revision = 0;
    uint64_t fingerprint = 0;
    uint8_t attempts = 0;
    bool accepted = false;
};
using SaveActivationQuota = bool (*)(size_t, const ActivationQuota &);

class Gateway {
public:
    Gateway(uint8_t channel, const char *boot, RadioSend send, SaveActivationQuota saveQuota = nullptr);
    bool restoreActivationQuota(size_t index, const ActivationQuota &quota);
    void begin(bool radioReady, const char *boot = nullptr);
    void serialByte(char byte, uint32_t now);
    void receive(const uint8_t source[6], const char *bytes, size_t length, uint32_t now, uint32_t rank = 0);
    void receiveGap(uint32_t rank, const char *reason);
    void receiveHighWater(uint32_t rank) { raceHigh_ = rank; }
    void tick(uint32_t now, uint32_t random);
    bool output(char bytes[LineLimit + 2], size_t &length);
    bool canReceive() const { return outputCount_ + 4 <= OutputSize; }
    void dropped(uint32_t count, const char *code = "RX_QUEUE_FULL", bool raceLoss = true);
    const char *session() const { return session_; }

private:
    struct Job {
        bool used = false;
        char host[37] = {};
        char operation[37] = {};
        char bytes[RadioLimit + 1] = {};
        uint16_t length = 0;
        uint8_t attempts = 0;
        uint8_t maxAttempts = 1;
        uint32_t due = 0;
    };
    struct Command {
        bool used = false;
        char id[37] = {};
        char bytes[RadioLimit + 1] = {};
    };
    struct Event {
        bool used = false;
        char hardware[17] = {};
        char boot[17] = {};
        uint32_t sequence = 0;
        char bytes[RadioLimit + 1] = {};
    };
    struct Device {
        bool used = false;
        char hardware[17] = {};
        char boot[17] = {};
        uint32_t received = 0;
        uint32_t duplicates = 0;
        uint32_t seen = 0;
    };
    struct Activation {
        bool used = false;
        char hardware[17] = {};
        char bytes[RadioLimit + 1] = {};
        uint32_t revision = 0;
        uint8_t attempts = 0;
        bool accepted = false;
        ActivationQuota quota;
    };
    void line(uint32_t now);
    void error(const char *code, const char *id = nullptr);
    void ready();
    void heartbeat(uint32_t now);
    void emit(const char *bytes, size_t length);
    void result(const char *id, const char *value);
    void remember(const char *id, const char *bytes);
    uint8_t channel_;
    char boot_[17] = {};
    char session_[37] = {};
    RadioSend send_;
    SaveActivationQuota saveQuota_;
    bool radioReady_ = false;
    bool closing_ = false;
    char input_[LineLimit + 1] = {};
    size_t inputLength_ = 0;
    bool discarding_ = false;
    Job jobs_[QueueSize];
    Command commands_[HistorySize];
    size_t nextCommand_ = 0;
    Event events_[HistorySize];
    size_t nextEvent_ = 0;
    Device devices_[DeviceLimit];
    Activation activations_[DeviceLimit];
    char outputs_[OutputSize][LineLimit + 2] = {};
    uint16_t lengths_[OutputSize] = {};
    size_t outputHead_ = 0;
    size_t outputCount_ = 0;
    uint32_t beaconDue_ = 0;
    uint32_t heartbeatDue_ = 0;
    uint32_t raceStatusDue_ = 0;
    bool raceHost_ = false;
    uint32_t raceLost_ = 0;
    uint32_t raceHigh_ = 0;
    uint32_t rx_ = 0;
    uint32_t tx_ = 0;
    uint32_t duplicates_ = 0;
    uint32_t errors_ = 0;
    uint32_t rxDropped_ = 0;
    uint32_t txDropped_ = 0;
    uint32_t outputDropped_ = 0;
};
}
