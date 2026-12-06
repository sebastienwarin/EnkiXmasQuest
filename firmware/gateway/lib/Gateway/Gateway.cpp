#include "Gateway.h"

#include <ArduinoJson.h>
#include <new>
#include <stdio.h>
#include <string.h>

namespace gateway {
namespace {
bool equal(const char *a, const char *b) { return a && b && strcmp(a, b) == 0; }
bool integer(JsonVariantConst v, uint32_t min, uint32_t max) {
    return v.is<uint32_t>() && v.as<uint32_t>() >= min && v.as<uint32_t>() <= max;
}
bool hex(const char *s, size_t length, bool upper = false) {
    if (!s || strlen(s) != length) { return false; }
    for (size_t i = 0; i < length; ++i) {
        if (!((s[i] >= '0' && s[i] <= '9') ||
              (upper ? s[i] >= 'A' && s[i] <= 'F' : s[i] >= 'a' && s[i] <= 'f'))) { return false; }
    }
    return true;
}
bool uuid(const char *s) {
    if (!s || strlen(s) != 36) { return false; }
    for (unsigned i = 0; i < 36; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (s[i] != '-') { return false; }
        } else if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) { return false; }
    }
    return true;
}
bool token(const char *s, size_t limit) {
    if (!s || !*s || strlen(s) > limit) { return false; }
    for (; *s; ++s) {
        if (!((*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') ||
              (*s >= '0' && *s <= '9') || *s == '_' || *s == '-')) { return false; }
    }
    return true;
}
bool flat(JsonObjectConst obj) {
    for (JsonPairConst field : obj) {
        JsonVariantConst v = field.value();
        if (v.is<const char *>()) {
            if (v.as<JsonString>().size() != strlen(v.as<const char *>())) { return false; }
        } else if (!v.is<uint32_t>() && !v.is<bool>()) { return false; }
    }
    return true;
}
bool utf8(const char *bytes, size_t length) {
    for (size_t i = 0; i < length;) {
        const uint8_t first = static_cast<uint8_t>(bytes[i++]);
        if (first < 0x80) { continue; }
        unsigned remaining;
        uint32_t value, minimum;
        if (first >= 0xC2 && first <= 0xDF) { remaining = 1; value = first & 0x1F; minimum = 0x80; }
        else if (first >= 0xE0 && first <= 0xEF) { remaining = 2; value = first & 0x0F; minimum = 0x800; }
        else if (first >= 0xF0 && first <= 0xF4) { remaining = 3; value = first & 7; minimum = 0x10000; }
        else { return false; }
        if (length - i < remaining) { return false; }
        while (remaining--) {
            const uint8_t next = static_cast<uint8_t>(bytes[i++]);
            if ((next & 0xC0) != 0x80) { return false; }
            value = (value << 6) | (next & 0x3F);
        }
        if (value < minimum || value > 0x10FFFF || (value >= 0xD800 && value <= 0xDFFF)) { return false; }
    }
    return true;
}
bool compact(const char *bytes, size_t length, JsonDocument &doc) {
    if (!bytes || !length || memchr(bytes, 0, length) || !utf8(bytes, length) ||
        deserializeJson(doc, bytes, length) || !doc.is<JsonObject>()) { return false; }
    char encoded[LineLimit + 1];
    const size_t size = serializeJson(doc, encoded, sizeof(encoded));
    return size == length && memcmp(encoded, bytes, length) == 0;
}
bool radio(JsonObjectConst obj, bool uplink) {
    if (integer(obj["v"], 2, 2)) {
        if (uplink && equal(obj["t"], "SHAKE")) {
            return flat(obj) && obj.size() == 8 && uuid(obj["s"]) && hex(obj["d"], 16) &&
                hex(obj["h"], 16) && hex(obj["b"], 16) && integer(obj["q"], 1, UINT32_MAX) &&
                integer(obj["n"], 1, 2147483647);
        }
        if (!flat(obj) || !uuid(obj["s"]) || !uuid(obj["id"]) ||
            !integer(obj["n"], 1, 2147483647)) { return false; }
        return uplink ? (equal(obj["t"], "RACE_ACK") && obj.size() == 8 &&
            hex(obj["h"], 16) && hex(obj["b"], 16) && integer(obj["q"], 1, UINT32_MAX)) :
            (equal(obj["t"], "RACE_SET") && obj.size() == 9 && hex(obj["to"], 16) &&
             hex(obj["d"], 16) && integer(obj["rev"], 1, 2147483647) && obj["on"].is<bool>());
    }
    if (!flat(obj) || !integer(obj["v"], 1, 1) || !uuid(obj["s"])) { return false; }
    const char *t = obj["t"];
    if (uplink) {
        if (!hex(obj["h"], 16) || !hex(obj["b"], 16) || !integer(obj["q"], 1, UINT32_MAX)) { return false; }
        if (equal(t, "HELLO")) {
            const char *fw = obj["fw"];
            return obj.size() == 7 && fw && *fw;
        }
        if (equal(t, "PRESENCE")) { return obj.size() == 6; }
        if (equal(t, "SESSION_END_ACK")) { return obj.size() == 7 && uuid(obj["id"]); }
        if (equal(t, "CELEBRATE_ACK")) {
            return obj.size() == 8 && uuid(obj["id"]) &&
                integer(obj["rev"], 1, 2147483647);
        }
        if (equal(t, "ORIENTATION_LOCKED")) {
            return obj.size() == 8 && integer(obj["rev"], 1, 2147483647) &&
                integer(obj["final_rev"], 1, 2147483647);
        }
        return obj.size() == 7 &&
            (equal(t, "ASSIGN_ACK") || equal(t, "GAME_START_ACK") || equal(t, "SYNC_REQUEST")) &&
            integer(obj["rev"], equal(t, "SYNC_REQUEST") ? 0 : 1, 2147483647);
    }
    if (equal(t, "EVENT_ACK")) {
        return obj.size() == 7 && hex(obj["h"], 16) && hex(obj["b"], 16) &&
            integer(obj["q"], 1, UINT32_MAX) && obj["accepted"].is<bool>();
    }
    const bool finalBroadcast = equal(t, "FINAL_ORIENT") || equal(t, "FINAL_GO") || equal(t, "FINAL_TREE");
    if (!uuid(obj["id"]) || !(hex(obj["to"], 16) ||
        ((equal(t, "GAME_START") || equal(t, "BUDDY_REBOOT") || equal(t, "SESSION_END") || finalBroadcast) &&
         equal(obj["to"], "*")))) {
        return false;
    }
    if (equal(t, "HELLO_ACK")) {
        return obj.size() == 8 && hex(obj["b"], 16) && integer(obj["q"], 1, UINT32_MAX) &&
            obj["accepted"].is<bool>();
    }
    if (equal(t, "BUDDY_REBOOT")) { return obj.size() == 6 && integer(obj["n"], 1, 2147483647); }
    if (equal(t, "SESSION_END")) { return obj.size() == 5; }
    if (!integer(obj["rev"], equal(t, "SYNC_STATE") ? 0 : 1, 2147483647)) { return false; }
    if (equal(t, "GAME_START")) { return obj.size() == 6; }
    if (finalBroadcast) {
        return obj.size() == 7 && integer(obj["rev"], 1, 2147483647) &&
            integer(obj["final_rev"], 1, 2147483647);
    }
    if (equal(t, "SYNC_STATE")) {
        if (equal(obj["phase"], "FINAL")) {
            return obj.size() == 9 && integer(obj["rev"], 1, 2147483647) &&
                integer(obj["final_rev"], 1, 2147483647) &&
                (equal(obj["mode"], "ORIENT") || equal(obj["mode"], "VALIDATED") ||
                 equal(obj["mode"], "WHITE") || equal(obj["mode"], "TREE"));
        }
        const bool wait = (equal(obj["phase"], "REGISTRATION") || equal(obj["phase"], "ASSIGNMENT")) &&
            equal(obj["mode"], "WAIT");
        const bool started = equal(obj["phase"], "STARTED") &&
            (equal(obj["mode"], "BALL") || equal(obj["mode"], "CLUES")) && obj["rev"].as<uint32_t>() > 0;
        const bool wordWait = equal(obj["phase"], "WORD") && equal(obj["mode"], "WAIT") &&
            obj["rev"].as<uint32_t>() > 0;
        const bool sequenceWait = equal(obj["phase"], "SEQUENCE") && equal(obj["mode"], "WAIT") &&
            obj["rev"].as<uint32_t>() > 0;
        return obj.size() == 8 && (wait || started || wordWait || sequenceWait);
    }
    if (equal(t, "CELEBRATE")) {
        return obj.size() == 8 && integer(obj["rev"], 1, 2147483647) &&
            hex(obj["color"], 6, true) && !equal(obj["color"], "000000") &&
            integer(obj["duration_ms"], 3000, 5000);
    }
    if (!equal(t, "ASSIGN") || obj.size() != 13 || !token(obj["team"], 8) ||
        !integer(obj["size"], 4, 7) || !integer(obj["pos"], 1, obj["size"].as<uint32_t>()) ||
        !integer(obj["symbol"], 1, 16) || !hex(obj["color"], 6, true) || equal(obj["color"], "000000")) {
        return false;
    }
    const char *letter = obj["letter"];
    return letter && strlen(letter) == 1 && *letter >= 'A' && *letter <= 'Z' &&
        (equal(obj["dir"], "UP") || equal(obj["dir"], "DOWN") ||
         equal(obj["dir"], "LEFT") || equal(obj["dir"], "RIGHT"));
}
bool due(uint32_t now, uint32_t deadline) { return int32_t(now - deadline) >= 0; }
uint64_t fingerprint(const char *bytes) {
    uint64_t value = UINT64_C(14695981039346656037);
    for (; *bytes; ++bytes) { value = (value ^ static_cast<uint8_t>(*bytes)) * UINT64_C(1099511628211); }
    return value;
}
}

Gateway::Gateway(uint8_t channel, const char *boot, RadioSend send, SaveActivationQuota saveQuota)
    : channel_(channel), send_(send), saveQuota_(saveQuota), output_(new (std::nothrow) char[OutputBytes]) {
    if (hex(boot, 16)) { strcpy(boot_, boot); }
}
Gateway::~Gateway() { delete[] output_; }
bool Gateway::restoreActivationQuota(size_t index, const ActivationQuota &quota) {
    if (index >= DeviceLimit || quota.hardware[16] || quota.session[36] || quota.operation[36] ||
        !hex(quota.hardware, 16) || !uuid(quota.session) || !uuid(quota.operation) ||
        quota.revision < 1 || quota.revision > 2147483647 || quota.attempts > 3) { return false; }
    auto &entry = activations_[index];
    entry.used = true; entry.quota = quota;
    strcpy(entry.hardware, quota.hardware); entry.revision = quota.revision;
    entry.attempts = quota.attempts; entry.accepted = quota.accepted;
    return true;
}
void Gateway::emit(const char *bytes, size_t length, bool telemetry) {
    const size_t free = output_ ? OutputBytes - outputUsed_ : 0;
    if (telemetry && (length > LineLimit || length + 1 + CriticalReserve > free)) {
        ++telemetryDropped_;
        return;
    }
    if (length > LineLimit || length + 1 > free) {
        ++outputDropped_; ++errors_;
        if (raceHost_) { ++raceLost_; }
        return;
    }
    size_t index = (outputHead_ + outputUsed_) % OutputBytes;
    for (size_t offset = 0; offset < length; ++offset) {
        output_[index] = bytes[offset];
        index = (index + 1) % OutputBytes;
    }
    output_[index] = '\n';
    outputUsed_ += length + 1;
    if (outputUsed_ > outputPeak_) { outputPeak_ = outputUsed_; }
}
bool Gateway::output(char bytes[LineLimit + 2], size_t &length) {
    if (!outputUsed_) { return false; }
    length = 0;
    while (length < LineLimit + 1 && length < outputUsed_) {
        const char byte = output_[(outputHead_ + length) % OutputBytes];
        bytes[length++] = byte;
        if (byte == '\n') { break; }
    }
    bytes[length] = 0;
    outputHead_ = (outputHead_ + length) % OutputBytes;
    outputUsed_ -= length;
    return true;
}
void Gateway::firmware(const char *version) {
    if (!version || strlen(version) > FirmwareLimit) { return; }
    strcpy(firmware_, version);
}
void Gateway::error(const char *code, const char *id) {
    ++errors_;
    StaticJsonDocument<256> doc;
    doc["v"] = 1; doc["t"] = "TRANSPORT_ERROR"; doc["code"] = code; doc["id"] = id;
    char bytes[256];
    emit(bytes, serializeJson(doc, bytes, sizeof(bytes)));
}
void Gateway::ready() {
    StaticJsonDocument<384> doc;
    doc["v"] = 1; doc["t"] = "GATEWAY_READY"; doc["b"] = boot_; doc["channel"] = channel_;
    doc["radio_ready"] = radioReady_; doc["s"] = *session_ ? session_ : nullptr;
    char bytes[384];
    emit(bytes, serializeJson(doc, bytes, sizeof(bytes)));
}
void Gateway::heartbeat(uint32_t now) {
    StaticJsonDocument<768> doc;
    doc["v"] = 1; doc["t"] = "HEARTBEAT"; doc["b"] = boot_;
    doc["s"] = *session_ ? session_ : nullptr; doc["uptime_ms"] = now;
    doc["rx"] = rx_; doc["tx"] = tx_; doc["duplicates"] = duplicates_; doc["errors"] = errors_;
    doc["rx_dropped"] = rxDropped_; doc["tx_dropped"] = txDropped_; doc["output_dropped"] = outputDropped_;
    doc["telemetry_dropped"] = telemetryDropped_; doc["fw"] = firmware_;
    doc["heap_free"] = heapFree_; doc["heap_min"] = heapMin_;
    doc["out_peak"] = static_cast<uint32_t>(outputPeak_); doc["rxq_peak"] = ingressPeak_;
    char bytes[768];
    emit(bytes, serializeJson(doc, bytes, sizeof(bytes)));
}
void Gateway::begin(bool radioReady, const char *boot) {
    if (boot && hex(boot, 16)) { strcpy(boot_, boot); }
    radioReady_ = radioReady;
    ready();
    if (!radioReady_) { error("RADIO_INIT"); }
    heartbeatDue_ = 2000;
}
void Gateway::dropped(uint32_t count, const char *code, bool raceLoss) {
    rxDropped_ += count;
    if (raceHost_ && raceLoss) { raceLost_ += count; }
    if (count) { error(code); }
}
void Gateway::serialByte(char byte, uint32_t now) {
    if (byte == '\n') {
        if (discarding_) { error("LINE_TOO_LONG"); }
        else {
            if (inputLength_ && input_[inputLength_ - 1] == '\r') { --inputLength_; }
            input_[inputLength_] = 0;
            line(now);
        }
        inputLength_ = 0;
        discarding_ = false;
    } else if (!discarding_) {
        if (inputLength_ == LineLimit) { discarding_ = true; }
        else { input_[inputLength_++] = byte; }
    }
}
void Gateway::result(const char *id, const char *value) {
    StaticJsonDocument<256> doc;
    doc["v"] = 1; doc["t"] = "RADIO_TX_RESULT"; doc["id"] = id; doc["result"] = value;
    char bytes[256];
    emit(bytes, serializeJson(doc, bytes, sizeof(bytes)));
}
void Gateway::remember(const char *id, const char *bytes) {
    if (!id) { return; }
    for (const auto &command : commands_) {
        if (command.used && equal(command.id, id)) { return; }
    }
    auto &command = commands_[nextCommand_++ % HistorySize];
    command.used = true; strcpy(command.id, id); strcpy(command.bytes, bytes);
}
void Gateway::line(uint32_t now) {
    StaticJsonDocument<2048> doc;
    if (!compact(input_, inputLength_, doc)) { error("INVALID_JSON"); return; }
    JsonObjectConst obj = doc.as<JsonObjectConst>();
    for (JsonPairConst field : obj) {
        JsonVariantConst value = field.value();
        if (value.is<const char *>() && value.as<JsonString>().size() != strlen(value.as<const char *>())) {
            error("INVALID_ENVELOPE"); return;
        }
    }
    if (!integer(obj["v"], 1, 2) || !obj["t"].is<const char *>()) { error("INVALID_ENVELOPE"); return; }
    const char *t = obj["t"];
    if (integer(obj["v"], 2, 2)) {
        if (equal(t, "HOST_CAPS") && obj.size() == 2) {
            raceHost_ = true;
            StaticJsonDocument<256> reply;
            reply["v"] = 2; reply["t"] = "GATEWAY_CAPS"; reply["b"] = boot_;
            reply["race"] = 2; reply["ordered_rx"] = true;
            char bytes[256]; emit(bytes, serializeJson(reply, bytes, sizeof(bytes)));
            return;
        }
        if (equal(t, "HOST_CLOCK") && obj.size() == 3 && uuid(obj["id"])) {
            StaticJsonDocument<256> reply;
            reply["v"] = 2; reply["t"] = "CLOCK_REPLY"; reply["id"] = obj["id"];
            reply["gb"] = boot_; reply["ms"] = now;
            char bytes[256]; emit(bytes, serializeJson(reply, bytes, sizeof(bytes)));
            return;
        }
        if (!equal(t, "HOST_RADIO_TX")) { error("INVALID_ENVELOPE"); return; }
    }
    if (equal(t, "HOST_STATUS") && obj["v"] == 1 && obj.size() == 2) { ready(); heartbeat(now); return; }
    if (equal(t, "HOST_DEVICES") && obj.size() == 4 &&
        integer(obj["offset"], 0, DeviceLimit) && integer(obj["limit"], 1, 8)) {
        const uint32_t offset = obj["offset"];
        const uint32_t limit = obj["limit"];
        uint32_t index = 0;
        uint32_t emitted = 0;
        for (const auto &device : devices_) {
            if (!device.used) { continue; }
            if (index++ < offset || emitted == limit) { continue; }
            StaticJsonDocument<384> row;
            row["v"] = 1; row["t"] = "DEVICE_STATUS"; row["h"] = device.hardware;
            row["b"] = device.boot; row["rx"] = device.received; row["duplicates"] = device.duplicates;
            row["last_seen_ms"] = device.seen;
            char bytes[384];
            emit(bytes, serializeJson(row, bytes, sizeof(bytes)));
            ++emitted;
        }
        StaticJsonDocument<256> end;
        end["v"] = 1; end["t"] = "DEVICES_END"; end["offset"] = offset;
        end["next"] = offset + emitted; end["total"] = index;
        char bytes[256];
        emit(bytes, serializeJson(end, bytes, sizeof(bytes)));
        return;
    }
    if (!uuid(obj["id"])) { error("INVALID_ENVELOPE"); return; }
    const char *id = obj["id"];
    if (equal(t, "HOST_SYNC") && obj["v"] == 1) {
        if ((obj.size() != 5 && obj.size() != 6) || !flat(obj) || !uuid(obj["s"]) ||
            (obj.size() == 6 && !uuid(obj["from"])) || !integer(obj["channel"], channel_, channel_)) {
            error("INVALID_SYNC", id); return;
        }
        if (!radioReady_) { error("RADIO_INIT", id); return; }
        if (*session_ && !equal(session_, obj["s"]) && !equal(session_, obj["from"])) {
            error("SESSION_LOCKED", id); return;
        }
        if (!equal(session_, obj["s"])) {
            closing_ = false;
            for (auto &job : jobs_) { job.used = false; }
            for (auto &event : events_) { event.used = false; }
            for (auto &command : commands_) { command.used = false; }
            for (auto &device : devices_) { device.used = false; }
            for (auto &activation : activations_) {
                if (!equal(activation.quota.session, obj["s"])) { activation.used = false; }
            }
            strcpy(session_, obj["s"]); beaconDue_ = now;
        }
        StaticJsonDocument<384> reply;
        reply["v"] = 1; reply["t"] = "HOST_SYNC_RESULT"; reply["id"] = id;
        reply["s"] = session_; reply["channel"] = channel_; reply["result"] = "SYNCED";
        char bytes[384];
        emit(bytes, serializeJson(reply, bytes, sizeof(bytes)));
        return;
    }
    if (!equal(t, "HOST_RADIO_TX") || obj.size() != 4 || !obj["frame"].is<JsonObjectConst>()) {
        error("INVALID_ENVELOPE", id); return;
    }
    JsonObjectConst frame = obj["frame"];
    if (!radio(frame, false) || frame["v"] != obj["v"]) { error("INVALID_FRAME", id); return; }
    if (!*session_ || (!equal(session_, frame["s"]) && !equal(frame["t"], "SESSION_END"))) {
        error("SESSION_MISMATCH", id); return;
    }
    if (equal(session_, frame["s"]) && closing_ && !equal(frame["t"], "SESSION_END")) {
        error("SESSION_ENDING", id); return;
    }
    char bytes[RadioLimit + 1];
    const size_t length = measureJson(frame);
    if (length > RadioLimit) { error("RADIO_TOO_LONG", id); return; }
    serializeJson(frame, bytes, sizeof(bytes));
    Activation *activation = nullptr;
    if (equal(frame["t"], "RACE_SET")) {
        for (auto &entry : activations_) {
            if (entry.used && equal(entry.hardware, frame["to"])) { activation = &entry; break; }
            if (!entry.used && !activation) { activation = &entry; }
        }
        if (!activation) { error("DEVICE_TABLE_FULL", id); return; }
        const uint32_t revision = frame["n"];
        if (activation->used && revision < activation->revision) { error("STALE_COMMAND", id); return; }
        if (activation->used && revision == activation->revision) {
            if (activation->quota.fingerprint != fingerprint(bytes) ||
                !equal(activation->quota.operation, frame["id"]) ||
                (*activation->bytes && !equal(bytes, activation->bytes))) {
                error("ID_CONFLICT", id); return;
            }
            if (!*activation->bytes) { strcpy(activation->bytes, bytes); }
        }
        if (!activation->used || revision > activation->revision) {
            for (auto &job : jobs_) {
                if (job.used && equal(job.bytes, activation->bytes)) { job.used = false; }
            }
            *activation = Activation(); activation->used = true;
            strcpy(activation->hardware, frame["to"]); strcpy(activation->bytes, bytes);
            activation->revision = revision;
            strcpy(activation->quota.hardware, frame["to"]);
            strcpy(activation->quota.session, frame["s"]);
            strcpy(activation->quota.operation, frame["id"]);
            activation->quota.revision = revision;
            activation->quota.fingerprint = fingerprint(bytes);
        }
        if (activation->attempts >= 3) {
            result(id, "QUEUED");
            StaticJsonDocument<256> status;
            status["v"] = 1; status["t"] = "RADIO_TX_STATUS"; status["id"] = id;
            status["attempt"] = 3; status["result"] = activation->accepted ? "DRIVER_ACCEPTED" : "DRIVER_ERROR";
            char output[256]; emit(output, serializeJson(status, output, sizeof(output)));
            return;
        }
    }
    const char *operation = frame["id"];
    // EVENT_ACK has no operation UUID: the event tuple is its idempotency key at the host.
    for (const auto &command : commands_) {
        if (!command.used) { continue; }
        if (equal(command.id, id) || (operation && equal(command.id, operation))) {
            if (!equal(command.bytes, bytes)) { error("ID_CONFLICT", id); return; }
        }
    }
    for (const auto &job : jobs_) {
        if (!job.used) { continue; }
        if ((equal(job.host, id) || (operation && equal(job.operation, operation))) && !equal(job.bytes, bytes)) {
            error("ID_CONFLICT", id); return;
        }
    }
    for (const auto &job : jobs_) {
        if (job.used && equal(job.bytes, bytes)) {
            remember(id, bytes);
            ++duplicates_; result(id, "QUEUED"); return;
        }
    }
    if (equal(session_, frame["s"]) && equal(frame["t"], "SESSION_END") && !closing_) {
        for (auto &job : jobs_) { job.used = false; }
        closing_ = true;
    }
    Job *slot = nullptr;
    for (auto &job : jobs_) { if (!job.used) { slot = &job; break; } }
    if (!slot) { ++txDropped_; error("TX_QUEUE_FULL", id); result(id, "DRIVER_ERROR"); return; }
    slot->used = true; strcpy(slot->host, id); strcpy(slot->bytes, bytes);
    strcpy(slot->operation, operation ? operation : "");
    slot->length = static_cast<uint16_t>(length); slot->attempts = 0; slot->due = now;
    slot->maxAttempts = equal(frame["t"], "ASSIGN") || equal(frame["t"], "GAME_START") ||
        equal(frame["t"], "FINAL_ORIENT") || equal(frame["t"], "FINAL_GO") ||
        equal(frame["t"], "FINAL_TREE") || equal(frame["t"], "BUDDY_REBOOT") ||
        equal(frame["t"], "SESSION_END") || activation ? 3 : 1;
    if (activation) { slot->attempts = activation->attempts; }
    remember(id, bytes);
    remember(operation, bytes);
    result(id, "QUEUED");
}
void Gateway::receiveGap(uint32_t rank, const char *reason) {
    ++raceLost_;
    StaticJsonDocument<256> gap;
    gap["v"] = 2; gap["t"] = "RX_GAP"; gap["gb"] = boot_; gap["r"] = rank; gap["reason"] = reason;
    char bytes[256]; emit(bytes, serializeJson(gap, bytes, sizeof(bytes)));
}
void Gateway::receive(const uint8_t source[6], const char *bytes, size_t length, uint32_t now, uint32_t rank) {
    if (!source || length > RadioLimit) { ++rxDropped_; error("INVALID_RADIO"); return; }
    StaticJsonDocument<1536> doc;
    if (!compact(bytes, length, doc) || !radio(doc.as<JsonObjectConst>(), true)) {
        ++rxDropped_;
        if (rank) { receiveGap(rank, "INVALID"); }
        else if (raceHost_ && *session_) { ++raceLost_; }
        error("INVALID_RADIO"); return;
    }
    JsonObjectConst obj = doc.as<JsonObjectConst>();
    if (!*session_ || (!equal(session_, obj["s"]) && !equal(obj["t"], "SYNC_REQUEST") &&
        !equal(obj["t"], "SESSION_END_ACK"))) {
        ++rxDropped_; if (rank) { receiveGap(rank, "INVALID"); }
        error("SESSION_MISMATCH"); return;
    }
    const bool shake = equal(obj["t"], "SHAKE");
    if (shake && !rank) { error("RX_UNRANKED"); ++raceLost_; return; }
    bool duplicate = false;
    for (const auto &event : events_) {
        if (event.used && equal(event.hardware, obj["h"]) && equal(event.boot, obj["b"]) &&
            event.sequence == obj["q"].as<uint32_t>()) {
            if (strlen(event.bytes) != length || memcmp(event.bytes, bytes, length)) {
                ++rxDropped_; if (rank) { receiveGap(rank, "INVALID"); }
                error("EVENT_CONFLICT"); return;
            }
            duplicate = true;
            break;
        }
    }
    if (!duplicate) {
        auto &event = events_[nextEvent_++ % HistorySize];
        event.used = true; strcpy(event.hardware, obj["h"]); strcpy(event.boot, obj["b"]);
        event.sequence = obj["q"]; memcpy(event.bytes, bytes, length); event.bytes[length] = 0;
    } else { ++duplicates_; }
    ++rx_;
    Device *device = nullptr;
    for (auto &entry : devices_) {
        if (entry.used && equal(entry.hardware, obj["h"])) { device = &entry; break; }
        if (!entry.used && !device) { device = &entry; }
    }
    if (device) {
        device->used = true; strcpy(device->hardware, obj["h"]); strcpy(device->boot, obj["b"]);
        ++device->received;
        if (duplicate) { ++device->duplicates; }
        device->seen = now;
    } else { error("DEVICE_TABLE_FULL"); }
    StaticJsonDocument<2048> envelope;
    char mac[13];
    snprintf(mac, sizeof(mac), "%02x%02x%02x%02x%02x%02x",
             source[0], source[1], source[2], source[3], source[4], source[5]);
    envelope["v"] = obj["v"]; envelope["t"] = "RADIO_RX"; envelope["source"] = mac;
    if (obj["v"] == 2) { envelope["gb"] = boot_; }
    if (shake) { envelope["r"] = rank; envelope["ms"] = now; }
    envelope["duplicate"] = duplicate; envelope["frame"] = obj;
    char output[LineLimit + 1];
    emit(output, serializeJson(envelope, output, sizeof(output)), equal(obj["t"], "PRESENCE"));
}
void Gateway::tick(uint32_t now, uint32_t random) {
    if (due(now, heartbeatDue_)) { heartbeat(now); heartbeatDue_ = now + 2000; }
    if (raceHost_ && due(now, raceStatusDue_)) {
        StaticJsonDocument<256> status;
        status["v"] = 2; status["t"] = "RACE_RX_STATUS"; status["gb"] = boot_;
        status["last_r"] = raceHigh_; status["ms"] = now; status["lost"] = raceLost_;
        char bytes[256]; emit(bytes, serializeJson(status, bytes, sizeof(bytes)));
        raceStatusDue_ = now + 1000;
    }
    if (!radioReady_ || !*session_) { return; }
    if (due(now, beaconDue_)) {
        StaticJsonDocument<256> doc;
        doc["v"] = 1; doc["t"] = "BEACON"; doc["s"] = session_; doc["channel"] = channel_;
        char bytes[RadioLimit + 1];
        const size_t length = serializeJson(doc, bytes, sizeof(bytes));
        if (send_(bytes, length)) { ++tx_; } else { error("BEACON_DRIVER"); }
        beaconDue_ = now + 1600 + random % 801;
        return;
    }
    for (auto &job : jobs_) {
        if (!job.used || !due(now, job.due)) { continue; }
        for (size_t index = 0; index < DeviceLimit; ++index) {
            auto &activation = activations_[index];
            if (!activation.used || !equal(activation.bytes, job.bytes)) { continue; }
            auto quota = activation.quota;
            quota.attempts = job.attempts + 1;
            quota.accepted = activation.accepted;
            if (saveQuota_ && !saveQuota_(index, quota)) {
                job.used = false;
                error("RACE_STORAGE", job.host);
                result(job.host, "DRIVER_ERROR");
                return;
            }
            activation.quota = quota;
        }
        const bool sent = send_(job.bytes, job.length);
        if (sent) { ++tx_; } else { ++errors_; }
        ++job.attempts;
        for (auto &activation : activations_) {
            if (activation.used && equal(activation.bytes, job.bytes)) {
                activation.attempts = job.attempts;
                activation.accepted = activation.accepted || sent;
            }
        }
        StaticJsonDocument<384> status;
        status["v"] = 1; status["t"] = "RADIO_TX_STATUS"; status["id"] = job.host;
        status["attempt"] = job.attempts; status["result"] = sent ? "DRIVER_ACCEPTED" : "DRIVER_ERROR";
        char bytes[384];
        emit(bytes, serializeJson(status, bytes, sizeof(bytes)));
        if (job.attempts >= job.maxAttempts) { job.used = false; }
        else { job.due = now + 100 + random % 401; }
        break;
    }
}
}
