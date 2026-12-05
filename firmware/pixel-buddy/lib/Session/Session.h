#pragma once

#include <stddef.h>
#include <stdint.h>

namespace quest {

constexpr size_t RadioLimit = 250;
struct Assignment {
    char session[37] = {};
    char operation[37] = {};
    char team[9] = {};
    uint32_t revision = 0;
    uint32_t color = 0;
    uint8_t position = 0;
    uint8_t size = 0;
    uint8_t symbol = 0;
    char letter = 0;
    char direction[6] = {};
};

struct RebootOperation {
    char session[37] = {};
    char operation[37] = {};
    uint32_t sequence = 0;
};

struct SessionEnd {
    char session[37] = {};
    char operation[37] = {};
};

struct Celebration {
    char session[37] = {};
    char operation[37] = {};
};

struct RaceContext {
    char session[37] = {};
    char frame[RadioLimit + 1] = {};
    uint32_t sequence = 0;
};

enum class SessionState {
    Discovering, Registering, Waiting, Assigned, Ball, Clues, Celebrating, WaitingForNextChallenge
};
enum class FinalMode : uint8_t { None, Orient, LocalLocked, Validated, White, Tree };
enum class ReceiveResult { Accepted, Duplicate, Invalid, Foreign, Stale, Conflict, StorageError, Refused };
using SaveAssignment = bool (*)(const Assignment &);
using SaveReboot = bool (*)(const RebootOperation &);
using SaveEnd = bool (*)(const SessionEnd &);
using SaveCelebration = bool (*)(const Celebration &);
using SaveRace = bool (*)(const RaceContext &);

void hardwareId(const uint8_t mac[6], char output[17]);
bool validAssignment(const Assignment &value);

class Session {
public:
    Session(const char *hardware, const char *boot, uint8_t channel, SaveAssignment save,
            SaveReboot saveReboot = nullptr, SaveEnd saveEnd = nullptr,
            SaveCelebration saveCelebration = nullptr, SaveRace saveRace = nullptr);
    bool restore(const Assignment &value);
    bool restoreReboot(const RebootOperation &value);
    bool restoreEnd(const SessionEnd &value);
    bool restoreCelebration(const Celebration &value);
    bool restoreRace(const RaceContext &value);
    bool raceActive() const { return raceActive_; }
    uint32_t raceRevision() const { return race_.sequence; }
    bool rebootDue(uint32_t now) const;
    void advance(uint32_t now);
    ReceiveResult receive(const char *bytes, size_t length, uint32_t now, uint32_t random);
    bool outgoing(uint32_t now, uint32_t random, char output[RadioLimit + 1], size_t &length);
    bool shake(char output[RadioLimit + 1], size_t &length);
    void renderWaiting(uint32_t now, uint32_t pixels[64]) const;
    bool lossFlash(uint32_t now) const;
    const Assignment &assignment() const { return assignment_; }
    uint32_t celebrationElapsed(uint32_t now) const { return now - celebrationStartedAt_; }
    const char *sessionId() const { return session_; }
    SessionState state() const { return state_; }
    bool registered() const { return registered_; }
    bool playing() const { return state_ == SessionState::Ball || state_ == SessionState::Clues; }
    bool celebrating() const { return state_ == SessionState::Celebrating; }
    bool teamCompleted() const { return teamCompleted_; }
    FinalMode finalMode() const { return finalMode_; }
    uint32_t finalRevision() const { return finalRevision_; }
    bool finalLock(uint32_t now);
    bool finalConfirmed() const { return finalMode_ == FinalMode::Validated; }
    bool finalLockedLocally() const { return finalLocalLocked_; }
    bool finalCelebrationActive(uint32_t now) const {
        return finalCelebrationStarted_ && now - celebrationStartedAt_ < 3500;
    }
    bool linkLost(uint32_t now) const;
    bool eventFailed() const { return eventFailed_; }
    void cluesReached() { if (state_ == SessionState::Ball) { state_ = SessionState::Clues; } }

private:
    void completeTeam();
    uint32_t nextSequence();
    void queueEvent(const char *type, uint32_t now);
    void retryEvent(uint32_t now);
    uint32_t revision() const;
    char hardware_[17] = {};
    char boot_[17] = {};
    char session_[37] = {};
    char startId_[37] = {};
    char syncId_[37] = {};
    char syncPhase_[13] = {};
    char syncMode_[10] = {};
    uint32_t syncRevision_ = 0;
    uint32_t syncFinalRevision_ = 0;
    uint8_t channel_;
    SaveAssignment save_;
    SaveReboot saveReboot_;
    SaveEnd saveEnd_;
    SaveCelebration saveCelebration_;
    SaveRace saveRace_;
    RaceContext race_;
    bool raceActive_ = false;
    uint32_t raceAckSequence_ = 0;
    uint32_t raceAckDue_ = 0;
    uint8_t raceAckSends_ = 6;
    bool raceAckConfirmed_ = false;
    SessionEnd ended_;
    Celebration celebration_;
    uint32_t endSequence_ = 0;
    uint32_t endDue_ = 0;
    uint8_t endSends_ = 6;
    uint32_t checkDue_ = 0;
    bool checkNeeded_ = false;
    RebootOperation reboot_;
    bool rebootPending_ = false;
    uint32_t rebootAt_ = 0;
    Assignment assignment_;
    SessionState state_ = SessionState::Discovering;
    uint32_t sequence_ = 0;
    uint32_t helloSequence_ = 0;
    uint32_t helloAttempts_ = 0;
    uint32_t helloDue_ = 0;
    uint32_t beaconAt_ = 0;
    uint32_t presenceDue_ = 0;
    uint32_t recoveryDue_ = 0;
    bool registered_ = false;
    bool assignmentConfirmed_ = false;
    bool syncNeeded_ = false;
    bool eventFailed_ = false;
    // Team victory outranks individual ball/clue progress until the next phase or session.
    bool teamCompleted_ = false;
    char eventType_[20] = {};
    uint32_t eventSequence_ = 0;
    uint32_t assignmentAckSequence_ = 0;
    uint32_t startAckSequence_ = 0;
    uint32_t celebrationAckSequence_ = 0;
    uint32_t finalEventSequence_ = 0;
    uint32_t celebrationStartedAt_ = 0;
    uint32_t celebrationDurationMs_ = 0;
    uint32_t eventDue_ = 0;
    uint8_t eventSends_ = 0;
    FinalMode finalMode_ = FinalMode::None;
    uint32_t finalRevision_ = 0;
    bool finalLocalLocked_ = false;
    bool finalCelebrationStarted_ = false;
    char finalCommandId_[37] = {};
    char finalCommandType_[20] = {};
};
}
