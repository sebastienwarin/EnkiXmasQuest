#pragma once

#include "Session.h"
#include <memory>

namespace virtualhub {

constexpr size_t PrototypeLimit = 65;
constexpr size_t FutureLimit = 65;
constexpr size_t RxCapacity = 8;
constexpr size_t TxCapacity = 10;
constexpr size_t ShakeCapacity = 10;
constexpr size_t ShakeFrameCapacity = 160;
constexpr uint32_t NormalMaxWaitMs = 500;
constexpr uint32_t ShakeCooldownMs = 450;
constexpr uint32_t ShakeMaxWaitMs = 1000;
constexpr size_t NvsEntriesPerIdentity = 25;
constexpr size_t NvsReserveEntries = 126 + NvsEntriesPerIdentity + 64;
constexpr size_t HeapReserveBytes = 48 * 1024;
inline bool supportedCount(size_t count) {
    return count == 1 || count == 4 || count == 10 || count == 20 ||
        count == 35 || count == 50 || count == 65;
}
inline bool sufficientHeap(size_t free, size_t largest, size_t instances, size_t slotBytes) {
    return free >= HeapReserveBytes + (instances + 1) * (slotBytes + 16) &&
        largest >= slotBytes + 16;
}

struct Datagram {
    uint8_t source[6] = {};
    uint16_t length = 0;
    char bytes[quest::RadioLimit] = {};
    uint32_t receivedAtMs = 0;
};

// The radio adapter serializes access to this FIFO with its short critical section.
template <typename T, size_t Capacity> class BoundedQueue {
public:
    bool push(const T &value) {
        if (size_ == Capacity) { ++dropped_; return false; }
        entries_[(head_ + size_) % Capacity] = value;
        if (++size_ > peak_) { peak_ = size_; }
        return true;
    }
    bool pop(T &value) {
        if (!size_) { return false; }
        value = entries_[head_];
        head_ = (head_ + 1) % Capacity;
        --size_;
        return true;
    }
    size_t size() const { return size_; }
    size_t peak() const { return peak_; }
    uint32_t dropped() const { return dropped_; }
private:
    T entries_[Capacity] = {};
    size_t head_ = 0, size_ = 0, peak_ = 0;
    uint32_t dropped_ = 0;
};

struct Durable {
    quest::Assignment assignment;
    quest::RebootOperation reboot;
    quest::SessionEnd ended;
    quest::Celebration celebration;
    quest::RaceContext race;
};
struct Stored {
    uint32_t schema = 1;
    char hardware[17] = {};
    Durable value;
};
static_assert(sizeof(Durable) == 624 && sizeof(Stored) == 648, "Schema 1 NVS layout changed");
bool validStored(const Stored &record, size_t length, const char *hardware);
enum class FrameKind { Hello, Sync, AssignAck, StartAck, CelebrateAck, RaceAck, EndAck, Presence, Shake,
    OrientationLocked, Count };
constexpr size_t FrameKindCount = size_t(FrameKind::Count);
FrameKind frameKind(const char *type);
const char *frameName(FrameKind kind);
struct Latency {
    uint32_t buckets[7] = {};
    uint32_t count = 0, maximumMs = 0;
    void observe(uint32_t elapsed);
};
struct Traffic {
    uint32_t generated = 0, dequeued = 0, driverAccepted = 0, driverRejected = 0;
    uint32_t canceled = 0, bytesAccepted = 0;
    Latency queueWait;
};
constexpr size_t nvsRequiredEntries(size_t missing) {
    return NvsReserveEntries + missing * NvsEntriesPerIdentity;
}

enum class LoadResult { Empty, Loaded, Error };
enum class OperationError { None, InvalidArgument, CountLocked, StorageFailure, OutOfMemory, BootExhausted };
class Store {
public:
    virtual ~Store() = default;
    virtual OperationError prepare(size_t) { return OperationError::None; }
    virtual LoadResult load(size_t index, const char *hardware, Durable &value) = 0;
    virtual bool commitLoaded(size_t, const char *, const Durable &) { return true; }
    virtual bool save(size_t index, const char *hardware, const Durable &value) = 0;
};

struct Counters {
    uint32_t hello = 0, ack = 0, presence = 0, sync = 0;
    uint32_t helloAck = 0, eventAck = 0, rejected = 0, writes = 0;
    uint32_t registrationMs = 0, ackSubmitMaxMs = 0, eventAckMaxMs = 0;
    uint32_t helloFirstMs = 0;
    uint32_t shakeRequested = 0, shakeRefused = 0, shakeSubmitted = 0;
    uint32_t shakeErrors = 0, shakeCanceled = 0;
    uint32_t shakeExpired = 0, presenceAt = 0, presenceGapMaxMs = 0;
};

enum class ShakeRefusal { None, NotActive, Cooldown, TxBusy, RadioFailure };

struct Slot {
    Slot(const char *hardware, const char *boot, uint8_t channel);
    char hardware[17] = {};
    char boot[17] = {};
    quest::Session core;
    Counters counters;
    uint8_t txBuffer = 0;
    size_t length = 0;
    bool priority = false;
    FrameKind pendingKind = FrameKind::Count;
    uint32_t pendingSequence = 0;
    uint8_t shakeBuffer = 0;
    size_t shakeLength = 0;
    uint32_t shakeAt = 0, lastShakeAt = 0;
    bool shakeCooldownSet = false;
    ShakeRefusal lastShakeRefusal = ShakeRefusal::None;
    bool rebootFailed = false;
    bool discovered = false, awaitingEventAck = false;
    uint32_t discoveredAt = 0, pendingAt = 0, transitionAt = 0;
    uint32_t eventSentAt = 0, eventSequence = 0;
    bool assigned = false, present = false, storageFailed = false, durableStored = false;
    bool assignmentEvent = false;
    char raceDuelId[17] = {};
};

struct Metrics {
    uint32_t foreignSource = 0, invalid = 0, storageErrors = 0, canceled = 0, rebootErrors = 0;
    size_t txSize = 0, txPeak = 0, shakeSize = 0, shakePeak = 0;
    uint32_t backpressurePolls = 0, pacedCalls = 0, promoted = 0, waitMaxMs = 0;
    uint32_t pendingBlockedPolls = 0, poolBlockedPolls = 0, duplicateResponsesKept = 0;
    Traffic traffic[FrameKindCount];
    Latency helloFirst, helloReturn, eventReturn;
};

enum class ShakeResult { Queued, InvalidIndex, NotActive, Cooldown, TxBusy, RadioFailure };
enum class FinalQueueResult { Queued, InvalidCount, Insufficient, NotReady, InternalError };
enum class TeamSymbolResult { Found, UnknownTeam, NoMatch, AmbiguousMatch };
enum class DuelSelectionResult { Selected, NotActive, Ambiguous, MappingRequired, Invalid };
enum class Command {
    Help, Status, List, Enable, Reboot, Shake, Race, Final, ShakeSymbol, SelectDuel,
    QuickShake, Invalid, InvalidArgument
};
struct ConsoleCommand {
    Command type = Command::Invalid;
    size_t argument = 0, last = 0;
    char team[9] = {}, secondTeam[9] = {}, side = 0;
    uint8_t symbol = 0;
};
ConsoleCommand parseCommand(const char *line);
void hardwareId(const uint8_t factoryMac[6], size_t index, char output[17]);

class Hub {
public:
    Hub(const uint8_t factoryMac[6], uint64_t bootSeed, uint8_t channel, Store &store);
    bool enable(size_t count);
    bool reboot(size_t index);
    ShakeResult requestShake(size_t index, uint32_t now, bool radioAvailable);
    FinalQueueResult simulateFinal(size_t requested, uint32_t now, size_t selected[PrototypeLimit],
                                   size_t &selectedCount, size_t &available);
    size_t finalConfirmedCount() const;
    TeamSymbolResult findTeamSymbol(const char *team, uint8_t symbol, size_t &index) const;
    DuelSelectionResult selectDuelTeams(const char *teamA, const char *teamB, char duelId[17]);
    DuelSelectionResult selectedDuelTeam(char side, char team[9]) const;
    size_t lastTakenShakeIndex() const { return lastTakenShakeIndex_; }
    void radioSubmission(size_t index, bool accepted);
    void radioCompletionFailure(size_t index);
    void driverSubmission(bool accepted);
    bool receive(const Datagram &packet, uint32_t now, uint32_t random);
    void poll(uint32_t now, uint32_t random);
    bool take(uint32_t now, uint32_t random, char output[quest::RadioLimit + 1], size_t &length);
    size_t count() const { return count_; }
    const Slot *slot(size_t index) const { return index < count_ ? slots_[index].get() : nullptr; }
    bool gatewayKnown() const { return gatewayKnown_; }
    const uint8_t *gateway() const { return gateway_; }
    const Metrics &metrics() const { return metrics_; }
    OperationError lastError() const { return lastError_; }

private:
    DuelSelectionResult activeDuel(char session[37], char duelId[17]) const;
    bool construct(size_t index, std::unique_ptr<Slot> &output);
    bool persist(const Durable &value);
    bool snapshot(Durable &value);
    void cancel(Slot &slot, bool cancelShake = true);
    static bool saveAssignment(const quest::Assignment &value);
    static bool saveReboot(const quest::RebootOperation &value);
    static bool saveEnd(const quest::SessionEnd &value);
    static bool saveCelebration(const quest::Celebration &value);
    static bool saveRace(const quest::RaceContext &value);
    // Session callbacks have no context. Bound only during synchronous main-loop receive.
    static Hub *active_;
    size_t activeIndex_ = 0;
    uint8_t mac_[6], gateway_[6] = {};
    uint64_t bootSeed_, boots_ = 0;
    uint8_t channel_;
    Store &store_;
    std::unique_ptr<Slot> slots_[PrototypeLimit];
    char txBuffers_[TxCapacity][quest::RadioLimit + 1] = {};
    char shakeBuffers_[ShakeCapacity][ShakeFrameCapacity] = {};
    size_t count_ = 0, cursor_ = 0, normalCursor_ = 0, pollCursor_ = 0, priorityStreak_ = 0;
    char selectedSession_[37] = {}, selectedDuelId_[17] = {};
    char selectedTeams_[2][9] = {};
    bool gatewayKnown_ = false, deadlineSet_ = false;
    size_t lastTakenShakeIndex_ = PrototypeLimit;
    FrameKind lastTakenKind_ = FrameKind::Count;
    size_t lastTakenLength_ = 0;
    uint32_t nextTx_ = 0;
    Metrics metrics_;
    OperationError lastError_ = OperationError::None;
};
}
