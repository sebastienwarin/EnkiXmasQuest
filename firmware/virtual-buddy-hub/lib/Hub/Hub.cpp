#include "Hub.h"
#include <ArduinoJson.h>
#include <new>
#include <stdio.h>
#include <string.h>

namespace virtualhub {
namespace {
bool equal(const char *a, const char *b) { return a && b && strcmp(a, b) == 0; }
bool due(uint32_t now, uint32_t deadline) { return int32_t(now - deadline) >= 0; }
void skipWhitespace(const char *&text) {
    while (*text == ' ' || *text == '\t') { ++text; }
}
bool readToken(const char *&text, char *output, size_t capacity) {
    skipWhitespace(text);
    if (!*text) { return false; }
    const char *end = text;
    while (*end && *end != ' ' && *end != '\t') { ++end; }
    const size_t length = size_t(end - text);
    if (length >= capacity) { return false; }
    memcpy(output, text, length);
    output[length] = 0;
    text = end;
    return true;
}
uint8_t symbolId(const char *name) {
    static const char *const names[] = {
        "rond", "carre", "triangle", "croix", "trait", "coeur", "etoile"
    };
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); ++i) {
        size_t j = 0;
        while (name[j] && names[i][j]) {
            const char ch = name[j] >= 'A' && name[j] <= 'Z' ? char(name[j] - 'A' + 'a') : name[j];
            if (ch != names[i][j]) { break; }
            ++j;
        }
        if (!name[j] && !names[i][j]) { return uint8_t(i + 1); }
    }
    return 0;
}
}

Hub *Hub::active_ = nullptr;

FrameKind frameKind(const char *type) {
    for (size_t i = 0; i < FrameKindCount; ++i) {
        if (equal(type, frameName(FrameKind(i)))) { return FrameKind(i); }
    }
    return FrameKind::Count;
}

const char *frameName(FrameKind kind) {
    static const char *const names[] = {"HELLO", "SYNC_REQUEST", "ASSIGN_ACK", "GAME_START_ACK",
        "CELEBRATE_ACK", "RACE_ACK", "SESSION_END_ACK", "PRESENCE", "SHAKE", "ORIENTATION_LOCKED"};
    return size_t(kind) < FrameKindCount ? names[size_t(kind)] : "UNKNOWN";
}

void Latency::observe(uint32_t elapsed) {
    static const uint32_t limits[] = {50, 250, 1000, 3000, 10000, 30000};
    size_t i = 0;
    while (i < 6 && elapsed > limits[i]) { ++i; }
    ++buckets[i];
    ++count;
    if (elapsed > maximumMs) { maximumMs = elapsed; }
}

bool validStored(const Stored &record, size_t length, const char *hardware) {
    const auto &d = record.value;
    return length == sizeof(record) && record.schema == 1 && !record.hardware[16] &&
        hardware && equal(hardware, record.hardware) &&
        !d.assignment.session[36] && !d.assignment.operation[36] &&
        !d.assignment.team[8] && !d.assignment.direction[5] &&
        !d.reboot.session[36] && !d.reboot.operation[36] &&
        !d.ended.session[36] && !d.ended.operation[36] &&
        !d.celebration.session[36] && !d.celebration.operation[36] &&
        !d.race.session[36] && !d.race.frame[quest::RadioLimit];
}

void hardwareId(const uint8_t mac[6], size_t index, char output[17]) {
    if (index >= FutureLimit) { output[0] = 0; return; }
    snprintf(output, 17, "ff%02x%02x%02x%02x%02x%02x%02x",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], unsigned(index + 1));
}

ConsoleCommand parseCommand(const char *line) {
    ConsoleCommand result;
    if (!line) { return result; }
    char name[16];
    if (!readToken(line, name, sizeof(name))) { return result; }
    if (equal(name, "help")) { result.type = Command::Help; }
    else if (equal(name, "status")) { result.type = Command::Status; }
    else if (equal(name, "list")) { result.type = Command::List; }
    else if (equal(name, "enable")) { result.type = Command::Enable; }
    else if (equal(name, "reboot")) { result.type = Command::Reboot; }
    else if (equal(name, "shake")) { result.type = Command::Shake; }
    else if (equal(name, "race")) { result.type = Command::Race; }
    else if (equal(name, "final")) { result.type = Command::Final; }
    else if (equal(name, "shake-symbol")) { result.type = Command::ShakeSymbol; }
    else if (equal(name, "duel")) { result.type = Command::SelectDuel; }
    else if (strlen(name) == 2 && (name[0] == 'a' || name[0] == 'b') &&
             name[1] >= '0' && name[1] <= '9') {
        if (name[1] < '1' || name[1] > '7') {
            result.type = Command::InvalidArgument;
            return result;
        }
        result.type = Command::QuickShake;
        result.side = name[0];
        result.symbol = uint8_t(name[1] - '0');
        skipWhitespace(line);
        if (*line) { result.type = Command::InvalidArgument; }
        return result;
    } else { return result; }

    if (result.type == Command::ShakeSymbol || result.type == Command::SelectDuel) {
        char first[16], second[16];
        if (!readToken(line, first, sizeof(first)) || !readToken(line, second, sizeof(second))) {
            result.type = Command::InvalidArgument;
            return result;
        }
        skipWhitespace(line);
        if (*line || strlen(first) > 8 || strlen(second) > 8) {
            result.type = Command::InvalidArgument;
            return result;
        }
        strcpy(result.team, first);
        if (result.type == Command::ShakeSymbol) { result.symbol = symbolId(second); }
        else { strcpy(result.secondTeam, second); }
        return result;
    }

    skipWhitespace(line);
    if (result.type != Command::Enable && result.type != Command::Reboot &&
        result.type != Command::Final &&
        result.type != Command::Shake && result.type != Command::List) {
        if (*line) { result.type = Command::InvalidArgument; }
        return result;
    }
    if (result.type == Command::List && !*line) { return result; }
    if (*line < '0' || *line > '9') { result.type = Command::InvalidArgument; return result; }
    while (*line >= '0' && *line <= '9') {
        const size_t digit = size_t(*line++ - '0');
        if (result.argument > (SIZE_MAX - digit) / 10) {
            result.type = Command::InvalidArgument;
            return result;
        }
        result.argument = result.argument * 10 + digit;
    }
    skipWhitespace(line);
    if (result.type == Command::List) {
        if (!result.argument || *line < '0' || *line > '9') {
            result.type = Command::InvalidArgument; return result;
        }
        while (*line >= '0' && *line <= '9') {
            const size_t digit = size_t(*line++ - '0');
            if (result.last > (SIZE_MAX - digit) / 10) {
                result.type = Command::InvalidArgument; return result;
            }
            result.last = result.last * 10 + digit;
        }
        skipWhitespace(line);
        if (result.last < result.argument) { result.type = Command::InvalidArgument; }
    }
    if (*line) { result.type = Command::InvalidArgument; }
    return result;
}

Slot::Slot(const char *h, const char *b, uint8_t channel)
    : core(h, b, channel, nullptr) {
    strcpy(hardware, h);
    strcpy(boot, b);
}

Hub::Hub(const uint8_t mac[6], uint64_t seed, uint8_t channel, Store &store)
    : bootSeed_(seed), channel_(channel), store_(store) {
    memcpy(mac_, mac, sizeof(mac_));
}

bool Hub::construct(size_t index, std::unique_ptr<Slot> &output) {
    if (boots_ >= UINT64_MAX - bootSeed_) { lastError_ = OperationError::BootExhausted; return false; }
    char h[17], b[17];
    hardwareId(mac_, index, h);
    snprintf(b, sizeof(b), "%016llx", static_cast<unsigned long long>(bootSeed_ + ++boots_));
    std::unique_ptr<Slot> candidate(new (std::nothrow) Slot(h, b, channel_));
    if (!candidate) { lastError_ = OperationError::OutOfMemory; return false; }
    candidate->core = quest::Session(h, b, channel_, saveAssignment, saveReboot, saveEnd,
                                    saveCelebration, saveRace);
    Durable durable;
    const auto loaded = store_.load(index, h, durable);
    if (loaded == LoadResult::Error) {
        ++metrics_.storageErrors;
        lastError_ = OperationError::StorageFailure;
        return false;
    }
    if (loaded == LoadResult::Loaded) {
        candidate->durableStored = true;
        const auto &d = durable;
        const auto &a = d.assignment;
        const bool hasAssignment = a.revision || *a.session || *a.operation || *a.team ||
            a.color || a.position || a.size || a.symbol || a.letter || *a.direction;
        if ((hasAssignment && !candidate->core.restore(a)) ||
            ((d.reboot.sequence || *d.reboot.session || *d.reboot.operation) && !candidate->core.restoreReboot(d.reboot)) ||
            ((*d.ended.session || *d.ended.operation) && !candidate->core.restoreEnd(d.ended)) ||
            ((*d.celebration.session || *d.celebration.operation) && !candidate->core.restoreCelebration(d.celebration)) ||
            ((d.race.sequence || *d.race.session || *d.race.frame) && !candidate->core.restoreRace(d.race))) {
            ++metrics_.storageErrors;
            lastError_ = OperationError::StorageFailure;
            return false;
        }
        if (!store_.commitLoaded(index, h, d)) {
            ++metrics_.storageErrors;
            lastError_ = OperationError::StorageFailure;
            return false;
        }
    }
    output = std::move(candidate);
    return true;
}

bool Hub::enable(size_t count) {
    lastError_ = OperationError::None;
    if (!supportedCount(count)) { lastError_ = OperationError::InvalidArgument; return false; }
    if (count_) {
        if (count != count_) { lastError_ = OperationError::CountLocked; return false; }
        return true;
    }
    lastError_ = store_.prepare(count);
    if (lastError_ != OperationError::None) {
        if (lastError_ == OperationError::StorageFailure) { ++metrics_.storageErrors; }
        return false;
    }
    for (size_t i = 0; i < count; ++i) {
        if (!construct(i, slots_[i])) {
            for (auto &slot : slots_) { slot.reset(); }
            return false;
        }
    }
    lastError_ = store_.prepare(0);
    if (lastError_ != OperationError::None) {
        if (lastError_ == OperationError::StorageFailure) { ++metrics_.storageErrors; }
        for (auto &slot : slots_) { slot.reset(); }
        return false;
    }
    count_ = count;
    return true;
}

void Hub::cancel(Slot &slot, bool cancelShake) {
    if (slot.length) {
        if (slot.pendingKind != FrameKind::Count) { ++metrics_.traffic[size_t(slot.pendingKind)].canceled; }
        slot.length = 0;
        --metrics_.txSize;
        ++metrics_.canceled;
    }
    if (cancelShake && slot.shakeLength) {
        ++metrics_.traffic[size_t(FrameKind::Shake)].canceled;
        slot.shakeLength = 0;
        --metrics_.shakeSize;
        ++slot.counters.shakeCanceled;
        ++metrics_.canceled;
    }
}

bool Hub::reboot(size_t index) {
    lastError_ = OperationError::None;
    if (index >= count_) { lastError_ = OperationError::InvalidArgument; return false; }
    lastError_ = store_.prepare(0);
    if (lastError_ != OperationError::None) {
        if (lastError_ == OperationError::StorageFailure) { ++metrics_.storageErrors; }
        return false;
    }
    std::unique_ptr<Slot> replacement;
    if (!construct(index, replacement)) { return false; }
    cancel(*slots_[index]);
    slots_[index] = std::move(replacement);
    return true;
}

ShakeResult Hub::requestShake(size_t index, uint32_t now, bool radioAvailable) {
    if (index >= count_) { return ShakeResult::InvalidIndex; }
    auto &slot = *slots_[index];
    ++slot.counters.shakeRequested;
    const auto refuse = [&slot](ShakeResult result, ShakeRefusal reason) {
        ++slot.counters.shakeRefused;
        slot.lastShakeRefusal = reason;
        return result;
    };
    if (!radioAvailable) { return refuse(ShakeResult::RadioFailure, ShakeRefusal::RadioFailure); }
    if (!slot.assigned || !slot.core.registered() || !slot.core.raceActive()) {
        return refuse(ShakeResult::NotActive, ShakeRefusal::NotActive);
    }
    if (slot.shakeLength || metrics_.shakeSize >= ShakeCapacity) {
        return refuse(ShakeResult::TxBusy, ShakeRefusal::TxBusy);
    }
    if (slot.shakeCooldownSet && now - slot.lastShakeAt < ShakeCooldownMs) {
        return refuse(ShakeResult::Cooldown, ShakeRefusal::Cooldown);
    }
    char frame[quest::RadioLimit + 1];
    size_t length = 0;
    if (!slot.core.shake(frame, length)) {
        return refuse(ShakeResult::NotActive, ShakeRefusal::NotActive);
    }
    if (!length || length >= ShakeFrameCapacity) {
        ++slot.counters.shakeErrors;
        return refuse(ShakeResult::TxBusy, ShakeRefusal::TxBusy);
    }
    bool used[ShakeCapacity] = {};
    for (size_t i = 0; i < count_; ++i) {
        if (slots_[i]->shakeLength) { used[slots_[i]->shakeBuffer] = true; }
    }
    size_t buffer = 0;
    while (used[buffer]) { ++buffer; }
    slot.shakeBuffer = uint8_t(buffer);
    memcpy(shakeBuffers_[buffer], frame, length + 1);
    slot.shakeLength = length;
    slot.shakeAt = now;
    slot.lastShakeAt = now;
    slot.shakeCooldownSet = true;
    slot.lastShakeRefusal = ShakeRefusal::None;
    if (++metrics_.shakeSize > metrics_.shakePeak) { metrics_.shakePeak = metrics_.shakeSize; }
    ++metrics_.traffic[size_t(FrameKind::Shake)].generated;
    return ShakeResult::Queued;
}

FinalQueueResult Hub::simulateFinal(size_t requested, uint32_t now, size_t selected[PrototypeLimit],
                                   size_t &selectedCount, size_t &available) {
    selectedCount = 0;
    available = 0;
    if (!requested || requested > PrototypeLimit) { return FinalQueueResult::InvalidCount; }
    for (size_t i = 0; i < count_; ++i) {
        const auto &slot = *slots_[i];
        const auto &assignment = slot.core.assignment();
        if (!slot.assigned || !slot.core.registered() ||
            slot.core.finalMode() != quest::FinalMode::Orient || slot.core.finalLockedLocally() ||
            slot.core.finalConfirmed() || !*assignment.session ||
            strcmp(assignment.session, slot.core.sessionId()) != 0) { continue; }
        bool duplicate = false;
        for (size_t j = 0; j < selectedCount; ++j) {
            if (strcmp(slots_[selected[j]]->hardware, slot.hardware) == 0) { duplicate = true; break; }
        }
        if (duplicate) { continue; }
        ++available;
        if (selectedCount < requested) { selected[selectedCount++] = i; }
    }
    if (available < requested) { selectedCount = 0; return FinalQueueResult::Insufficient; }
    for (size_t j = 0; j < selectedCount; ++j) {
        active_ = this;
        activeIndex_ = selected[j];
        const bool queued = slots_[selected[j]]->core.finalLock(now);
        active_ = nullptr;
        if (!queued) { return FinalQueueResult::InternalError; }
        ++metrics_.traffic[size_t(FrameKind::OrientationLocked)].generated;
    }
    return FinalQueueResult::Queued;
}

size_t Hub::finalConfirmedCount() const {
    size_t confirmed = 0;
    for (size_t i = 0; i < count_; ++i) {
        const auto &slot = *slots_[i];
        if (slot.assigned && slot.core.finalConfirmed()) { ++confirmed; }
    }
    return confirmed;
}

DuelSelectionResult Hub::activeDuel(char session[37], char duelId[17]) const {
    session[0] = 0;
    duelId[0] = 0;
    bool found = false;
    for (size_t i = 0; i < count_; ++i) {
        const auto &slot = *slots_[i];
        const auto &assignment = slot.core.assignment();
        if (!slot.assigned || !slot.core.registered() || !slot.core.raceActive() ||
            !*assignment.session || !equal(assignment.session, slot.core.sessionId())) { continue; }
        if (!*slot.raceDuelId) { return DuelSelectionResult::Ambiguous; }
        if (!found) {
            strcpy(session, assignment.session);
            strcpy(duelId, slot.raceDuelId);
            found = true;
        } else if (!equal(session, assignment.session) || !equal(duelId, slot.raceDuelId)) {
            return DuelSelectionResult::Ambiguous;
        }
    }
    return found ? DuelSelectionResult::Selected : DuelSelectionResult::NotActive;
}

DuelSelectionResult Hub::selectDuelTeams(const char *teamA, const char *teamB, char duelId[17]) {
    if (!teamA || !teamA[0] || strlen(teamA) >= sizeof(selectedTeams_[0]) ||
        !teamB || !teamB[0] || strlen(teamB) >= sizeof(selectedTeams_[1]) ||
        equal(teamA, teamB)) { return DuelSelectionResult::Invalid; }
    char session[37];
    const auto result = activeDuel(session, duelId);
    if (result != DuelSelectionResult::Selected) { return result; }
    strcpy(selectedSession_, session);
    strcpy(selectedDuelId_, duelId);
    strcpy(selectedTeams_[0], teamA);
    strcpy(selectedTeams_[1], teamB);
    return DuelSelectionResult::Selected;
}

DuelSelectionResult Hub::selectedDuelTeam(char side, char team[9]) const {
    char session[37], duelId[17];
    if (side != 'a' && side != 'b') { return DuelSelectionResult::MappingRequired; }
    const auto context = activeDuel(session, duelId);
    if (context != DuelSelectionResult::Selected) { return context; }
    if (!equal(session, selectedSession_) || !equal(duelId, selectedDuelId_) ||
        !*selectedTeams_[0] || !*selectedTeams_[1]) { return DuelSelectionResult::MappingRequired; }
    strcpy(team, selectedTeams_[side == 'a' ? 0 : 1]);
    return DuelSelectionResult::Selected;
}

TeamSymbolResult Hub::findTeamSymbol(const char *team, uint8_t symbol, size_t &index) const {
    bool teamFound = false;
    bool matchFound = false;
    char session[37] = {};
    for (size_t i = 0; i < count_; ++i) {
        const auto &slot = *slots_[i];
        if (!slot.core.registered() || !*slot.core.sessionId()) { continue; }
        if (!*session) { strcpy(session, slot.core.sessionId()); }
        else if (!equal(session, slot.core.sessionId())) { return TeamSymbolResult::AmbiguousMatch; }
    }
    if (!*session) { return TeamSymbolResult::UnknownTeam; }
    for (size_t i = 0; i < count_; ++i) {
        const auto &slot = *slots_[i];
        const auto &assignment = slot.core.assignment();
        if (!*assignment.session || !equal(assignment.session, session) ||
            !equal(assignment.team, team)) { continue; }
        teamFound = true;
        if (assignment.symbol != symbol) { continue; }
        if (matchFound) { return TeamSymbolResult::AmbiguousMatch; }
        index = i;
        matchFound = true;
    }
    if (!teamFound) { return TeamSymbolResult::UnknownTeam; }
    return matchFound ? TeamSymbolResult::Found : TeamSymbolResult::NoMatch;
}

void Hub::radioSubmission(size_t index, bool accepted) {
    if (index >= count_) { return; }
    auto &counters = slots_[index]->counters;
    if (accepted) { ++counters.shakeSubmitted; }
    else { ++counters.shakeErrors; }
}

void Hub::radioCompletionFailure(size_t index) {
    if (index < count_) { ++slots_[index]->counters.shakeErrors; }
}

void Hub::driverSubmission(bool accepted) {
    if (lastTakenKind_ == FrameKind::Count) { return; }
    auto &traffic = metrics_.traffic[size_t(lastTakenKind_)];
    if (accepted) { ++traffic.driverAccepted; traffic.bytesAccepted += uint32_t(lastTakenLength_); }
    else { ++traffic.driverRejected; }
    lastTakenKind_ = FrameKind::Count;
}

bool Hub::persist(const Durable &value) {
    auto &slot = *slots_[activeIndex_];
    if (!store_.save(activeIndex_, slot.hardware, value)) { return false; }
    slot.storageFailed = false;
    slot.durableStored = true;
    ++slot.counters.writes;
    return true;
}

bool Hub::snapshot(Durable &value) {
    const auto &slot = *slots_[activeIndex_];
    const auto loaded = store_.load(activeIndex_, slot.hardware, value);
    return loaded == LoadResult::Loaded || (loaded == LoadResult::Empty && !slot.durableStored);
}

bool Hub::saveAssignment(const quest::Assignment &value) {
    if (!active_) { return false; }
    Durable d;
    if (!active_->snapshot(d)) { return false; }
    d.assignment = value;
    return active_->persist(d);
}
bool Hub::saveReboot(const quest::RebootOperation &value) {
    if (!active_) { return false; }
    Durable d;
    if (!active_->snapshot(d)) { return false; }
    d.reboot = value;
    return active_->persist(d);
}
bool Hub::saveEnd(const quest::SessionEnd &value) {
    if (!active_) { return false; }
    Durable d;
    if (!active_->snapshot(d)) { return false; }
    d.ended = value;
    d.assignment = quest::Assignment();
    d.celebration = quest::Celebration();
    d.race = quest::RaceContext();
    return active_->persist(d);
}
bool Hub::saveCelebration(const quest::Celebration &value) {
    if (!active_) { return false; }
    Durable d;
    if (!active_->snapshot(d)) { return false; }
    d.celebration = value;
    return active_->persist(d);
}
bool Hub::saveRace(const quest::RaceContext &value) {
    if (!active_) { return false; }
    Durable d;
    if (!active_->snapshot(d)) { return false; }
    d.race = value;
    return active_->persist(d);
}

bool Hub::receive(const Datagram &packet, uint32_t now, uint32_t random) {
    if (!count_) { return false; }
    if (gatewayKnown_ && memcmp(gateway_, packet.source, 6)) {
        ++metrics_.foreignSource;
        return false;
    }
    if (!packet.length || packet.length > quest::RadioLimit) { ++metrics_.invalid; return false; }
    StaticJsonDocument<1024> doc;
    if (deserializeJson(doc, packet.bytes, packet.length) || !doc.is<JsonObject>()) {
        ++metrics_.invalid;
        return false;
    }
    const char *type = doc["t"];
    const bool beacon = equal(type, "BEACON");
    // Only a strictly validated BEACON can bind the source; Session owns full validation.
    if (!gatewayKnown_ && !beacon) { ++metrics_.invalid; return false; }
    const char *target = equal(type, "EVENT_ACK") ? doc["h"] : doc["to"];
    bool accepted = false;
    for (size_t i = 0; i < count_; ++i) {
        auto &slot = *slots_[i];
        if (!beacon && !equal(target, "*") && !equal(target, slot.hardware)) { continue; }
        active_ = this;
        activeIndex_ = i;
        char previousSession[37];
        strcpy(previousSession, slot.core.sessionId());
        const auto result = slot.core.receive(packet.bytes, packet.length, now, random + uint32_t(i) * 997);
        active_ = nullptr;
        if (result == quest::ReceiveResult::Accepted || result == quest::ReceiveResult::Duplicate) {
            if (!equal(previousSession, slot.core.sessionId()) || equal(type, "SESSION_END") ||
                (equal(type, "ASSIGN") && result == quest::ReceiveResult::Accepted)) {
                slot.raceDuelId[0] = 0;
            } else if (equal(type, "RACE_SET")) {
                strcpy(slot.raceDuelId, doc["d"]);
            }
            accepted = true;
            if (beacon && !gatewayKnown_) {
                memcpy(gateway_, packet.source, 6);
                gatewayKnown_ = true;
            }
            if (beacon && !slot.discovered) { slot.discovered = true; slot.discoveredAt = now; }
            if (!beacon) {
                const bool eventAck = equal(type, "EVENT_ACK");
                const bool invalidatesPending = eventAck
                    ? slot.length && slot.pendingSequence == doc["q"].as<uint32_t>()
                    : result == quest::ReceiveResult::Accepted;
                if (invalidatesPending) { cancel(slot, !eventAck); }
                else if (slot.length && (eventAck || equal(type, "HELLO_ACK"))) {
                    ++metrics_.duplicateResponsesKept;
                }
            }
            if (equal(type, "HELLO_ACK")) {
                if (!slot.counters.helloAck) {
                    slot.counters.registrationMs = now - slot.discoveredAt;
                    if (slot.counters.hello) {
                        metrics_.helloReturn.observe(slot.counters.registrationMs - slot.counters.helloFirstMs);
                    }
                }
                ++slot.counters.helloAck;
            }
            if (equal(type, "EVENT_ACK")) {
                ++slot.counters.eventAck;
                if (slot.awaitingEventAck && doc["q"] == slot.eventSequence) {
                    const uint32_t elapsed = now - slot.eventSentAt;
                    if (elapsed > slot.counters.eventAckMaxMs) { slot.counters.eventAckMaxMs = elapsed; }
                    metrics_.eventReturn.observe(elapsed);
                    slot.awaitingEventAck = false;
                    if (slot.assignmentEvent) { slot.assigned = true; }
                }
            } else if (!beacon && !equal(type, "HELLO_ACK") && result == quest::ReceiveResult::Accepted) {
                slot.transitionAt = now;
            }
            if (equal(type, "SESSION_END") && !*slot.core.sessionId()) { slot.assigned = slot.present = false; }
            if (equal(type, "ASSIGN") && result == quest::ReceiveResult::Accepted) { slot.assigned = false; }
            if (equal(type, "SYNC_STATE") && slot.core.assignment().revision &&
                doc["rev"] == slot.core.assignment().revision) { slot.assigned = true; }
        } else {
            ++slot.counters.rejected;
            if (result == quest::ReceiveResult::StorageError) {
                ++metrics_.storageErrors;
                slot.storageFailed = true;
            }
        }
    }
    return accepted;
}

void Hub::poll(uint32_t now, uint32_t random) {
    bool used[TxCapacity] = {};
    for (size_t i = 0; i < count_; ++i) {
        if (slots_[i]->length) { used[slots_[i]->txBuffer] = true; }
    }
    const size_t start = pollCursor_;
    for (size_t n = 0; n < count_; ++n) {
        const size_t i = (start + n) % count_;
        auto &slot = *slots_[i];
        if (slot.rebootFailed) { continue; }
        if (slot.core.rebootDue(now)) {
            if (!reboot(i)) {
                slot.rebootFailed = true;
                cancel(slot);
                ++metrics_.rebootErrors;
            }
            continue;
        }
        slot.core.advance(now);
        if (slot.length) { ++metrics_.backpressurePolls; ++metrics_.pendingBlockedPolls; continue; }
        size_t buffer = 0;
        while (buffer < TxCapacity && used[buffer]) { ++buffer; }
        if (buffer == TxCapacity) { ++metrics_.backpressurePolls; ++metrics_.poolBlockedPolls; continue; }
        char *pending = txBuffers_[buffer];
        size_t length = 0;
        if (!slot.core.outgoing(now, random + uint32_t(i) * 997, pending, length)) { continue; }
        if (!length || length > quest::RadioLimit) { ++metrics_.invalid; continue; }
        StaticJsonDocument<512> doc;
        if (deserializeJson(doc, static_cast<const char *>(pending), length)) { ++metrics_.invalid; continue; }
        const char *type = doc["t"];
        if (equal(type, "HELLO")) {
            doc["fw"] = "virtual-buddy-hub-06.3c.2e";
            if (doc.overflowed() || measureJson(doc) > quest::RadioLimit) { ++metrics_.invalid; continue; }
            length = serializeJson(doc, pending, quest::RadioLimit + 1);
        }
        used[buffer] = true;
        slot.txBuffer = uint8_t(buffer);
        pollCursor_ = (i + 1) % count_;
        slot.priority = !equal(type, "HELLO") && !equal(type, "PRESENCE");
        slot.pendingKind = frameKind(type);
        slot.pendingSequence = doc["q"];
        if (slot.pendingKind != FrameKind::Count) { ++metrics_.traffic[size_t(slot.pendingKind)].generated; }
        slot.length = length;
        slot.pendingAt = now;
        if (++metrics_.txSize > metrics_.txPeak) { metrics_.txPeak = metrics_.txSize; }
    }
}

bool Hub::take(uint32_t now, uint32_t random, char output[quest::RadioLimit + 1], size_t &length) {
    length = 0;
    lastTakenShakeIndex_ = PrototypeLimit;
    lastTakenKind_ = FrameKind::Count;
    for (size_t i = 0; i < count_; ++i) {
        auto &slot = *slots_[i];
        if (slot.shakeLength && now - slot.shakeAt >= ShakeMaxWaitMs) {
            slot.shakeLength = 0;
            --metrics_.shakeSize;
            ++slot.counters.shakeCanceled;
            ++slot.counters.shakeExpired;
            ++metrics_.traffic[size_t(FrameKind::Shake)].canceled;
            ++metrics_.canceled;
        }
    }
    if (!count_ || !gatewayKnown_ || (!metrics_.txSize && !metrics_.shakeSize)) { return false; }
    if (!deadlineSet_) { deadlineSet_ = true; nextTx_ = now + random % 21; }
    if (!due(now, nextTx_)) { ++metrics_.pacedCalls; return false; }
    bool priority = false;
    bool agedNormal = false;
    for (size_t i = 0; i < count_; ++i) {
        priority = priority || (slots_[i]->length && slots_[i]->priority);
        agedNormal = agedNormal || (slots_[i]->length && !slots_[i]->priority &&
                                    now - slots_[i]->pendingAt >= NormalMaxWaitMs) ||
                     (slots_[i]->shakeLength && now - slots_[i]->shakeAt >= NormalMaxWaitMs);
    }
    const bool promote = priority && agedNormal && priorityStreak_ >= TxCapacity;
    const bool urgent = priority && !promote;
    auto &cursor = urgent ? cursor_ : normalCursor_;
    for (size_t n = 0; n < count_; ++n) {
        const size_t i = (cursor + n) % count_;
        auto &slot = *slots_[i];
        if (slot.rebootFailed) { continue; }
        const bool takeRegular = slot.length && slot.priority == urgent;
        const bool takeShake = !urgent && slot.shakeLength;
        if (!takeRegular && !takeShake) { continue; }
        if (takeShake) {
            lastTakenKind_ = FrameKind::Shake;
            length = slot.shakeLength;
            memcpy(output, shakeBuffers_[slot.shakeBuffer], length + 1);
            slot.shakeLength = 0;
            --metrics_.shakeSize;
            lastTakenShakeIndex_ = i;
        } else {
            lastTakenKind_ = slot.pendingKind;
            length = slot.length;
            memcpy(output, txBuffers_[slot.txBuffer], length + 1);
            slot.length = 0;
            --metrics_.txSize;
        }
        cursor = (i + 1) % count_;
        if (urgent) { if (priorityStreak_ < TxCapacity) { ++priorityStreak_; } }
        else { priorityStreak_ = 0; }
        if (promote) { ++metrics_.promoted; }
        const uint32_t wait = now - (takeShake ? slot.shakeAt : slot.pendingAt);
        lastTakenLength_ = length;
        if (lastTakenKind_ != FrameKind::Count) {
            auto &traffic = metrics_.traffic[size_t(lastTakenKind_)];
            ++traffic.dequeued;
            traffic.queueWait.observe(wait);
        }
        if (wait > metrics_.waitMaxMs) { metrics_.waitMaxMs = wait; }
        nextTx_ = now + 30 + random % 21;
        if (!takeShake) {
            StaticJsonDocument<512> doc;
            deserializeJson(doc, static_cast<const char *>(output), length);
            const char *type = doc["t"];
            if (equal(type, "HELLO")) {
                if (!slot.counters.hello) {
                    slot.counters.helloFirstMs = now - slot.discoveredAt;
                    metrics_.helloFirst.observe(slot.counters.helloFirstMs);
                }
                ++slot.counters.hello;
            }
            else if (equal(type, "PRESENCE")) {
                if (slot.counters.presence) {
                    const uint32_t gap = now - slot.counters.presenceAt;
                    if (gap > slot.counters.presenceGapMaxMs) { slot.counters.presenceGapMaxMs = gap; }
                }
                slot.counters.presenceAt = now;
                ++slot.counters.presence; slot.present = true;
            }
            else if (equal(type, "SYNC_REQUEST")) { ++slot.counters.sync; }
            else { ++slot.counters.ack; }
            if (slot.priority) {
                const uint32_t q = doc["q"];
                if (!slot.awaitingEventAck || slot.eventSequence != q) {
                    slot.eventSequence = q;
                    slot.eventSentAt = now;
                    slot.awaitingEventAck = true;
                    slot.assignmentEvent = equal(type, "ASSIGN_ACK");
                }
                if (!equal(type, "SYNC_REQUEST") && slot.eventSentAt == now) {
                    const uint32_t elapsed = now - slot.transitionAt;
                    if (elapsed > slot.counters.ackSubmitMaxMs) { slot.counters.ackSubmitMaxMs = elapsed; }
                }
            }
        }
        return true;
    }
    return false;
}
}
