#include "Session.h"

#include <ArduinoJson.h>
#include <stdio.h>
#include <string.h>

namespace quest {
namespace {
bool equal(const char *a, const char *b) { return a && b && strcmp(a, b) == 0; }
bool hex(const char *text, size_t length, bool upper = false) {
    if (!text || strlen(text) != length) { return false; }
    for (size_t i = 0; i < length; ++i) {
        const char c = text[i];
        if (!((c >= '0' && c <= '9') || (upper ? c >= 'A' && c <= 'F' : c >= 'a' && c <= 'f'))) {
            return false;
        }
    }
    return true;
}
bool uuid(const char *text) {
    if (!text || strlen(text) != 36) { return false; }
    for (unsigned i = 0; i < 36; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (text[i] != '-') { return false; }
        } else if (!((text[i] >= '0' && text[i] <= '9') || (text[i] >= 'a' && text[i] <= 'f'))) {
            return false;
        }
    }
    return true;
}
bool teamId(const char *text) {
    if (!text || !*text || strlen(text) > 8) { return false; }
    for (const char *p = text; *p; ++p) {
        if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
              (*p >= '0' && *p <= '9') || *p == '_' || *p == '-')) { return false; }
    }
    return true;
}
bool direction(const char *text) {
    return equal(text, "UP") || equal(text, "DOWN") || equal(text, "LEFT") || equal(text, "RIGHT");
}
bool due(uint32_t now, uint32_t deadline) { return int32_t(now - deadline) >= 0; }
uint32_t jitter(uint32_t base, uint32_t random) { return base * 8 / 10 + random % (base * 4 / 10 + 1); }
bool integer(JsonVariantConst value, uint32_t min, uint32_t max) {
    return value.is<uint32_t>() && value.as<uint32_t>() >= min && value.as<uint32_t>() <= max;
}
bool sameAssignment(const Assignment &a, const Assignment &b) {
    return equal(a.session, b.session) && equal(a.team, b.team) && a.revision == b.revision &&
        a.color == b.color && a.position == b.position && a.size == b.size &&
        a.symbol == b.symbol && a.letter == b.letter && equal(a.direction, b.direction);
}
}

void hardwareId(const uint8_t mac[6], char output[17]) {
    snprintf(output, 17, "0000%02x%02x%02x%02x%02x%02x",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

bool validAssignment(const Assignment &a) {
    // Bound terminators before using string functions on an NVS record.
    if (a.session[36] || a.operation[36] || a.team[8] || a.direction[5]) { return false; }
    return uuid(a.session) && uuid(a.operation) && teamId(a.team) &&
        a.revision >= 1 && a.revision <= 2147483647 &&
        a.color > 0 && a.color <= 0xFFFFFF && a.size >= 4 && a.size <= 7 &&
        a.position >= 1 && a.position <= a.size && a.symbol >= 1 && a.symbol <= 16 &&
        a.letter >= 'A' && a.letter <= 'Z' && direction(a.direction);
}

Session::Session(const char *hardware, const char *boot, uint8_t channel, SaveAssignment save,
                                 SaveReboot saveReboot, SaveEnd saveEnd, SaveCelebration saveCelebration, SaveRace saveRace)
    : channel_(channel), save_(save), saveReboot_(saveReboot), saveEnd_(saveEnd),
            saveCelebration_(saveCelebration), saveRace_(saveRace) {
    if (hex(hardware, 16)) { strcpy(hardware_, hardware); }
    if (hex(boot, 16)) { strcpy(boot_, boot); }
}

bool Session::restore(const Assignment &value) {
    if (!validAssignment(value)) { return false; }
    if (equal(value.session, ended_.session)) { return true; }
    assignment_ = value;
    return true;
}

bool Session::restoreEnd(const SessionEnd &value) {
    if (value.session[36] || value.operation[36] || !uuid(value.session) ||
        !uuid(value.operation)) { return false; }
    ended_ = value;
    if (equal(assignment_.session, value.session)) { assignment_ = Assignment(); }
    if (equal(race_.session, value.session)) { race_ = RaceContext(); raceActive_ = false; }
    return true;
}

bool Session::restoreRace(const RaceContext &value) {
    if (value.session[36] || value.frame[RadioLimit] || !uuid(value.session) ||
        value.sequence < 1 || value.sequence > 2147483647) { return false; }
    StaticJsonDocument<1024> doc;
    if (deserializeJson(doc, value.frame) || doc.size() != 9 || doc["v"] != 2 ||
        !equal(doc["t"], "RACE_SET") || !equal(doc["s"], value.session) ||
        !equal(doc["to"], hardware_) || !uuid(doc["id"]) || !hex(doc["d"], 16) ||
        !integer(doc["rev"], 1, 2147483647) || !integer(doc["n"], value.sequence, value.sequence) ||
        !doc["on"].is<bool>()) { return false; }
    if (!equal(value.session, ended_.session)) { race_ = value; }
    raceActive_ = false;
    return true;
}

bool Session::restoreCelebration(const Celebration &value) {
    if (value.session[36] || value.operation[36] ||
        !uuid(value.session) || !uuid(value.operation)) { return false; }
    celebration_ = value;
    return true;
}

bool Session::restoreReboot(const RebootOperation &value) {
    if (value.session[36] || value.operation[36] || !uuid(value.session) ||
        !uuid(value.operation) || value.sequence < 1 || value.sequence > 2147483647) { return false; }
    reboot_ = value;
    return true;
}

bool Session::rebootDue(uint32_t now) const { return rebootPending_ && due(now, rebootAt_); }

void Session::completeTeam() {
    teamCompleted_ = true;
    if (state_ != SessionState::Celebrating) { state_ = SessionState::WaitingForNextChallenge; }
}

void Session::advance(uint32_t now) {
    if (state_ == SessionState::Celebrating &&
        now - celebrationStartedAt_ >= celebrationDurationMs_) {
        state_ = SessionState::WaitingForNextChallenge;
    }
}

uint32_t Session::revision() const {
    return equal(session_, assignment_.session) ? assignment_.revision : 0;
}

uint32_t Session::nextSequence() {
    if (sequence_ == UINT32_MAX) { eventFailed_ = true; return 0; }
    return ++sequence_;
}

void Session::queueEvent(const char *type, uint32_t now) {
    strcpy(eventType_, type);
    uint32_t *cached = equal(type, "ASSIGN_ACK") ? &assignmentAckSequence_ :
                       equal(type, "GAME_START_ACK") ? &startAckSequence_ :
                       equal(type, "CELEBRATE_ACK") ? &celebrationAckSequence_ :
                       equal(type, "ORIENTATION_LOCKED") ? &finalEventSequence_ : nullptr;
    if (cached && *cached) { eventSequence_ = *cached; }
    else {
        eventSequence_ = nextSequence();
        if (cached) { *cached = eventSequence_; }
    }
    retryEvent(now);
}

void Session::retryEvent(uint32_t now) {
    eventSends_ = 0;
    eventDue_ = now;
    eventFailed_ = false;
}

ReceiveResult Session::receive(const char *bytes, size_t length, uint32_t now, uint32_t random) {
    if (!bytes || length == 0 || length > RadioLimit || memchr(bytes, 0, length)) { return ReceiveResult::Invalid; }
    StaticJsonDocument<1024> doc;
    if (deserializeJson(doc, bytes, length) || !doc.is<JsonObject>()) { return ReceiveResult::Invalid; }
    // Compare to compact serialization: no trailing data, whitespace, duplicate keys or alternate numbers.
    char canonical[RadioLimit + 1];
    const size_t encoded = serializeJson(doc, canonical, sizeof(canonical));
    if (encoded != length || memcmp(bytes, canonical, length)) { return ReceiveResult::Invalid; }
    const JsonObjectConst obj = doc.as<JsonObjectConst>();
    for (JsonPairConst field : obj) {
        const JsonVariantConst value = field.value();
        if (value.is<const char *>()) {
            if (value.as<JsonString>().size() != strlen(value.as<const char *>())) { return ReceiveResult::Invalid; }
        } else if (!value.is<uint32_t>() && !value.is<bool>()) { return ReceiveResult::Invalid; }
    }
    if (!integer(obj["v"], 1, 2) || !obj["t"].is<const char *>() ||
        !uuid(obj["s"])) { return ReceiveResult::Invalid; }
    const char *type = obj["t"];
    if (obj["v"] == 2) {
        if (!equal(type, "RACE_SET") || obj.size() != 9 || !uuid(obj["id"]) ||
            !hex(obj["to"], 16) || !hex(obj["d"], 16) || !integer(obj["n"], 1, 2147483647) ||
            !integer(obj["rev"], 1, 2147483647) || !obj["on"].is<bool>()) { return ReceiveResult::Invalid; }
        if (!equal(obj["to"], hardware_) || !equal(obj["s"], session_)) { return ReceiveResult::Foreign; }
        if (!registered_ || !assignmentConfirmed_ || obj["rev"].as<uint32_t>() != revision() ||
            assignment_.symbol > 7) { return ReceiveResult::Stale; }
        if (finalMode_ != FinalMode::None) { return ReceiveResult::Stale; }
        const uint32_t sequence = obj["n"];
        const bool sameSession = equal(race_.session, session_);
        if (sameSession && sequence < race_.sequence) { return ReceiveResult::Stale; }
        const bool duplicate = sameSession && sequence == race_.sequence;
        if (duplicate && !equal(canonical, race_.frame)) { return ReceiveResult::Conflict; }
        if (obj["on"].as<bool>() && !teamCompleted_ && !equal(syncPhase_, "SEQUENCE")) { return ReceiveResult::Stale; }
        if (!duplicate) {
            if (sameSession && race_.sequence) {
                StaticJsonDocument<1024> previous;
                deserializeJson(previous, static_cast<const char *>(race_.frame));
                if (obj["on"].as<bool>() && previous["on"].as<bool>()) { return ReceiveResult::Conflict; }
                if (obj["on"].as<bool>() && !previous["on"].as<bool>() && equal(obj["d"], previous["d"])) {
                    return ReceiveResult::Stale;
                }
            }
            RaceContext context;
            strcpy(context.session, session_); memcpy(context.frame, bytes, length); context.frame[length] = 0;
            context.sequence = sequence;
            if (!saveRace_ || !saveRace_(context)) { return ReceiveResult::StorageError; }
            race_ = context;
            raceAckSequence_ = 0; raceAckConfirmed_ = false;
        }
        raceActive_ = obj["on"];
        state_ = SessionState::WaitingForNextChallenge;
        if (!raceAckSequence_) { raceAckSequence_ = nextSequence(); }
        if (raceAckSends_ >= 6 || !duplicate || raceAckConfirmed_) {
            raceAckSends_ = raceAckConfirmed_ ? 5 : 0;
            raceAckConfirmed_ = false;
            raceAckDue_ = now + random % 501;
        }
        return duplicate ? ReceiveResult::Duplicate : ReceiveResult::Accepted;
    }
    if (equal(type, "BEACON")) {
        if (obj.size() != 4 || !integer(obj["channel"], channel_, channel_)) { return ReceiveResult::Invalid; }
        if (equal(ended_.session, obj["s"])) { return ReceiveResult::Stale; }
        if (!*session_ && assignment_.revision && !equal(assignment_.session, obj["s"])) {
            strcpy(session_, assignment_.session);
            teamCompleted_ = false;
            state_ = SessionState::Registering;
            helloSequence_ = nextSequence();
            helloDue_ = now + random % 5001;
            checkDue_ = helloDue_;
            checkNeeded_ = true;
            return ReceiveResult::Accepted;
        }
        if (*session_ && !equal(session_, obj["s"])) {
            if (!checkNeeded_) {
                checkNeeded_ = true;
                checkDue_ = now + random % 5001;
            }
            return ReceiveResult::Foreign;
        }
        checkNeeded_ = false;
        if (registered_ && now - beaconAt_ > 6000) { syncNeeded_ = true; }
        beaconAt_ = now;
        if (!*session_) {
            strcpy(session_, obj["s"]);
            teamCompleted_ = false;
            state_ = SessionState::Registering;
            helloDue_ = now + random % 5001;
            helloSequence_ = nextSequence();
        }
        return ReceiveResult::Accepted;
    }
    if (equal(type, "SESSION_END")) {
        if (obj.size() != 5 || !uuid(obj["id"]) ||
            !(equal(obj["to"], "*") || equal(obj["to"], hardware_))) { return ReceiveResult::Invalid; }
        const bool duplicate = equal(ended_.session, obj["s"]) && equal(ended_.operation, obj["id"]);
        if (!duplicate) {
            if (!equal(session_, obj["s"]) && !equal(assignment_.session, obj["s"])) {
                return ReceiveResult::Foreign;
            }
            SessionEnd value;
            strcpy(value.session, obj["s"]);
            strcpy(value.operation, obj["id"]);
            if (!saveEnd_ || !saveEnd_(value)) { return ReceiveResult::StorageError; }
            ended_ = value;
            assignment_ = Assignment();
            race_ = RaceContext(); raceActive_ = false; raceAckSequence_ = 0; raceAckSends_ = 6;
            session_[0] = startId_[0] = syncId_[0] = eventType_[0] = 0;
            assignmentAckSequence_ = startAckSequence_ = syncRevision_ = 0;
            celebrationAckSequence_ = 0;
            finalEventSequence_ = 0;
            syncPhase_[0] = syncMode_[0] = 0;
            syncFinalRevision_ = finalRevision_ = 0;
            finalMode_ = FinalMode::None;
            finalLocalLocked_ = false;
            finalCelebrationStarted_ = false;
            finalCommandId_[0] = finalCommandType_[0] = 0;
            if (equal(celebration_.session, value.session)) { celebration_ = Celebration(); }
            registered_ = assignmentConfirmed_ = syncNeeded_ = eventFailed_ = false;
            checkNeeded_ = rebootPending_ = teamCompleted_ = false;
            state_ = SessionState::Discovering;
            endSequence_ = nextSequence();
            endSends_ = 0;
            endDue_ = now + random % 5001;
        } else if (endSends_ >= 6 && due(now, endDue_)) {
            if (!endSequence_) { endSequence_ = nextSequence(); }
            endSends_ = 0;
            endDue_ = now + random % 5001;
        }
        return duplicate ? ReceiveResult::Duplicate : ReceiveResult::Accepted;
    }
    if (!equal(type, "HELLO_ACK") && !equal(type, "EVENT_ACK") && !equal(type, "ASSIGN") &&
        !equal(type, "GAME_START") && !equal(type, "SYNC_STATE") &&
        !equal(type, "BUDDY_REBOOT") && !equal(type, "CELEBRATE") &&
        !equal(type, "FINAL_ORIENT") && !equal(type, "FINAL_GO") && !equal(type, "FINAL_TREE")) {
        return ReceiveResult::Invalid;
    }
    if (!*session_ || !equal(session_, obj["s"])) { return ReceiveResult::Foreign; }
    if (equal(type, "EVENT_ACK")) {
        if (obj.size() != 7 || !equal(obj["h"], hardware_) || !equal(obj["b"], boot_) ||
            !integer(obj["q"], 1, UINT32_MAX) || !obj["accepted"].is<bool>()) { return ReceiveResult::Invalid; }
        if (raceAckSequence_ && obj["q"].as<uint32_t>() == raceAckSequence_) {
            raceAckSends_ = 6;
            raceAckConfirmed_ = obj["accepted"];
            return raceAckConfirmed_ ? ReceiveResult::Accepted : ReceiveResult::Refused;
        }
        if (!*eventType_ || obj["q"].as<uint32_t>() != eventSequence_) { return ReceiveResult::Stale; }
        if (!obj["accepted"].as<bool>()) { eventFailed_ = true; eventSends_ = 6; return ReceiveResult::Refused; }
        if (equal(eventType_, "ASSIGN_ACK")) { assignmentConfirmed_ = true; }
        if (equal(eventType_, "ORIENTATION_LOCKED")) { finalMode_ = FinalMode::Validated; }
        eventType_[0] = 0;
        eventFailed_ = false;
        return ReceiveResult::Accepted;
    }
    if (!uuid(obj["id"]) || !obj["to"].is<const char *>()) { return ReceiveResult::Invalid; }
    if (!equal(obj["to"], hardware_) &&
        !((equal(type, "GAME_START") || equal(type, "BUDDY_REBOOT") ||
           equal(type, "FINAL_ORIENT") || equal(type, "FINAL_GO") || equal(type, "FINAL_TREE")) &&
          equal(obj["to"], "*"))) {
        return ReceiveResult::Foreign;
    }
    if (equal(type, "HELLO_ACK")) {
        if (obj.size() != 8 || !equal(obj["b"], boot_) || !integer(obj["q"], 1, UINT32_MAX) ||
            obj["q"].as<uint32_t>() != helloSequence_ || !obj["accepted"].is<bool>()) { return ReceiveResult::Invalid; }
        if (!obj["accepted"].as<bool>()) { eventFailed_ = true; return ReceiveResult::Refused; }
        if (registered_) { return ReceiveResult::Duplicate; }
        registered_ = true;
        presenceDue_ = now + jitter(5000, random);
        recoveryDue_ = now + jitter(15000, random);
        state_ = SessionState::Waiting;
        syncNeeded_ = true;
        eventFailed_ = false;
        // A celebration persisted for this session proves the server validated the team:
        // resume the waiting tree without replaying it; SYNC_STATE still has the last word.
        if (equal(celebration_.session, session_) && equal(assignment_.session, session_)) {
            completeTeam();
        }
        return ReceiveResult::Accepted;
    }
    if (!registered_) { return ReceiveResult::Stale; }
    if (equal(type, "BUDDY_REBOOT")) {
        if (obj.size() != 6 || !integer(obj["n"], 1, 2147483647)) { return ReceiveResult::Invalid; }
        const uint32_t sequence = obj["n"];
        if (equal(reboot_.session, session_) && sequence <= reboot_.sequence) {
            if (sequence == reboot_.sequence && equal(obj["id"], reboot_.operation)) {
                return ReceiveResult::Duplicate;
            }
            return ReceiveResult::Stale;
        }
        RebootOperation operation;
        strcpy(operation.session, session_);
        strcpy(operation.operation, obj["id"]);
        operation.sequence = sequence;
        if (!saveReboot_ || !saveReboot_(operation)) { return ReceiveResult::StorageError; }
        reboot_ = operation;
        rebootPending_ = true;
        rebootAt_ = now + 250 + random % 751;
        return ReceiveResult::Accepted;
    }
    if (!integer(obj["rev"], equal(type, "SYNC_STATE") ? 0 : 1, 2147483647)) { return ReceiveResult::Invalid; }
    const uint32_t rev = obj["rev"];
    if (raceActive_ && (equal(type, "GAME_START") || equal(type, "CELEBRATE") || equal(type, "SYNC_STATE"))) {
        return ReceiveResult::Stale;
    }
    if (finalMode_ != FinalMode::None && (equal(type, "GAME_START") || equal(type, "CELEBRATE"))) {
        return ReceiveResult::Stale;
    }
    if (equal(type, "CELEBRATE")) {
        if (obj.size() != 8 || !uuid(obj["id"]) ||
            !integer(obj["duration_ms"], 3000, 5000) ||
            !hex(obj["color"], 6, true) || equal(obj["color"], "000000")) {
            return ReceiveResult::Invalid;
        }
        unsigned long color = 0;
        sscanf(obj["color"], "%lx", &color);
        // Team victory does not depend on this Buddy's ball or clue progress.
        if (!registered_ || !assignmentConfirmed_ || rev != revision() ||
            color != assignment_.color) {
            return ReceiveResult::Stale;
        }
        if (equal(celebration_.session, session_)) {
            if (!equal(celebration_.operation, obj["id"])) { return ReceiveResult::Conflict; }
            if (equal(eventType_, "CELEBRATE_ACK")) {
                if (eventFailed_ || eventSends_ >= 6) { retryEvent(now); }
            } else {
                queueEvent("CELEBRATE_ACK", now);
            }
            return ReceiveResult::Duplicate;
        }
        if (equal(syncPhase_, "SEQUENCE")) { return ReceiveResult::Stale; }
        Celebration candidate;
        strcpy(candidate.session, session_);
        strcpy(candidate.operation, obj["id"]);
        if (!saveCelebration_ || !saveCelebration_(candidate)) { return ReceiveResult::StorageError; }
        celebration_ = candidate;
        celebrationStartedAt_ = now;
        celebrationDurationMs_ = obj["duration_ms"];
        state_ = SessionState::Celebrating;
        teamCompleted_ = true;
        queueEvent("CELEBRATE_ACK", now);
        return ReceiveResult::Accepted;
    }
    if (equal(type, "FINAL_ORIENT") || equal(type, "FINAL_GO") || equal(type, "FINAL_TREE")) {
        if (obj.size() != 7 || !uuid(obj["id"]) || !equal(obj["to"], "*") ||
            !integer(obj["rev"], 1, 2147483647) || !integer(obj["final_rev"], 1, 2147483647)) {
            return ReceiveResult::Invalid;
        }
        if (!assignmentConfirmed_ || obj["rev"].as<uint32_t>() != revision()) { return ReceiveResult::Stale; }
        const uint32_t finalRevision = obj["final_rev"];
        if (finalRevision < finalRevision_) { return ReceiveResult::Stale; }
        const char *id = obj["id"];
        if (finalRevision == finalRevision_) {
            if (!*finalCommandId_ &&
                ((equal(type, "FINAL_ORIENT") && finalMode_ == FinalMode::Orient) ||
                 (equal(type, "FINAL_GO") && finalMode_ == FinalMode::White) ||
                 (equal(type, "FINAL_TREE") && finalMode_ == FinalMode::Tree))) {
                strcpy(finalCommandId_, id);
                strcpy(finalCommandType_, type);
                return ReceiveResult::Duplicate;
            }
            if (!equal(finalCommandId_, id) || !equal(finalCommandType_, type)) { return ReceiveResult::Conflict; }
            if (equal(type, "FINAL_ORIENT") && finalLocalLocked_ && !finalConfirmed() &&
                (eventFailed_ || eventSends_ >= 6)) { retryEvent(now); }
            return ReceiveResult::Duplicate;
        }
        if (finalLocalLocked_ && equal(type, "FINAL_ORIENT")) { return ReceiveResult::Stale; }
        if (equal(type, "FINAL_GO") && finalMode_ == FinalMode::Tree) { return ReceiveResult::Stale; }
        finalRevision_ = finalRevision;
        strcpy(finalCommandId_, id);
        strcpy(finalCommandType_, type);
        if (equal(type, "FINAL_ORIENT")) {
            strcpy(syncPhase_, "FINAL");
            finalMode_ = FinalMode::Orient;
            finalLocalLocked_ = false;
        } else if (equal(type, "FINAL_GO")) {
            finalMode_ = FinalMode::White;
        } else {
            finalMode_ = FinalMode::Tree;
            finalLocalLocked_ = true;
            state_ = SessionState::WaitingForNextChallenge;
        }
        return ReceiveResult::Accepted;
    }
    if (equal(type, "ASSIGN")) {
        if (finalMode_ != FinalMode::None) { return ReceiveResult::Stale; }
        if (obj.size() != 13 || !teamId(obj["team"]) || !integer(obj["size"], 4, 7) ||
            !integer(obj["pos"], 1, obj["size"].as<uint32_t>()) ||
            !integer(obj["symbol"], 1, 16) || !hex(obj["color"], 6, true) ||
            !obj["letter"].is<const char *>() || strlen(obj["letter"]) != 1 ||
            !direction(obj["dir"])) { return ReceiveResult::Invalid; }
        Assignment candidate;
        strcpy(candidate.session, session_);
        strcpy(candidate.operation, obj["id"]);
        strcpy(candidate.team, obj["team"]);
        candidate.revision = rev;
        candidate.position = obj["pos"];
        candidate.size = obj["size"];
        candidate.symbol = obj["symbol"];
        candidate.letter = obj["letter"].as<const char *>()[0];
        strcpy(candidate.direction, obj["dir"]);
        unsigned long color = 0;
        sscanf(obj["color"], "%lx", &color);
        candidate.color = static_cast<uint32_t>(color);
        if (!validAssignment(candidate)) { return ReceiveResult::Invalid; }
        checkNeeded_ = false;
        if (rev < revision()) { return ReceiveResult::Stale; }
        if (equal(candidate.operation, assignment_.operation) && rev != revision()) { return ReceiveResult::Conflict; }
        if (rev == revision()) {
            if (!sameAssignment(candidate, assignment_)) { return ReceiveResult::Conflict; }
            syncNeeded_ = false;
            if (!playing() && !teamCompleted_) { state_ = SessionState::Assigned; }
            if (equal(eventType_, "ASSIGN_ACK")) { retryEvent(now); }
            else if (!*eventType_ || equal(eventType_, "SYNC_REQUEST")) { queueEvent("ASSIGN_ACK", now); }
            return ReceiveResult::Duplicate;
        }
        if (playing()) { return ReceiveResult::Conflict; }
        if (!save_ || !save_(candidate)) { return ReceiveResult::StorageError; }
        assignment_ = candidate;
        syncNeeded_ = false;
        assignmentAckSequence_ = 0;
        assignmentConfirmed_ = false;
        teamCompleted_ = false;
        state_ = SessionState::Assigned;
        queueEvent("ASSIGN_ACK", now);
        return ReceiveResult::Accepted;
    }
    if (rev != revision()) { return ReceiveResult::Stale; }
    if (equal(type, "GAME_START")) {
        if (obj.size() != 6) { return ReceiveResult::Invalid; }
        if (equal(syncPhase_, "SEQUENCE")) { return ReceiveResult::Stale; }
        if (!assignmentConfirmed_) { return ReceiveResult::Stale; }
        if (playing() || teamCompleted_) {
            if (*startId_ && !equal(startId_, obj["id"])) { return ReceiveResult::Conflict; }
            if (!*startId_) { strcpy(startId_, obj["id"]); }
            if (equal(eventType_, "GAME_START_ACK")) {
                if (eventFailed_ || eventSends_ >= 6) {
                    retryEvent(now);
                    eventDue_ = now + random % 5001;
                }
            } else {
                queueEvent("GAME_START_ACK", now);
                eventDue_ = now + random % 5001;
            }
            return ReceiveResult::Duplicate;
        }
        strcpy(startId_, obj["id"]);
        state_ = SessionState::Ball;
        queueEvent("GAME_START_ACK", now);
        eventDue_ = now + random % 5001;
        return ReceiveResult::Accepted;
    }
    if (equal(type, "SYNC_STATE")) {
        const bool final = equal(obj["phase"], "FINAL");
        if ((!final && obj.size() != 8) || (final && obj.size() != 9)) { return ReceiveResult::Invalid; }
        const bool waiting = (equal(obj["phase"], "REGISTRATION") || equal(obj["phase"], "ASSIGNMENT")) &&
                             equal(obj["mode"], "WAIT");
        const bool ball = equal(obj["phase"], "STARTED") && equal(obj["mode"], "BALL");
        const bool clues = equal(obj["phase"], "STARTED") && equal(obj["mode"], "CLUES");
        const bool wordWait = equal(obj["phase"], "WORD") && equal(obj["mode"], "WAIT");
        const bool sequenceWait = equal(obj["phase"], "SEQUENCE") && equal(obj["mode"], "WAIT");
        const bool finalOrient = final && equal(obj["mode"], "ORIENT");
        const bool finalValidated = final && equal(obj["mode"], "VALIDATED");
        const bool finalWhite = final && equal(obj["mode"], "WHITE");
        const bool finalTree = final && equal(obj["mode"], "TREE");
        if (!waiting && !ball && !clues && !wordWait && !sequenceWait &&
            !finalOrient && !finalValidated && !finalWhite && !finalTree) { return ReceiveResult::Invalid; }
        if (!rev && !waiting) { return ReceiveResult::Stale; }
        const uint32_t finalRevision = final ? obj["final_rev"].as<uint32_t>() : 0;
        if (final && (!integer(obj["final_rev"], 1, 2147483647) || !rev)) { return ReceiveResult::Invalid; }
        if (final && rev != revision()) { return ReceiveResult::Stale; }
        if (!final && finalMode_ != FinalMode::None) { return ReceiveResult::Stale; }
        if (equal(syncId_, obj["id"])) {
            return syncRevision_ == rev && syncFinalRevision_ == finalRevision &&
                   equal(syncPhase_, obj["phase"]) && equal(syncMode_, obj["mode"]) ?
                   ReceiveResult::Duplicate : ReceiveResult::Conflict;
        }
        if (final && finalRevision < finalRevision_) { return ReceiveResult::Stale; }
        if (final && finalRevision == finalRevision_ && finalMode_ != FinalMode::None) {
            const bool sameMode = (finalOrient && finalMode_ == FinalMode::Orient) ||
                (finalValidated && (finalMode_ == FinalMode::Validated || finalLocalLocked_)) ||
                (finalWhite && finalMode_ == FinalMode::White) || (finalTree && finalMode_ == FinalMode::Tree);
            if (!sameMode) { return ReceiveResult::Conflict; }
        }
        if (equal(syncPhase_, "SEQUENCE") && !sequenceWait && !final) { return ReceiveResult::Stale; }
        if (playing() && waiting) { return ReceiveResult::Stale; }
        if (final && finalRevision > finalRevision_) {
            finalCommandId_[0] = finalCommandType_[0] = 0;
            finalCelebrationStarted_ = false;
        }
        strcpy(syncId_, obj["id"]);
        strcpy(syncPhase_, obj["phase"]);
        strcpy(syncMode_, obj["mode"]);
        syncRevision_ = rev;
        syncFinalRevision_ = finalRevision;
        assignmentConfirmed_ = rev != 0;
        if (final) {
            finalRevision_ = finalRevision;
            finalMode_ = finalOrient ? FinalMode::Orient : finalValidated ? FinalMode::Validated :
                         finalWhite ? FinalMode::White : FinalMode::Tree;
            finalLocalLocked_ = finalValidated || finalWhite || finalTree;
            if (finalTree || finalValidated || finalWhite || finalOrient) {
                state_ = SessionState::WaitingForNextChallenge;
            }
        } else if (finalMode_ != FinalMode::None) {
            finalMode_ = FinalMode::None;
            finalRevision_ = syncFinalRevision_ = 0;
            finalLocalLocked_ = false;
            finalCommandId_[0] = finalCommandType_[0] = 0;
        }
        if (equal(eventType_, "SYNC_REQUEST")) { eventType_[0] = 0; eventFailed_ = false; }
        if (final) {}
        else if (wordWait) { completeTeam(); }
        else if (sequenceWait) { teamCompleted_ = false; state_ = SessionState::Assigned; }
        else if (waiting && teamCompleted_) { teamCompleted_ = false; state_ = rev ? SessionState::Assigned : SessionState::Waiting; }
        else if (teamCompleted_) {}
        else if (!playing()) { state_ = waiting ? (rev ? SessionState::Assigned : SessionState::Waiting) :
                                                  ball ? SessionState::Ball : SessionState::Clues; }
        else if (clues) { state_ = SessionState::Clues; }
        return ReceiveResult::Accepted;
    }
    return ReceiveResult::Invalid;
}

bool Session::outgoing(uint32_t now, uint32_t random, char output[RadioLimit + 1], size_t &length) {
    length = 0;
    if (endSends_ < 6 && due(now, endDue_) && endSequence_) {
        StaticJsonDocument<512> ack;
        ack["v"] = 1; ack["t"] = "SESSION_END_ACK"; ack["s"] = ended_.session;
        ack["h"] = hardware_; ack["b"] = boot_; ack["q"] = endSequence_; ack["id"] = ended_.operation;
        ++endSends_;
        endDue_ = now + jitter(5000, random);
        length = serializeJson(ack, output, RadioLimit + 1);
        return true;
    }
    if (!*session_ || !*hardware_ || !*boot_) { return false; }
    if (registered_ && raceAckSequence_ && raceAckSends_ < 6 && due(now, raceAckDue_)) {
        StaticJsonDocument<1024> command;
        deserializeJson(command, static_cast<const char *>(race_.frame));
        StaticJsonDocument<512> ack;
        ack["v"] = 2; ack["t"] = "RACE_ACK"; ack["s"] = session_;
        ack["h"] = hardware_; ack["b"] = boot_; ack["q"] = raceAckSequence_;
        ack["id"] = command["id"]; ack["n"] = race_.sequence;
        static const uint32_t delays[] = {150, 300, 600, 1200, 2000};
        raceAckDue_ = now + jitter(delays[raceAckSends_ < 5 ? raceAckSends_ : 4], random);
        ++raceAckSends_;
        length = serializeJson(ack, output, RadioLimit + 1);
        return true;
    }
    if (checkNeeded_ && due(now, checkDue_)) {
        StaticJsonDocument<512> check;
        check["v"] = 1; check["t"] = "SYNC_REQUEST"; check["s"] = session_;
        check["h"] = hardware_; check["b"] = boot_; check["q"] = nextSequence(); check["rev"] = revision();
        checkDue_ = now + jitter(15000, random);
        length = serializeJson(check, output, RadioLimit + 1);
        return true;
    }
    if (checkNeeded_) { return false; }
    if (registered_ && eventFailed_ && due(now, recoveryDue_)) {
        recoveryDue_ = now + jitter(15000, random);
        if (*eventType_) { retryEvent(now); }
        else { syncNeeded_ = true; }
    }
    StaticJsonDocument<512> doc;
    doc["v"] = 1;
    uint32_t q = 0;
    if (!registered_) {
        if (!due(now, helloDue_)) { return false; }
        doc["t"] = "HELLO";
        q = helloSequence_;
        ++helloAttempts_;
        helloDue_ = now + jitter(helloAttempts_ < 5 ? 2000 : 15000, random);
        doc["fw"] = "1.1.0-activation";
    } else if (syncNeeded_ && (!*eventType_ || equal(eventType_, "SYNC_REQUEST"))) {
        recoveryDue_ = now + jitter(15000, random);
        doc["t"] = "SYNC_REQUEST";
        syncNeeded_ = false;
        if (equal(eventType_, "SYNC_REQUEST")) { retryEvent(now); }
        else { queueEvent("SYNC_REQUEST", now); }
        q = eventSequence_;
        eventSends_ = 1;
        eventDue_ = now + jitter(150, random);
    } else if (*eventType_ && eventSends_ < 6 && due(now, eventDue_)) {
        doc["t"] = eventType_;
        q = eventSequence_;
        static const uint32_t delays[] = {150, 300, 600, 1200, 2000};
        static const uint32_t broadcastDelays[] = {5000, 10000, 15000, 20000, 20000};
        const auto &retryDelays = equal(eventType_, "GAME_START_ACK") ? broadcastDelays : delays;
        eventDue_ = now + jitter(retryDelays[eventSends_ < 5 ? eventSends_ : 4], random);
        ++eventSends_;
    } else {
        if (*eventType_ && eventSends_ >= 6 && due(now, eventDue_)) { eventFailed_ = true; }
        if (!due(now, presenceDue_)) { return false; }
        doc["t"] = "PRESENCE";
        q = nextSequence();
        presenceDue_ = now + jitter(5000, random);
    }
    if (!q) { return false; }
    doc["s"] = session_;
    doc["h"] = hardware_;
    doc["b"] = boot_;
    doc["q"] = q;
    if (registered_ && !equal(doc["t"], "PRESENCE")) { doc["rev"] = revision(); }
    if (registered_ && equal(doc["t"], "CELEBRATE_ACK")) { doc["id"] = celebration_.operation; }
    if (registered_ && equal(doc["t"], "ORIENTATION_LOCKED")) { doc["final_rev"] = finalRevision_; }
    if (doc.overflowed() || measureJson(doc) > RadioLimit) { eventFailed_ = true; return false; }
    length = serializeJson(doc, output, RadioLimit + 1);
    return length != 0;
}

bool Session::finalLock(uint32_t now) {
    if (finalMode_ != FinalMode::Orient || finalLocalLocked_ || !assignmentConfirmed_ ||
        !registered_ || !equal(syncPhase_, "FINAL") || !finalRevision_) { return false; }
    finalLocalLocked_ = true;
    finalCelebrationStarted_ = true;
    finalMode_ = FinalMode::LocalLocked;
    celebrationStartedAt_ = now;
    state_ = SessionState::WaitingForNextChallenge;
    queueEvent("ORIENTATION_LOCKED", now);
    return true;
}

bool Session::shake(char output[RadioLimit + 1], size_t &length) {
    length = 0;
    if (!raceActive_ || !registered_ || !assignmentConfirmed_ ||
        !equal(session_, assignment_.session) || !equal(race_.session, session_) ||
        assignment_.symbol < 1 || assignment_.symbol > 7 || !*hardware_ || !*boot_) {
        return false;
    }
    StaticJsonDocument<512> activation;
    if (deserializeJson(activation, static_cast<const char *>(race_.frame)) || activation.size() != 9 ||
        !equal(activation["t"], "RACE_SET") || !activation["on"].as<bool>() ||
        !equal(activation["s"], session_) || !equal(activation["to"], hardware_) ||
        !integer(activation["rev"], 1, 2147483647) ||
        activation["rev"].as<uint32_t>() != revision() ||
        !integer(activation["n"], 1, 2147483647) ||
        activation["n"].as<uint32_t>() != race_.sequence || !hex(activation["d"], 16)) {
        return false;
    }
    const uint32_t q = nextSequence();
    if (!q) { return false; }
    StaticJsonDocument<512> doc;
    doc["v"] = 2;
    doc["t"] = "SHAKE";
    doc["s"] = session_;
    doc["d"] = activation["d"];
    doc["h"] = hardware_;
    doc["b"] = boot_;
    doc["q"] = q;
    doc["n"] = race_.sequence;
    if (doc.overflowed() || measureJson(doc) > RadioLimit) { return false; }
    length = serializeJson(doc, output, RadioLimit + 1);
    return length != 0;
}

bool Session::linkLost(uint32_t now) const {
    return !*session_ || now - beaconAt_ > 6000 || eventFailed_;
}

bool Session::lossFlash(uint32_t now) const {
    const uint32_t beat = now % 2000;
    return linkLost(now) && (beat < 120 || (beat >= 240 && beat < 360));
}

void Session::renderWaiting(uint32_t now, uint32_t pixels[64]) const {
    memset(pixels, 0, 64 * sizeof(uint32_t));
    if (state_ == SessionState::Discovering) {
        const unsigned head = (now / 140) % 28;
        const unsigned x = head < 8 ? head : head < 15 ? 7 : head < 22 ? 21 - head : 0;
        const unsigned y = head < 8 ? 0 : head < 15 ? head - 7 : head < 22 ? 7 : 28 - head;
        pixels[y * 8 + x] = 0x002060;
    } else if (state_ == SessionState::WaitingForNextChallenge) {
        // Small team-colored tree with a slow, dim pulse; link loss only flags a corner.
        static const uint8_t tree[8] = {0x18, 0x3C, 0x7E, 0x3C, 0x7E, 0xFF, 0x18, 0x18};
        const uint32_t phase = now % 2400;
        const uint32_t level = 48 + (phase < 1200 ? phase : 2400 - phase) * 80 / 1200;
        const uint32_t color = assignment_.color;
        for (unsigned y = 0; y < 8; ++y) {
            const uint32_t scale = y >= 6 ? level / 2 : level;
            const uint32_t pixel = ((((color >> 16) & 255) * scale / 255) << 16) |
                                   ((((color >> 8) & 255) * scale / 255) << 8) |
                                   ((color & 255) * scale / 255);
            for (unsigned x = 0; x < 8; ++x) {
                if (tree[y] & (0x80 >> x)) { pixels[y * 8 + x] = pixel; }
            }
        }
        if (lossFlash(now)) { pixels[63] = 0x800000; }
    } else if (linkLost(now)) {
        if (lossFlash(now)) { pixels[27] = pixels[36] = 0x800000; }
    } else if (!registered_) {
        pixels[(now / 350) % 2 ? 28 : 27] = 0x004040;
    } else {
        const uint32_t pulse = (now % 1600 < 800 ? now % 800 : 800 - now % 800) / 16 + 12;
        if (revision()) {
            const unsigned check[] = {25, 34, 43, 36, 29, 22};
            for (unsigned pixel : check) { pixels[pixel] = assignmentConfirmed_ ? 0x004000 : 0x004040; }
        } else { pixels[27] = pulse << 8; }
    }
}
}
