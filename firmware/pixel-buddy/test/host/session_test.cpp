#include <ArduinoJson.h>
#include <unity.h>
#include <fstream>
#include <map>
#include <string>
#include <cstring>
#include "Session.h"

namespace {
const char *Hardware = "0011223344556677";
const char *Boot = "8899aabbccddeeff";
std::map<std::string, std::string> vectors;
std::map<std::string, std::string> finalVectors;
std::string fourAssignment;
std::string rebootFrame;
std::string endFrame;
quest::SessionEnd savedEnd;
bool endStorageWorks = true;
bool saveEnd(const quest::SessionEnd &value) {
    if (!endStorageWorks) return false;
    savedEnd = value;
    return true;
}
quest::Celebration savedCelebration;
unsigned celebrationWrites = 0;
bool celebrationStorageWorks = true;
bool saveCelebration(const quest::Celebration &value) {
    ++celebrationWrites;
    if (!celebrationStorageWorks) return false;
    savedCelebration = value;
    return true;
}
quest::RebootOperation savedReboot;
unsigned rebootWrites = 0;
bool rebootStorageWorks = true;
bool saveReboot(const quest::RebootOperation &operation) {
    ++rebootWrites;
    if (!rebootStorageWorks) return false;
    savedReboot = operation;
    return true;
}
unsigned writes = 0;
bool storageWorks = true;
quest::Assignment saved;
quest::RaceContext savedRace;
unsigned raceWrites = 0;
bool raceStorageWorks = true;
std::string raceFrame;
bool saveRace(const quest::RaceContext &value) {
    ++raceWrites;
    if (!raceStorageWorks) { return false; }
    savedRace = value;
    return true;
}
bool save(const quest::Assignment &a) {
    ++writes;
    if (!storageWorks) { return false; }
    saved = a;
    return true;
}
std::string modify(const std::string &type, const char *field, const char *value) {
    StaticJsonDocument<1024> doc;
    deserializeJson(doc, vectors.at(type));
    doc[field] = value;
    std::string result;
    serializeJson(doc, result);
    return result;
}
std::string update(const std::string &frame, const char *field, const char *value) {
    StaticJsonDocument<1024> doc;
    deserializeJson(doc, frame);
    doc[field] = value;
    std::string result;
    serializeJson(doc, result);
    return result;
}
std::string number(const std::string &type, const char *field, uint32_t value) {
    StaticJsonDocument<1024> doc;
    deserializeJson(doc, vectors.at(type));
    doc[field] = value;
    std::string result;
    serializeJson(doc, result);
    return result;
}
std::string finalNumber(const std::string &type, const char *field, uint32_t value) {
    StaticJsonDocument<1024> doc;
    deserializeJson(doc, finalVectors.at(type));
    doc[field] = value;
    std::string result;
    serializeJson(doc, result);
    return result;
}
quest::ReceiveResult rx(quest::Session &s, const std::string &bytes, uint32_t now = 0, uint32_t random = 0) {
    return s.receive(bytes.data(), bytes.size(), now, random);
}
std::string tx(quest::Session &s, uint32_t now = 0, uint32_t random = 0) {
    char output[251];
    size_t size;
    return s.outgoing(now, random, output, size) ? std::string(output, size) : std::string();
}
void accepted(quest::ReceiveResult result) {
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(result));
}
void registered(quest::Session &s, uint32_t now = 0) {
    accepted(rx(s, vectors.at("BEACON"), now));
    TEST_ASSERT_FALSE(tx(s, now).empty());
    accepted(rx(s, vectors.at("HELLO_ACK"), now));
}
void assigned(quest::Session &s) {
    registered(s);
    // First assignment can replace the pending sync request.
    accepted(rx(s, vectors.at("ASSIGN")));
    TEST_ASSERT_FALSE(tx(s).empty());
    accepted(rx(s, vectors.at("EVENT_ACK")));
}
void test_identity_is_factory_mac_in_byte_order() {
    const uint8_t mac[] = {0x01, 0x23, 0x45, 0x67, 0x89, 0xab};
    char h[17];
    quest::hardwareId(mac, h);
    TEST_ASSERT_EQUAL_STRING("00000123456789ab", h);
}
void test_four_member_assignment_and_restore() {
    quest::Session s(Hardware, Boot, 1, save);
    registered(s);
    accepted(rx(s, fourAssignment));
    TEST_ASSERT_EQUAL_UINT8(4, s.assignment().size);
    quest::Session rebooted(Hardware, Boot, 1, save);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    auto invalid = saved;
    invalid.size = 3;
    TEST_ASSERT_FALSE(rebooted.restore(invalid));
    StaticJsonDocument<512> doc;
    deserializeJson(doc, fourAssignment);
    doc["size"] = 3;
    std::string bytes;
    serializeJson(doc, bytes);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, bytes)));
}
void test_shared_vectors_drive_registration_assignment_and_start() {
    quest::Session s(Hardware, Boot, 1, save);
    TEST_ASSERT_TRUE(tx(s).empty());
    accepted(rx(s, vectors.at("BEACON")));
    auto hello = tx(s);
    StaticJsonDocument<512> doc;
    TEST_ASSERT_FALSE(bool(deserializeJson(doc, hello)));
    TEST_ASSERT_EQUAL_STRING("HELLO", doc["t"]);
    TEST_ASSERT_EQUAL_UINT32(1, doc["q"]);
    accepted(rx(s, vectors.at("HELLO_ACK")));
    const auto sync = tx(s);
    deserializeJson(doc, sync);
    TEST_ASSERT_EQUAL_STRING("SYNC_REQUEST", doc["t"]);
    TEST_ASSERT_EQUAL_UINT32(0, doc["rev"]);
    accepted(rx(s, vectors.at("ASSIGN")));
    TEST_ASSERT_EQUAL_UINT32(1, writes);
    TEST_ASSERT_FALSE(s.playing());
    const auto ack = tx(s);
    deserializeJson(doc, ack);
    TEST_ASSERT_EQUAL_STRING("ASSIGN_ACK", doc["t"]);
    const uint32_t ackQ = doc["q"];
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("GAME_START"))));
    auto ackFrame = number("EVENT_ACK", "q", ackQ);
    accepted(rx(s, ackFrame));
    accepted(rx(s, vectors.at("GAME_START")));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Ball), int(s.state()));
    const auto startAck = tx(s);
    TEST_ASSERT_FALSE(startAck.empty());
    s.cluesReached();
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, vectors.at("GAME_START"))));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Clues), int(s.state()));
    TEST_ASSERT_TRUE(tx(s).empty());
    TEST_ASSERT_EQUAL_STRING(startAck.c_str(), tx(s, 4000).c_str());
    TEST_ASSERT_EQUAL_UINT32(1, writes);
}
void test_hello_jitter_backoff_and_wrap() {
    quest::Session s(Hardware, Boot, 1, save);
    const uint32_t start = UINT32_MAX - 1000;
    accepted(rx(s, vectors.at("BEACON"), start, 5000));
    TEST_ASSERT_TRUE(tx(s, start + 4999).empty());
    const auto hello = tx(s, start + 5000);
    TEST_ASSERT_FALSE(hello.empty());
    uint32_t now = start + 5000;
    for (unsigned i = 1; i < 5; ++i) {
        TEST_ASSERT_TRUE(tx(s, now + 1599).empty());
        now += 1600;
        TEST_ASSERT_EQUAL_STRING(hello.c_str(), tx(s, now).c_str());
    }
    TEST_ASSERT_TRUE(tx(s, now + 11999).empty());
    TEST_ASSERT_EQUAL_STRING(hello.c_str(), tx(s, now + 12000).c_str());
    TEST_ASSERT_FALSE(s.registered());
}
void test_assignment_validation_conflicts_and_persistence_failure() {
    quest::Session s(Hardware, Boot, 1, save);
    registered(s);
    const std::string bad[] = {
        number("ASSIGN", "pos", 0), number("ASSIGN", "size", 8), number("ASSIGN", "symbol", 17),
        modify("ASSIGN", "color", "000000"), modify("ASSIGN", "letter", "a"),
        modify("ASSIGN", "team", "TOO-LONG-ID"), modify("ASSIGN", "dir", "NORTH"),
        modify("ASSIGN", "rev", "1"), number("ASSIGN", "v", 2),
        vectors.at("ASSIGN") + " ", vectors.at("ASSIGN") + "{}"
    };
    for (const auto &frame : bad) {
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, frame)));
    }
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, modify("ASSIGN", "to", "*"))));
    storageWorks = false;
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::StorageError), int(rx(s, vectors.at("ASSIGN"))));
    TEST_ASSERT_EQUAL_UINT32(0, s.assignment().revision);
    storageWorks = true;
    accepted(rx(s, vectors.at("ASSIGN")));
    const auto firstAck = tx(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, vectors.at("ASSIGN"))));
    TEST_ASSERT_EQUAL_STRING(firstAck.c_str(), tx(s).c_str());
    TEST_ASSERT_EQUAL_UINT32(2, writes);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Conflict), int(rx(s, modify("ASSIGN", "letter", "Z"))));
    StaticJsonDocument<1024> revision;
    deserializeJson(revision, number("ASSIGN", "rev", 2));
    revision["id"] = "00000000-0000-4000-8000-000000000099";
    std::string next;
    serializeJson(revision, next);
    accepted(rx(s, next));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("ASSIGN"))));
}
void test_personal_symbol_ids_persist_and_restore_without_reattribution() {
    for (uint32_t symbol = 1; symbol <= 7; ++symbol) {
        quest::Session buddy(Hardware, Boot, 1, save);
        registered(buddy);
        accepted(rx(buddy, number("ASSIGN", "symbol", symbol)));
        TEST_ASSERT_EQUAL_UINT32(symbol, buddy.assignment().symbol);
        TEST_ASSERT_EQUAL_UINT32(symbol, saved.symbol);
        quest::Session rebooted(Hardware, Boot, 1, save);
        TEST_ASSERT_TRUE(rebooted.restore(saved));
        TEST_ASSERT_EQUAL_UINT32(symbol, rebooted.assignment().symbol);
    }

    quest::Session legacy(Hardware, Boot, 1, save);
    registered(legacy);
    accepted(rx(legacy, number("ASSIGN", "symbol", 16)));
    TEST_ASSERT_EQUAL_UINT32(16, legacy.assignment().symbol);
    TEST_ASSERT_TRUE(legacy.restore(saved));
}
void test_bad_session_target_boot_sequence_and_unknown_types() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s,
        modify("GAME_START", "s", "00000000-0000-4000-8000-000000000099"))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s,
        modify("GAME_START", "to", "ffffffffffffffff"))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, modify("GAME_START", "t", "SURPRISE"))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, number("GAME_START", "rev", 2))));
    TEST_ASSERT_FALSE(s.playing());
    accepted(rx(s, vectors.at("GAME_START")));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Conflict), int(rx(s, number("ASSIGN", "rev", 2))));
}
void test_event_retries_bounded_and_rearmed_by_duplicate() {
    quest::Session s(Hardware, Boot, 1, save);
    registered(s);
    accepted(rx(s, vectors.at("ASSIGN")));
    const auto initial = tx(s);
    uint32_t now = 0;
    const uint32_t delays[] = {120, 240, 480, 960, 1600};
    for (uint32_t delay : delays) {
        TEST_ASSERT_TRUE(tx(s, now + delay - 1).empty());
        now += delay;
        TEST_ASSERT_EQUAL_STRING(initial.c_str(), tx(s, now).c_str());
    }
    StaticJsonDocument<512> presence;
    TEST_ASSERT_FALSE(bool(deserializeJson(presence, tx(s, now + 5000))));
    TEST_ASSERT_EQUAL_STRING("PRESENCE", presence["t"]);
    TEST_ASSERT_EQUAL_UINT32(6, presence.size());
    TEST_ASSERT_TRUE(s.eventFailed());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, vectors.at("ASSIGN"), now + 6000)));
    TEST_ASSERT_EQUAL_STRING(initial.c_str(), tx(s, now + 6000).c_str());
    TEST_ASSERT_FALSE(s.eventFailed());
    TEST_ASSERT_FALSE(s.playing());
}
void test_reboot_requires_server_sync_and_never_starts_from_nvs() {
    quest::Session original(Hardware, Boot, 1, save);
    assigned(original);
    quest::Session reboot(Hardware, "1111111111111111", 1, save);
    TEST_ASSERT_TRUE(reboot.restore(saved));
    TEST_ASSERT_FALSE(reboot.playing());
    accepted(rx(reboot, vectors.at("BEACON")));
    tx(reboot);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(reboot, vectors.at("HELLO_ACK"))));
    accepted(rx(reboot, modify("HELLO_ACK", "b", "1111111111111111")));
    TEST_ASSERT_FALSE(reboot.playing());
    tx(reboot);
    accepted(rx(reboot, modify("SYNC_STATE", "mode", "CLUES")));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Clues), int(reboot.state()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Conflict), int(rx(reboot, vectors.at("SYNC_STATE"))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(reboot, modify("SYNC_STATE", "mode", "CLUES"))));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Clues), int(reboot.state()));
    TEST_ASSERT_EQUAL_UINT32(1, writes);
    auto corrupt = saved;
    memset(corrupt.team, 'A', sizeof(corrupt.team));
    TEST_ASSERT_FALSE(reboot.restore(corrupt));
}
void test_lobby_frames_and_liveness() {
    quest::Session s(Hardware, Boot, 1, save);
    uint32_t pixels[64];
    s.renderWaiting(0, pixels);
    TEST_ASSERT_EQUAL_HEX32(0x002060, pixels[0]);
    accepted(rx(s, vectors.at("BEACON")));
    s.renderWaiting(0, pixels);
    TEST_ASSERT_EQUAL_HEX32(0x004040, pixels[27]);
    tx(s);
    accepted(rx(s, vectors.at("HELLO_ACK")));
    s.renderWaiting(0, pixels);
    TEST_ASSERT_EQUAL_HEX32(12 << 8, pixels[27]);
    TEST_ASSERT_FALSE(s.linkLost(6000));
    TEST_ASSERT_TRUE(s.linkLost(6001));
    s.renderWaiting(6001, pixels);
    TEST_ASSERT_NOT_EQUAL(0, pixels[27] & 0xFF0000);
}

void test_assigned_lobby_keeps_checkmark_and_hides_team_identity() {
    for (const char *team : {"T05", "T09"}) {
        quest::Session buddy(Hardware, Boot, 1, save);
        registered(buddy);
        accepted(rx(buddy, modify("ASSIGN", "team", team)));
        uint32_t actual[64];
        uint32_t expected[64] = {};
        const unsigned check[] = {25, 34, 43, 36, 29, 22};
        for (unsigned pixel : check) { expected[pixel] = 0x004040; }
        buddy.renderWaiting(0, actual);
        TEST_ASSERT_EQUAL_HEX32_ARRAY(expected, actual, 64);
        TEST_ASSERT_FALSE(tx(buddy).empty());
        accepted(rx(buddy, vectors.at("EVENT_ACK")));
        buddy.renderWaiting(0, actual);
        for (unsigned pixel : check) { expected[pixel] = 0x004000; }
        TEST_ASSERT_EQUAL_HEX32_ARRAY(expected, actual, 64);
    }
}

void test_presence_all_phases_jitter_wrap_and_link_recovery() {
    StaticJsonDocument<512> wait;
    deserializeJson(wait, vectors.at("SYNC_STATE"));
    wait["rev"] = 0; wait["phase"] = "REGISTRATION"; wait["mode"] = "WAIT";
    std::string waiting;
    serializeJson(wait, waiting);
    for (unsigned phase = 0; phase < 4; ++phase) {
        quest::Session s(Hardware, Boot, 1, save);
        if (!phase) {
            registered(s);
            tx(s);
            accepted(rx(s, waiting));
        } else {
            assigned(s);
            if (phase >= 2) {
                accepted(rx(s, vectors.at("GAME_START")));
                tx(s);
                accepted(rx(s, number("EVENT_ACK", "q", 3)));
            }
            if (phase == 3) { s.cluesReached(); }
        }
        const auto state = s.state();
        TEST_ASSERT_TRUE(tx(s, 3999).empty());
        StaticJsonDocument<512> presence;
        TEST_ASSERT_FALSE(bool(deserializeJson(presence, tx(s, 4000, 2000))));
        TEST_ASSERT_EQUAL_STRING("PRESENCE", presence["t"]);
        TEST_ASSERT_EQUAL_UINT32(6, presence.size());
        const uint32_t sequence = presence["q"];
        TEST_ASSERT_TRUE(tx(s, 9999).empty());
        TEST_ASSERT_FALSE(bool(deserializeJson(presence, tx(s, 10000))));
        TEST_ASSERT_GREATER_THAN(sequence, presence["q"].as<uint32_t>());
        TEST_ASSERT_EQUAL_INT(int(state), int(s.state()));
        TEST_ASSERT_TRUE(s.linkLost(10000));
        accepted(rx(s, vectors.at("BEACON"), 10001));
        TEST_ASSERT_FALSE(s.linkLost(10001));
        TEST_ASSERT_FALSE(bool(deserializeJson(presence, tx(s, 10001))));
        TEST_ASSERT_EQUAL_STRING("SYNC_REQUEST", presence["t"]);
        TEST_ASSERT_EQUAL_INT(int(state), int(s.state()));
    }
    const uint32_t start = UINT32_MAX - 1000;
    quest::Session wrapped(Hardware, Boot, 1, save);
    registered(wrapped, start);
    tx(wrapped, start);
    accepted(rx(wrapped, waiting, start));
    StaticJsonDocument<512> frame;
    TEST_ASSERT_FALSE(bool(deserializeJson(frame, tx(wrapped, start + 4000))));
    TEST_ASSERT_EQUAL_STRING("PRESENCE", frame["t"]);
    for (uint32_t index = 0; index < 70; ++index) {
        quest::Session buddy(Hardware, Boot, 1, save);
        accepted(rx(buddy, vectors.at("BEACON")));
        tx(buddy);
        accepted(rx(buddy, vectors.at("HELLO_ACK"), 0, index * 29));
        tx(buddy);
        accepted(rx(buddy, waiting));
        const uint32_t deadline = 4000 + (index * 29) % 2001;
        TEST_ASSERT_TRUE(tx(buddy, deadline - 1).empty());
        TEST_ASSERT_FALSE(bool(deserializeJson(frame, tx(buddy, deadline))));
        TEST_ASSERT_EQUAL_STRING("PRESENCE", frame["t"]);
    }
}

void test_strict_envelopes_and_ack_rejection() {
    quest::Session s(Hardware, Boot, 1, save);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, number("BEACON", "channel", 2))));
    registered(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s,
        modify("BEACON", "s", "00000000-0000-4000-8000-000000000099"))));
    accepted(rx(s, vectors.at("ASSIGN")));
    tx(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, std::string(251, 'x'))));
    const auto frame = vectors.at("GAME_START");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, frame + std::string(1, '\0'))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, modify("EVENT_ACK", "b", "1111111111111111"))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, number("EVENT_ACK", "q", 100))));
    StaticJsonDocument<1024> doc;
    deserializeJson(doc, vectors.at("EVENT_ACK"));
    doc["accepted"] = false;
    std::string negative;
    serializeJson(doc, negative);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Refused), int(rx(s, negative)));
    TEST_ASSERT_TRUE(s.eventFailed());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("GAME_START"))));
    accepted(rx(s, vectors.at("EVENT_ACK")));
    TEST_ASSERT_FALSE(s.eventFailed());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, vectors.at("ASSIGN"))));
    StaticJsonDocument<512> replay;
    deserializeJson(replay, tx(s));
    TEST_ASSERT_EQUAL_UINT32(2, replay["q"]);
    TEST_ASSERT_EQUAL_UINT32(1, writes);
    deserializeJson(doc, frame);
    doc.createNestedArray("extra");
    std::string nested;
    serializeJson(doc, nested);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Invalid), int(rx(s, nested)));
    TEST_ASSERT_FALSE(s.playing());
}

void test_manual_reboot_is_persisted_targeted_and_never_replayed() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, rebootFrame)));
    registered(s);
    StaticJsonDocument<1024> foreign;
    deserializeJson(foreign, rebootFrame);
    foreign["to"] = "ffffffffffffffff";
    std::string foreignBytes;
    serializeJson(foreign, foreignBytes);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, foreignBytes)));
    accepted(rx(s, rebootFrame, 100));
    TEST_ASSERT_EQUAL_UINT32(1, rebootWrites);
    TEST_ASSERT_FALSE(s.rebootDue(349));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, rebootFrame, 200, 700)));
    TEST_ASSERT_TRUE(s.rebootDue(350));
    quest::Session rebooted(Hardware, Boot, 1, save, saveReboot);
    TEST_ASSERT_TRUE(rebooted.restoreReboot(savedReboot));
    TEST_ASSERT_FALSE(rebooted.rebootDue(100000));
    registered(rebooted);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(rebooted, rebootFrame)));
    TEST_ASSERT_FALSE(rebooted.rebootDue(100000));
    StaticJsonDocument<1024> next;
    deserializeJson(next, rebootFrame);
    next["id"] = "00000000-0000-4000-8000-000000000053"; next["n"] = 2;
    std::string bytes; serializeJson(next, bytes);
    rebootStorageWorks = false;
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::StorageError), int(rx(rebooted, bytes)));
    TEST_ASSERT_FALSE(rebooted.rebootDue(100000));
    rebootStorageWorks = true;
    accepted(rx(rebooted, bytes));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(rebooted, rebootFrame)));
}

void test_recovery_keeps_business_event_and_event_ack_never_acks_itself() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    TEST_ASSERT_TRUE(tx(s, 1).empty());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("EVENT_ACK"))));
    TEST_ASSERT_TRUE(tx(s, 1).empty());
    accepted(rx(s, vectors.at("GAME_START")));
    for (uint32_t now : {0U, 5000U, 16000U, 32000U, 53000U, 74000U, 100000U}) tx(s, now);
    TEST_ASSERT_TRUE(s.eventFailed());
    accepted(rx(s, vectors.at("BEACON"), 116000));
    StaticJsonDocument<512> event;
    deserializeJson(event, tx(s, 116000));
    TEST_ASSERT_EQUAL_STRING("GAME_START_ACK", event["t"]);
    TEST_ASSERT_EQUAL_UINT32(3, event["q"]);
    TEST_ASSERT_TRUE(s.playing());
    TEST_ASSERT_FALSE(s.rebootDue(100000));
}

void test_pending_sync_recovery_keeps_its_event_identity() {
    quest::Session s(Hardware, Boot, 1, save);
    registered(s);
    StaticJsonDocument<512> first;
    deserializeJson(first, tx(s));
    for (uint32_t now : {200U, 500U, 1000U, 2000U, 4000U, 7000U}) tx(s, now);
    TEST_ASSERT_TRUE(s.eventFailed());
    accepted(rx(s, vectors.at("BEACON"), 16000));
    StaticJsonDocument<512> retried;
    deserializeJson(retried, tx(s, 16000));
    TEST_ASSERT_EQUAL_STRING("SYNC_REQUEST", retried["t"]);
    TEST_ASSERT_EQUAL_UINT32(first["q"].as<uint32_t>(), retried["q"].as<uint32_t>());
    TEST_ASSERT_FALSE(s.rebootDue(100000));
}

void test_end_is_durable_clears_only_session_and_never_reboots() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd);
    assigned(s);
    accepted(rx(s, vectors.at("GAME_START")));
    endStorageWorks = false;
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::StorageError), int(rx(s, endFrame)));
    TEST_ASSERT_TRUE(s.playing());
    endStorageWorks = true;
    accepted(rx(s, endFrame));
    TEST_ASSERT_FALSE(s.playing());
    TEST_ASSERT_FALSE(s.registered());
    TEST_ASSERT_EQUAL_UINT32(0, s.assignment().revision);
    TEST_ASSERT_FALSE(s.rebootDue(100000));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("BEACON"))));
    const auto ack = tx(s);
    StaticJsonDocument<512> parsed;
    deserializeJson(parsed, ack);
    TEST_ASSERT_EQUAL_STRING("SESSION_END_ACK", parsed["t"]);
    TEST_ASSERT_EQUAL_STRING(Hardware, parsed["h"]);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, endFrame)));
    TEST_ASSERT_TRUE(tx(s, 1).empty());
    const auto beaconB = modify("BEACON", "s", "00000000-0000-4000-8000-000000000002");
    accepted(rx(s, beaconB, 10));
    TEST_ASSERT_EQUAL_UINT32(0, s.assignment().revision);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, rebootFrame, 11)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, endFrame, 11)));
    TEST_ASSERT_EQUAL_STRING("00000000-0000-4000-8000-000000000002", s.sessionId());
    quest::Session rebooted(Hardware, "1111111111111111", 1, save, saveReboot, saveEnd);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    TEST_ASSERT_TRUE(rebooted.restoreEnd(savedEnd));
    TEST_ASSERT_EQUAL_UINT32(0, rebooted.assignment().revision);
    accepted(rx(rebooted, beaconB));
    TEST_ASSERT_EQUAL_STRING("00000000-0000-4000-8000-000000000002", rebooted.sessionId());
}

void test_foreign_beacon_requests_authority_without_switching_active_session() {
    const auto beaconB = modify("BEACON", "s", "00000000-0000-4000-8000-000000000002");
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd);
    assigned(s);
    accepted(rx(s, vectors.at("GAME_START")));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, beaconB)));
    StaticJsonDocument<512> request;
    deserializeJson(request, tx(s));
    TEST_ASSERT_EQUAL_STRING("SYNC_REQUEST", request["t"]);
    TEST_ASSERT_EQUAL_STRING(s.assignment().session, request["s"]);
    TEST_ASSERT_TRUE(s.playing());
    TEST_ASSERT_TRUE(tx(s, 1000).empty());
    quest::Session rebooted(Hardware, "1111111111111111", 1, save, saveReboot, saveEnd);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    accepted(rx(rebooted, beaconB));
    deserializeJson(request, tx(rebooted));
    TEST_ASSERT_EQUAL_STRING("SYNC_REQUEST", request["t"]);
    TEST_ASSERT_EQUAL_STRING(saved.session, request["s"]);
    accepted(rx(rebooted, endFrame));
    TEST_ASSERT_EQUAL_UINT32(0, rebooted.assignment().revision);
}

void test_game_start_ack_jitter_is_not_collapsed_by_broadcast_repetitions() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    accepted(rx(s, vectors.at("GAME_START"), 0, 4000));
    TEST_ASSERT_TRUE(tx(s, 0).empty());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
        int(rx(s, vectors.at("GAME_START"), 100, 0)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
        int(rx(s, vectors.at("GAME_START"), 200, 0)));
    TEST_ASSERT_TRUE(tx(s, 3999).empty());
    StaticJsonDocument<512> event;
    deserializeJson(event, tx(s, 4000));
    TEST_ASSERT_EQUAL_STRING("GAME_START_ACK", event["t"]);
    TEST_ASSERT_EQUAL_UINT32(3, event["q"]);
    deserializeJson(event, tx(s, 4119));
    TEST_ASSERT_EQUAL_STRING("PRESENCE", event["t"]);
    deserializeJson(event, tx(s, 8000));
    TEST_ASSERT_EQUAL_STRING("GAME_START_ACK", event["t"]);
    TEST_ASSERT_EQUAL_UINT32(3, event["q"]);
}

void test_targeted_celebration_is_durable_bounded_and_waits_for_next_phase() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    assigned(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, vectors.at("GAME_START"))));
    StaticJsonDocument<512> event;
    deserializeJson(event, tx(s, 0));
    TEST_ASSERT_EQUAL_STRING("GAME_START_ACK", event["t"]);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, number("EVENT_ACK", "q", event["q"]), 10)));
    s.cluesReached();
    const auto celebration = modify("CELEBRATE", "color", "22CC66");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, celebration, 3000)));
    TEST_ASSERT_TRUE(s.celebrating());
    TEST_ASSERT_FALSE(s.playing());
    TEST_ASSERT_EQUAL_UINT32(1, celebrationWrites);
    TEST_ASSERT_EQUAL_STRING("00000000-0000-4000-8000-000000000001", savedCelebration.session);
    TEST_ASSERT_EQUAL_STRING("00000000-0000-4000-8000-000000000099", savedCelebration.operation);

    deserializeJson(event, tx(s, 3000));
    TEST_ASSERT_EQUAL_STRING("CELEBRATE_ACK", event["t"]);
    TEST_ASSERT_EQUAL_STRING(savedCelebration.operation, event["id"]);
    const uint32_t eventQ = event["q"];
    TEST_ASSERT_EQUAL_UINT32(1, event["rev"]);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, number("EVENT_ACK", "q", eventQ), 3010)));

    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, celebration, 3100)));
    deserializeJson(event, tx(s, 3100));
    TEST_ASSERT_EQUAL_STRING("CELEBRATE_ACK", event["t"]);
    TEST_ASSERT_EQUAL_UINT32(eventQ, event["q"]);
    TEST_ASSERT_EQUAL_UINT32(1, celebrationWrites);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, number("EVENT_ACK", "q", eventQ), 3110)));

    const std::string presence = tx(s, 5000);
    deserializeJson(event, presence);
    TEST_ASSERT_EQUAL_STRING("PRESENCE", event["t"]);
    TEST_ASSERT_TRUE(s.celebrating());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, vectors.at("BEACON"), 6900)));
    s.advance(7999);
    TEST_ASSERT_TRUE(s.celebrating());
    s.advance(8000);
    TEST_ASSERT_FALSE(s.celebrating());
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(s.state()));
    uint32_t waiting[64] = {};
    s.renderWaiting(8000, waiting);
    TEST_ASSERT_NOT_EQUAL_UINT32(0, waiting[27]);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, vectors.at("BEACON"), 8000)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, celebration, 8000)));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(s.state()));

    auto sequenceWait = modify("SYNC_STATE", "phase", "SEQUENCE");
    sequenceWait = update(sequenceWait, "mode", "WAIT");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, sequenceWait, 8100)));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Assigned), int(s.state()));

    quest::Session rebooted(Hardware, "1111111111111111", 1, save, saveReboot, saveEnd,
                            saveCelebration);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    TEST_ASSERT_TRUE(rebooted.restoreCelebration(savedCelebration));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(rebooted, vectors.at("BEACON"))));
    TEST_ASSERT_FALSE(tx(rebooted).empty());
    const auto rebootHelloAck = modify("HELLO_ACK", "b", "1111111111111111");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(rebooted, rebootHelloAck)));
    TEST_ASSERT_FALSE(tx(rebooted).empty());
    auto wordWait = modify("SYNC_STATE", "phase", "WORD");
    wordWait = update(wordWait, "mode", "WAIT");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(rebooted, wordWait, 2)));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(rebooted.state()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(rebooted, celebration, 3)));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(rebooted.state()));
    TEST_ASSERT_EQUAL_UINT32(1, celebrationWrites);

    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, endFrame, 9000)));
    TEST_ASSERT_EQUAL_UINT32(0, s.assignment().revision);
    const auto beaconB = modify("BEACON", "s", "00000000-0000-4000-8000-000000000002");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, beaconB, 9100)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, celebration, 9200)));

    celebrationStorageWorks = false;
    quest::Session failed(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    assigned(failed);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(failed, vectors.at("GAME_START"))));
    failed.cluesReached();
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::StorageError), int(rx(failed, celebration, 0)));
    TEST_ASSERT_FALSE(failed.celebrating());
}

std::string celebrateFrame() { return modify("CELEBRATE", "color", "22CC66"); }
std::string syncFrame(const char *id, const char *phase, const char *mode) {
    return update(update(modify("SYNC_STATE", "id", id), "phase", phase), "mode", mode);
}
void started(quest::Session &s) {
    assigned(s);
    accepted(rx(s, vectors.at("GAME_START")));
    StaticJsonDocument<512> event;
    deserializeJson(event, tx(s, 0));
    accepted(rx(s, number("EVENT_ACK", "q", event["q"]), 10));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Ball), int(s.state()));
}
void ackCelebration(quest::Session &s, uint32_t now) {
    StaticJsonDocument<512> event;
    deserializeJson(event, tx(s, now));
    TEST_ASSERT_EQUAL_STRING("CELEBRATE_ACK", event["t"]);
    accepted(rx(s, number("EVENT_ACK", "q", event["q"]), now + 10));
}
void assertTeamWaiting(quest::Session &s, uint32_t now) {
    TEST_ASSERT_TRUE(s.teamCompleted());
    TEST_ASSERT_FALSE(s.playing());
    TEST_ASSERT_FALSE(s.celebrating());
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(s.state()));
    // Individual progress must not resume from a repeated start, ball sync or local unlock.
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, vectors.at("GAME_START"), now)));
    accepted(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a1", "STARTED", "BALL"), now));
    accepted(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a2", "STARTED", "CLUES"), now));
    s.cluesReached();
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(s.state()));
    TEST_ASSERT_FALSE(s.playing());
}

void test_team_victory_interrupts_an_unfinished_ball() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    accepted(rx(s, celebrateFrame(), 1000));
    TEST_ASSERT_TRUE(s.celebrating());
    TEST_ASSERT_FALSE(s.playing());
    TEST_ASSERT_TRUE(s.teamCompleted());
    ackCelebration(s, 1000);
    // A WORD/WAIT sync during the animation must not cut it short.
    accepted(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a0", "WORD", "WAIT"), 2000));
    TEST_ASSERT_TRUE(s.celebrating());
    s.advance(5999);
    TEST_ASSERT_TRUE(s.celebrating());
    s.advance(6000);
    assertTeamWaiting(s, 6000);
}

void test_team_victory_replaces_clues_and_letter_display() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    s.cluesReached();
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Clues), int(s.state()));
    accepted(rx(s, celebrateFrame(), 1000));
    ackCelebration(s, 1000);
    s.advance(6000);
    assertTeamWaiting(s, 6000);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, celebrateFrame(), 7000)));
    TEST_ASSERT_FALSE(s.celebrating());
    TEST_ASSERT_EQUAL_UINT32(1, celebrationWrites);
}

void test_waiting_tree_is_team_colored_pulsed_and_never_red_center() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    accepted(rx(s, celebrateFrame(), 1000));
    ackCelebration(s, 1000);
    s.advance(6000);
    accepted(rx(s, vectors.at("BEACON"), 6000));
    uint32_t dim[64] = {}, bright[64] = {};
    s.renderWaiting(7200, dim);
    s.renderWaiting(8400, bright);
    const unsigned treePixels[] = {3, 4, 10, 13, 17, 22, 27, 28, 33, 38, 40, 47, 51, 52, 59, 60};
    for (unsigned pixel : treePixels) {
        const uint32_t red = bright[pixel] >> 16 & 255, green = bright[pixel] >> 8 & 255,
                       blue = bright[pixel] & 255;
        TEST_ASSERT_TRUE(green > red && green > blue);  // hue of team 22CC66
    }
    TEST_ASSERT_EQUAL_UINT32(0, bright[0]);
    TEST_ASSERT_TRUE((bright[27] >> 8 & 255) > (dim[27] >> 8 & 255));
    // Link loss keeps the tree and only marks a corner.
    uint32_t lost[64] = {};
    s.renderWaiting(14050, lost);
    TEST_ASSERT_EQUAL_UINT32(0x800000, lost[63]);
    TEST_ASSERT_NOT_EQUAL_UINT32(0x800000, lost[27]);
    TEST_ASSERT_NOT_EQUAL_UINT32(0x800000, lost[36]);
    TEST_ASSERT_NOT_EQUAL_UINT32(0, lost[27]);
}

void test_presence_continues_during_ball_victory_animation() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    accepted(rx(s, celebrateFrame(), 1000));
    ackCelebration(s, 1000);
    unsigned presences = 0;
    for (uint32_t now = 1100; now < 6000; now += 100) {
        if (now % 1000 == 0) { accepted(rx(s, vectors.at("BEACON"), now)); }
        s.advance(now);
        TEST_ASSERT_TRUE(s.celebrating());
        const std::string frame = tx(s, now);
        if (frame.find("\"PRESENCE\"") != std::string::npos) { ++presences; }
        TEST_ASSERT_FALSE(s.linkLost(now));
    }
    TEST_ASSERT_TRUE(presences >= 1);
}

void test_reboot_after_victory_restores_waiting_without_replay() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    accepted(rx(s, celebrateFrame(), 1000));
    ackCelebration(s, 1000);
    quest::Session rebooted(Hardware, "1111111111111111", 1, save, saveReboot, saveEnd, saveCelebration);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    TEST_ASSERT_TRUE(rebooted.restoreCelebration(savedCelebration));
    accepted(rx(rebooted, vectors.at("BEACON")));
    TEST_ASSERT_FALSE(tx(rebooted).empty());
    accepted(rx(rebooted, modify("HELLO_ACK", "b", "1111111111111111")));
    TEST_ASSERT_TRUE(rebooted.teamCompleted());
    TEST_ASSERT_FALSE(rebooted.celebrating());
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(rebooted.state()));
    accepted(rx(rebooted, syncFrame("00000000-0000-4000-8000-0000000000a3", "WORD", "WAIT"), 5));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(rebooted, celebrateFrame(), 6)));
    TEST_ASSERT_FALSE(rebooted.celebrating());
    TEST_ASSERT_EQUAL_UINT32(1, celebrationWrites);
    assertTeamWaiting(rebooted, 10);
}

void test_next_phase_and_new_session_release_team_victory() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    accepted(rx(s, celebrateFrame(), 1000));
    ackCelebration(s, 1000);
    s.advance(6000);
    accepted(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a4", "SEQUENCE", "WAIT"), 6100));
    TEST_ASSERT_FALSE(s.teamCompleted());
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Assigned), int(s.state()));

    quest::Session b(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(b);
    accepted(rx(b, celebrateFrame(), 1000));
    ackCelebration(b, 1000);
    accepted(rx(b, endFrame, 2000));
    TEST_ASSERT_FALSE(b.teamCompleted());
    TEST_ASSERT_FALSE(b.celebrating());
    accepted(rx(b, modify("BEACON", "s", "00000000-0000-4000-8000-000000000002"), 2100));
    TEST_ASSERT_FALSE(b.teamCompleted());
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Registering), int(b.state()));
}

void test_sequence_sync_releases_ball_and_rejects_late_challenge_one_commands() {
    for (bool clues : {false, true}) {
        quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
        started(s);
        if (clues) {
            s.cluesReached();
            TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Clues), int(s.state()));
        }
        accepted(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a5", "SEQUENCE", "WAIT"), 100));
        TEST_ASSERT_FALSE(s.playing());
        TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Assigned), int(s.state()));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("GAME_START"), 200)));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
            int(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a6", "STARTED", "CLUES"), 300)));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
            int(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a7", "STARTED", "BALL"), 300)));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, celebrateFrame(), 300)));
        TEST_ASSERT_TRUE(tx(s, 300).empty());
        TEST_ASSERT_EQUAL_UINT32(0, celebrationWrites);
        TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Assigned), int(s.state()));
        TEST_ASSERT_FALSE(s.playing());

        quest::Session rebooted(Hardware, "1111111111111111", 1, save, saveReboot, saveEnd, saveCelebration);
        TEST_ASSERT_TRUE(rebooted.restore(saved));
        TEST_ASSERT_FALSE(rebooted.playing());
        accepted(rx(rebooted, vectors.at("BEACON")));
        TEST_ASSERT_FALSE(tx(rebooted).empty());
        accepted(rx(rebooted, modify("HELLO_ACK", "b", "1111111111111111")));
        const auto syncRequest = tx(rebooted);
        TEST_ASSERT_TRUE(syncRequest.find("\"SYNC_REQUEST\"") != std::string::npos);
        accepted(rx(rebooted, syncFrame("00000000-0000-4000-8000-0000000000a8", "SEQUENCE", "WAIT"), 100));
        TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Assigned), int(rebooted.state()));
        TEST_ASSERT_FALSE(rebooted.playing());
        TEST_ASSERT_FALSE(rebooted.teamCompleted());
        TEST_ASSERT_FALSE(rebooted.celebrating());
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(rebooted, vectors.at("GAME_START"), 200)));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(rebooted, celebrateFrame(), 200)));
        TEST_ASSERT_TRUE(tx(rebooted, 200).empty());
        TEST_ASSERT_EQUAL_UINT32(0, celebrationWrites);
    }
}

void test_race_activation_is_durable_targeted_and_idempotent() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration, saveRace);
    assigned(s);
    char shakeBytes[quest::RadioLimit + 1];
    size_t shakeLength = 0;
    TEST_ASSERT_FALSE(s.shake(shakeBytes, shakeLength));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, raceFrame)));
    accepted(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a4", "SEQUENCE", "WAIT")));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign), int(rx(s, update(raceFrame, "to", "0011223344556688"))));
    raceStorageWorks = false;
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::StorageError), int(rx(s, raceFrame)));
    TEST_ASSERT_FALSE(s.raceActive());
    raceStorageWorks = true;
    accepted(rx(s, raceFrame, 100, 500));
    TEST_ASSERT_TRUE(s.raceActive());
    const unsigned stored = raceWrites;
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, raceFrame, 200, 0)));
    TEST_ASSERT_TRUE(tx(s, 200).empty());
    const auto ack = tx(s, 600);
    TEST_ASSERT_TRUE(ack.find("\"RACE_ACK\"") != std::string::npos);
    TEST_ASSERT_EQUAL_STRING(ack.c_str(), tx(s, 750).c_str());
    TEST_ASSERT_EQUAL_UINT32(stored, raceWrites);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Conflict), int(rx(s, update(raceFrame, "id", "00000000-0000-4000-8000-000000000333"))));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("GAME_START"))));
    StaticJsonDocument<512> event;
    deserializeJson(event, ack);
    event["v"] = 1; event["t"] = "EVENT_ACK"; event.remove("id"); event.remove("n"); event["accepted"] = true;
    std::string confirmation; serializeJson(event, confirmation);
    accepted(rx(s, confirmation, 800));
    TEST_ASSERT_TRUE(tx(s, 1000).empty());
    TEST_ASSERT_TRUE(s.shake(shakeBytes, shakeLength));
    StaticJsonDocument<512> shake;
    TEST_ASSERT_FALSE(bool(deserializeJson(shake, shakeBytes, shakeLength)));
    TEST_ASSERT_EQUAL_UINT8(2, shake["v"]);
    TEST_ASSERT_EQUAL_STRING("SHAKE", shake["t"]);
    TEST_ASSERT_EQUAL_STRING("00000000-0000-4000-8000-000000000001", shake["s"]);
    TEST_ASSERT_EQUAL_STRING("aabbccddeeff0011", shake["d"]);
    TEST_ASSERT_EQUAL_STRING(Hardware, shake["h"]);
    TEST_ASSERT_EQUAL_STRING(Boot, shake["b"]);
    TEST_ASSERT_TRUE(shake["q"].as<uint32_t>() > event["q"].as<uint32_t>());
    TEST_ASSERT_EQUAL_UINT32(1, shake["n"]);
    TEST_ASSERT_EQUAL_UINT8(8, shake.size());
    const uint32_t firstShakeQ = shake["q"];
    TEST_ASSERT_TRUE(s.shake(shakeBytes, shakeLength));
    deserializeJson(shake, shakeBytes, shakeLength);
    TEST_ASSERT_TRUE(shake["q"].as<uint32_t>() > firstShakeQ);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, raceFrame, 1100)));
    TEST_ASSERT_EQUAL_STRING(ack.c_str(), tx(s, 1100).c_str());
    StaticJsonDocument<1024> idle;
    deserializeJson(idle, raceFrame); idle["id"] = "00000000-0000-4000-8000-000000000222";
    idle["n"] = 2; idle["on"] = false;
    std::string off; serializeJson(idle, off);
    accepted(rx(s, off, 1200));
    TEST_ASSERT_FALSE(s.raceActive());
    TEST_ASSERT_FALSE(s.shake(shakeBytes, shakeLength));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, raceFrame, 1300)));
    idle["n"] = 3; idle["on"] = true;
    std::string reactivation; serializeJson(idle, reactivation);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, reactivation, 1300)));
    idle["d"] = "1111111111111111";
    std::string next; serializeJson(idle, next);
    accepted(rx(s, next, 1400));
    TEST_ASSERT_EQUAL_UINT8(1, s.assignment().symbol);
    TEST_ASSERT_EQUAL_UINT32(1, writes);
    quest::Session rebooted(Hardware, "1111111111111111", 1, save, saveReboot, saveEnd, saveCelebration, saveRace);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    TEST_ASSERT_TRUE(rebooted.restoreRace(savedRace));
    TEST_ASSERT_FALSE(rebooted.raceActive());
    TEST_ASSERT_TRUE(tx(rebooted, 0).empty());
    accepted(rx(rebooted, vectors.at("BEACON")));
    TEST_ASSERT_FALSE(tx(rebooted).empty());
    accepted(rx(rebooted, modify("HELLO_ACK", "b", "1111111111111111")));
    TEST_ASSERT_FALSE(rebooted.raceActive());
    accepted(rx(rebooted, syncFrame("00000000-0000-4000-8000-0000000000a4", "SEQUENCE", "WAIT")));
    TEST_ASSERT_FALSE(rebooted.shake(shakeBytes, shakeLength));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(rebooted, next)));
    StaticJsonDocument<512> newAck;
    deserializeJson(newAck, tx(rebooted));
    TEST_ASSERT_EQUAL_STRING("1111111111111111", newAck["b"]);
    TEST_ASSERT_TRUE(newAck["q"].as<uint32_t>() > 0);
    TEST_ASSERT_TRUE(rebooted.raceActive());
    TEST_ASSERT_TRUE(rebooted.shake(shakeBytes, shakeLength));
    quest::Session ended = rebooted;
    accepted(rx(ended, endFrame, 1900));
    TEST_ASSERT_FALSE(ended.raceActive());
    TEST_ASSERT_FALSE(ended.shake(shakeBytes, shakeLength));
    idle["d"] = "2222222222222222"; idle["n"] = 5; idle["on"] = false;
    idle["id"] = "00000000-0000-4000-8000-000000000555";
    std::string missedActivationIdle; serializeJson(idle, missedActivationIdle);
    accepted(rx(rebooted, missedActivationIdle, 2000));
    TEST_ASSERT_FALSE(rebooted.raceActive());
    TEST_ASSERT_EQUAL_UINT32(5, rebooted.raceRevision());
}

void test_other_team_celebration_does_not_stop_this_buddy() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd, saveCelebration);
    started(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Foreign),
        int(rx(s, update(celebrateFrame(), "to", "0011223344556688"), 1000)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
        int(rx(s, modify("CELEBRATE", "color", "FF3B30"), 1000)));
    TEST_ASSERT_TRUE(s.playing());
    TEST_ASSERT_FALSE(s.teamCompleted());
    TEST_ASSERT_EQUAL_UINT32(0, celebrationWrites);
}

void test_final_orientation_retries_same_tuple_and_waits_for_business_ack() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    accepted(rx(s, finalVectors.at("SYNC_STATE_ORIENT"), 100));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Orient), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_ORIENT"), 110)));
    TEST_ASSERT_TRUE(s.finalLock(120));
    TEST_ASSERT_FALSE(s.finalLock(121));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::LocalLocked), int(s.finalMode()));
    TEST_ASSERT_FALSE(s.finalConfirmed());
    TEST_ASSERT_TRUE(s.finalCelebrationActive(121));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::WaitingForNextChallenge), int(s.state()));

    StaticJsonDocument<512> event;
    const std::string first = tx(s, 120);
    TEST_ASSERT_FALSE(bool(deserializeJson(event, first)));
    TEST_ASSERT_EQUAL_STRING("ORIENTATION_LOCKED", event["t"]);
    TEST_ASSERT_EQUAL_UINT32(1, event["rev"]);
    TEST_ASSERT_EQUAL_UINT32(1, event["final_rev"]);
    const uint32_t q = event["q"];
    const std::string retry = tx(s, 240);
    TEST_ASSERT_EQUAL_STRING(first.c_str(), retry.c_str());

    StaticJsonDocument<512> ack;
    deserializeJson(ack, finalVectors.at("EVENT_ACK"));
    ack["q"] = q;
    std::string ackFrame;
    serializeJson(ack, ackFrame);
    accepted(rx(s, ackFrame, 250));
    TEST_ASSERT_TRUE(s.finalConfirmed());
    TEST_ASSERT_TRUE(s.finalCelebrationActive(300));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, ackFrame, 301)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Validated), int(s.finalMode()));
    TEST_ASSERT_FALSE(s.finalCelebrationActive(3620));
    TEST_ASSERT_FALSE(s.finalLock(260));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
                          int(rx(s, finalNumber("FINAL_ORIENT", "final_rev", 4), 270)));
}

void test_final_modes_are_revision_ordered_idempotent_and_tree_wins_over_old_go() {
    quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd);
    assigned(s);
    accepted(rx(s, finalVectors.at("SYNC_STATE_ORIENT"), 100));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_ORIENT"), 110)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, finalVectors.at("FINAL_GO"), 120)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::White), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_GO"), 121)));
    s.advance(10000000);
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::White), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, finalVectors.at("FINAL_TREE"), 130)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Tree), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
                          int(rx(s, finalVectors.at("FINAL_GO"), 140)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_TREE"), 150)));
    s.advance(86400160);
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Tree), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_TREE"), 86400161)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("GAME_START"), 86400170)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale), int(rx(s, vectors.at("CELEBRATE"), 86400171)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
                          int(rx(s, finalNumber("FINAL_TREE", "final_rev", 2), 86400172)));
    const std::string whiteSync = finalVectors.at("SYNC_STATE_WHITE");
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
        int(rx(s, syncFrame("00000000-0000-4000-8000-0000000000a9", "SEQUENCE", "WAIT"), 86400173)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
        int(rx(s, update(finalNumber("SYNC_STATE_WHITE", "final_rev", 4), "id",
                         "00000000-0000-4000-8000-000000000108"), 86400174)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::White), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s,
        update(finalNumber("FINAL_GO", "final_rev", 4), "id", "00000000-0000-4000-8000-000000000109"), 86400175)));
    (void)whiteSync;
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, endFrame, 86400176)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::None), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::SessionState::Discovering), int(s.state()));
}

void test_final_go_starts_without_orientation_broadcast_or_collective_ack() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    accepted(rx(s, finalVectors.at("FINAL_GO"), 100));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::White), int(s.finalMode()));
    TEST_ASSERT_TRUE(tx(s, 100).empty());
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_GO"), 101)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, finalVectors.at("FINAL_TREE"), 110)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
                          int(rx(s, finalVectors.at("FINAL_GO"), 120)));
}

void test_final_tree_can_start_directly_and_stays_idempotent() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(s, finalVectors.at("FINAL_TREE"), 100)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Tree), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate),
                          int(rx(s, finalVectors.at("FINAL_TREE"), 101)));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
                          int(rx(s, finalVectors.at("FINAL_GO"), 102)));
}

void test_final_sync_restores_validated_white_and_tree_without_new_storage() {
    const char *modes[] = {"VALIDATED", "WHITE", "TREE"};
    const quest::FinalMode expected[] = {quest::FinalMode::Validated, quest::FinalMode::White, quest::FinalMode::Tree};
    for (unsigned index = 0; index < 3; ++index) {
        quest::Session s(Hardware, Boot, 1, save);
        assigned(s);
        std::string frame = finalVectors.at(std::string("SYNC_STATE_") + modes[index]);
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, frame, 100)));
        TEST_ASSERT_EQUAL_INT(int(expected[index]), int(s.finalMode()));
        TEST_ASSERT_FALSE(s.finalLock(200));
        TEST_ASSERT_FALSE(s.finalCelebrationActive(200));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Duplicate), int(rx(s, frame, 300)));
    }
    quest::Session rebooted(Hardware, "1111111111111111", 1, save);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    accepted(rx(rebooted, vectors.at("BEACON"), 0));
    StaticJsonDocument<512> helloAck;
    deserializeJson(helloAck, vectors.at("HELLO_ACK"));
    helloAck["b"] = "1111111111111111";
    std::string helloAckFrame;
    serializeJson(helloAck, helloAckFrame);
    accepted(rx(rebooted, helloAckFrame, 1));
    TEST_ASSERT_TRUE(tx(rebooted, 1).find("SYNC_REQUEST") != std::string::npos);
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(rebooted, finalVectors.at("SYNC_STATE_TREE"), 2)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Tree), int(rebooted.finalMode()));
    TEST_ASSERT_FALSE(rebooted.finalLock(3));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Stale),
        int(rx(rebooted, syncFrame("00000000-0000-4000-8000-0000000000a9", "SEQUENCE", "WAIT"), 4)));
}

void test_final_orientation_transitions_cancel_and_reboot_before_ack_resyncs() {
    const char *cancels[] = {"FINAL_GO", "FINAL_TREE", nullptr};
    for (const char *cancel : cancels) {
        quest::Session s(Hardware, Boot, 1, save, saveReboot, saveEnd);
        assigned(s);
        accepted(rx(s, finalVectors.at("SYNC_STATE_ORIENT"), 100));
        TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                              int(rx(s, cancel ? finalVectors.at(cancel) : endFrame, 110)));
        TEST_ASSERT_FALSE(s.finalLock(120));
        TEST_ASSERT_TRUE(tx(s, 120).find("ORIENTATION_LOCKED") == std::string::npos);
        TEST_ASSERT_TRUE(tx(s, 500).find("ORIENTATION_LOCKED") == std::string::npos);
    }

    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    accepted(rx(s, finalVectors.at("SYNC_STATE_ORIENT"), 100));
    TEST_ASSERT_TRUE(s.finalLock(120));
    TEST_ASSERT_TRUE(tx(s, 120).find("ORIENTATION_LOCKED") != std::string::npos);

    quest::Session rebooted(Hardware, "1111111111111111", 1, save);
    TEST_ASSERT_TRUE(rebooted.restore(saved));
    accepted(rx(rebooted, vectors.at("BEACON"), 0));
    StaticJsonDocument<512> helloAck;
    deserializeJson(helloAck, vectors.at("HELLO_ACK"));
    helloAck["b"] = "1111111111111111";
    std::string helloAckFrame;
    serializeJson(helloAck, helloAckFrame);
    accepted(rx(rebooted, helloAckFrame, 1));
    TEST_ASSERT_TRUE(tx(rebooted, 1).find("SYNC_REQUEST") != std::string::npos);
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::None), int(rebooted.finalMode()));
    TEST_ASSERT_FALSE(rebooted.finalLock(2));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted),
                          int(rx(rebooted, finalVectors.at("SYNC_STATE_ORIENT"), 3)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Orient), int(rebooted.finalMode()));
    TEST_ASSERT_TRUE(rebooted.finalLock(4));
    TEST_ASSERT_FALSE(rebooted.finalLock(5));
    StaticJsonDocument<512> event;
    TEST_ASSERT_FALSE(bool(deserializeJson(event, tx(rebooted, 5))));
    TEST_ASSERT_EQUAL_STRING("ORIENTATION_LOCKED", event["t"]);
    TEST_ASSERT_EQUAL_UINT32(1, event["final_rev"]);
}

void test_final_chain_orient_validated_white_tree_and_check_mark_shape() {
    quest::Session s(Hardware, Boot, 1, save);
    assigned(s);
    uint32_t pixels[64];
    s.renderWaiting(0, pixels);
    // Content-space check mark (x right, y down): vertex at the bottom, long arm rising to the right.
    const unsigned check[] = {25, 34, 43, 36, 29, 22};
    for (unsigned pixel : check) { TEST_ASSERT_TRUE(pixels[pixel] != 0); }
    unsigned lit = 0;
    for (uint32_t pixel : pixels) { if (pixel) { ++lit; } }
    TEST_ASSERT_EQUAL_UINT(6, lit);

    accepted(rx(s, finalVectors.at("SYNC_STATE_ORIENT"), 100));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Orient), int(s.finalMode()));
    TEST_ASSERT_TRUE(s.finalLock(120));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::LocalLocked), int(s.finalMode()));
    StaticJsonDocument<512> event;
    TEST_ASSERT_FALSE(bool(deserializeJson(event, tx(s, 120))));
    StaticJsonDocument<512> ack;
    deserializeJson(ack, finalVectors.at("EVENT_ACK"));
    ack["q"] = event["q"];
    std::string ackFrame;
    serializeJson(ack, ackFrame);
    accepted(rx(s, ackFrame, 200));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Validated), int(s.finalMode()));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, finalVectors.at("FINAL_GO"), 300)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::White), int(s.finalMode()));
    TEST_ASSERT_FALSE(s.finalLock(310));
    TEST_ASSERT_EQUAL_INT(int(quest::ReceiveResult::Accepted), int(rx(s, finalVectors.at("FINAL_TREE"), 400)));
    TEST_ASSERT_EQUAL_INT(int(quest::FinalMode::Tree), int(s.finalMode()));
    TEST_ASSERT_FALSE(s.finalLock(410));
    TEST_ASSERT_TRUE(tx(s, 500).find("ORIENTATION_LOCKED") == std::string::npos);
}
}

void setUp() {
    writes = 0;
    storageWorks = true;
    rebootWrites = 0;
    rebootStorageWorks = true;
    endStorageWorks = true;
    celebrationWrites = 0;
    celebrationStorageWorks = true;
    raceWrites = 0;
    raceStorageWorks = true;
}
void tearDown() {}
int main(int argc, char **argv) {
    if (argc != 3) { fprintf(stderr, "Pass shared contract and four-member fixture paths\n"); return 2; }
    std::ifstream fourInput(argv[2]);
    if (!std::getline(fourInput, fourAssignment)) { return 2; }
    if (!fourAssignment.empty() && fourAssignment.back() == '\r') { fourAssignment.pop_back(); }
    std::ifstream input(argv[1]);
    const std::string fixturePath(argv[1]);
    std::string line;
    std::ifstream finalInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "final-v1.jsonl");
    while (std::getline(finalInput, line)) {
        if (!line.empty() && line.back() == '\r') { line.pop_back(); }
        StaticJsonDocument<1024> doc;
        if (deserializeJson(doc, line)) { return 2; }
        const char *type = doc["t"];
        if (strcmp(type, "SYNC_STATE") == 0) {
            char key[32];
            snprintf(key, sizeof(key), "SYNC_STATE_%s", doc["mode"].as<const char *>());
            finalVectors[key] = line;
        } else { finalVectors[type] = line; }
    }
    std::ifstream rebootInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "reboot-v1.jsonl");
    if (!std::getline(rebootInput, rebootFrame)) return 2;
    if (!rebootFrame.empty() && rebootFrame.back() == '\r') rebootFrame.pop_back();
    std::ifstream endInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "session-lifecycle-v1.jsonl");
    if (!std::getline(endInput, endFrame)) return 2;
    if (!endFrame.empty() && endFrame.back() == '\r') endFrame.pop_back();
    std::ifstream raceInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "challenge-2-v2.jsonl");
    if (!std::getline(raceInput, raceFrame)) return 2;
    if (!raceFrame.empty() && raceFrame.back() == '\r') raceFrame.pop_back();
    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') { line.pop_back(); }
        StaticJsonDocument<1024> doc;
        if (deserializeJson(doc, line)) { return 2; }
        const char *type = doc["t"];
        vectors[type] = line;
    }
    if (vectors.size() < 12) { fprintf(stderr, "Missing shared vectors\n"); return 2; }
    UNITY_BEGIN();
    RUN_TEST(test_identity_is_factory_mac_in_byte_order);
    RUN_TEST(test_four_member_assignment_and_restore);
    RUN_TEST(test_shared_vectors_drive_registration_assignment_and_start);
    RUN_TEST(test_hello_jitter_backoff_and_wrap);
    RUN_TEST(test_assignment_validation_conflicts_and_persistence_failure);
    RUN_TEST(test_personal_symbol_ids_persist_and_restore_without_reattribution);
    RUN_TEST(test_bad_session_target_boot_sequence_and_unknown_types);
    RUN_TEST(test_event_retries_bounded_and_rearmed_by_duplicate);
    RUN_TEST(test_reboot_requires_server_sync_and_never_starts_from_nvs);
    RUN_TEST(test_lobby_frames_and_liveness);
    RUN_TEST(test_assigned_lobby_keeps_checkmark_and_hides_team_identity);
    RUN_TEST(test_strict_envelopes_and_ack_rejection);
    RUN_TEST(test_presence_all_phases_jitter_wrap_and_link_recovery);
    RUN_TEST(test_manual_reboot_is_persisted_targeted_and_never_replayed);
    RUN_TEST(test_recovery_keeps_business_event_and_event_ack_never_acks_itself);
    RUN_TEST(test_pending_sync_recovery_keeps_its_event_identity);
    RUN_TEST(test_end_is_durable_clears_only_session_and_never_reboots);
    RUN_TEST(test_foreign_beacon_requests_authority_without_switching_active_session);
    RUN_TEST(test_game_start_ack_jitter_is_not_collapsed_by_broadcast_repetitions);
    RUN_TEST(test_targeted_celebration_is_durable_bounded_and_waits_for_next_phase);
    RUN_TEST(test_team_victory_interrupts_an_unfinished_ball);
    RUN_TEST(test_team_victory_replaces_clues_and_letter_display);
    RUN_TEST(test_waiting_tree_is_team_colored_pulsed_and_never_red_center);
    RUN_TEST(test_presence_continues_during_ball_victory_animation);
    RUN_TEST(test_reboot_after_victory_restores_waiting_without_replay);
    RUN_TEST(test_next_phase_and_new_session_release_team_victory);
    RUN_TEST(test_sequence_sync_releases_ball_and_rejects_late_challenge_one_commands);
    RUN_TEST(test_other_team_celebration_does_not_stop_this_buddy);
    RUN_TEST(test_race_activation_is_durable_targeted_and_idempotent);
    RUN_TEST(test_final_orientation_retries_same_tuple_and_waits_for_business_ack);
    RUN_TEST(test_final_modes_are_revision_ordered_idempotent_and_tree_wins_over_old_go);
    RUN_TEST(test_final_go_starts_without_orientation_broadcast_or_collective_ack);
    RUN_TEST(test_final_tree_can_start_directly_and_stays_idempotent);
    RUN_TEST(test_final_sync_restores_validated_white_and_tree_without_new_storage);
    RUN_TEST(test_final_orientation_transitions_cancel_and_reboot_before_ack_resyncs);
    RUN_TEST(test_final_chain_orient_validated_white_tree_and_check_mark_shape);
    return UNITY_END();
}
