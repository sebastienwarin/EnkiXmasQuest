#include "Gateway.h"
#include "OrderedRx.h"
#include "Session.h"
#include <ArduinoJson.h>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>
#include <cstring>
#include <cstdio>
#include <thread>
#include <mutex>
#include <atomic>

#define CHECK(value) do { if (!(value)) { throw std::runtime_error(std::string(__func__) + ":" + std::to_string(__LINE__) + ": " #value); } } while (false)

namespace {
std::vector<std::string> vectors;
std::vector<std::string> usbVectors;
std::string fourAssignment;
std::string rebootFrame;
std::vector<std::string> lifecycleVectors;
std::vector<std::string> raceVectors;
std::vector<std::string> finalVectors;
std::vector<std::string> sent;
bool driverReady = true;
std::vector<gateway::ActivationQuota> savedQuotas(gateway::DeviceLimit);
bool quotaStorageWorks = true;
bool saveQuota(size_t index, const gateway::ActivationQuota &quota) {
    if (!quotaStorageWorks) { return false; }
    savedQuotas[index] = quota;
    return true;
}
const uint8_t source[6] = {0x11, 0x22, 0x33, 0x44, 0x55, 0x66};
const char *boot = "8899aabbccddeeff";

bool send(const char *bytes, size_t length) {
    CHECK(length <= gateway::RadioLimit);
    sent.emplace_back(bytes, length);
    return driverReady;
}
std::string encode(JsonVariantConst obj) {
    std::string result;
    serializeJson(obj, result);
    return result;
}
std::string vector(const char *type, const std::vector<std::string> &items = vectors) {
    for (const auto &line : items) {
        DynamicJsonDocument doc(2048);
        CHECK(!deserializeJson(doc, line));
        if (strcmp(doc["t"], type) == 0) { return line; }
    }
    throw std::runtime_error(std::string("Missing fixture: ") + type);
}
std::string milestoneEventAck() {
    for (const auto &line : vectors) {
        DynamicJsonDocument doc(1024);
        CHECK(!deserializeJson(doc, line));
        if (strcmp(doc["t"], "EVENT_ACK") == 0 && !doc.containsKey("round")) { return line; }
    }
    throw std::runtime_error("Missing fixture: milestone EVENT_ACK");
}
std::vector<std::string> drain(gateway::Gateway &core) {
    std::vector<std::string> result;
    char bytes[gateway::LineLimit + 2];
    size_t length;
    while (core.output(bytes, length)) {
        CHECK(length <= gateway::LineLimit + 1);
        CHECK(bytes[length - 1] == '\n');
        result.emplace_back(bytes, length - 1);
    }
    return result;
}
bool contains(const std::vector<std::string> &lines, const char *text) {
    for (const auto &line : lines) { if (line.find(text) != std::string::npos) { return true; } }
    return false;
}
void serial(gateway::Gateway &core, const std::string &line, uint32_t now = 0, bool cr = false) {
    for (char byte : line) { core.serialByte(byte, now); }
    if (cr) { core.serialByte('\r', now); }
    core.serialByte('\n', now);
}
void sync(gateway::Gateway &core) {
    driverReady = true;
    sent.clear();
    core.begin(true);
    drain(core);
    serial(core, vector("HOST_SYNC"));
    CHECK(contains(drain(core), "SYNCED"));
}
std::string uuid(unsigned value) {
    char text[37];
    snprintf(text, sizeof(text), "00000000-0000-4000-8000-%012x", value);
    return text;
}
std::string host(const std::string &frame, unsigned id = 100) {
    DynamicJsonDocument doc(2048), radio(1536);
    CHECK(!deserializeJson(radio, frame));
    doc["v"] = radio["v"]; doc["t"] = "HOST_RADIO_TX"; doc["id"] = uuid(id);
    doc["frame"] = radio.as<JsonObjectConst>();
    return encode(doc.as<JsonVariantConst>());
}
std::string changed(const std::string &line, const char *key, const char *value) {
    DynamicJsonDocument doc(2048);
    CHECK(!deserializeJson(doc, line));
    doc[key] = value;
    return encode(doc.as<JsonVariantConst>());
}
void rx(gateway::Gateway &core, const std::string &frame, uint32_t now = 0) {
    core.receive(source, frame.data(), frame.size(), now);
}
void celebrationRoute() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    const std::string frame = vector("CELEBRATE");
    DynamicJsonDocument doc(1024);
    CHECK(!deserializeJson(doc, frame));
    CHECK(strcmp(doc["to"], "*") != 0);
    serial(core, host(frame, 811));
    CHECK(contains(drain(core), "QUEUED"));
    core.tick(0, 0);
    core.tick(1, 0);
    CHECK(sent.size() == 2 && sent[1] == frame);
    rx(core, vector("CELEBRATE_ACK"), 2);
    CHECK(contains(drain(core), "CELEBRATE_ACK"));
    serial(core, host(changed(frame, "to", "*"), 812));
    CHECK(contains(drain(core), "INVALID_FRAME"));
}
void finalRoutes() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    const std::string orient = vector("FINAL_ORIENT", finalVectors);
    const std::string go = vector("FINAL_GO", finalVectors);
    const std::string tree = vector("FINAL_TREE", finalVectors);
    serial(core, host(orient, 1801));
    CHECK(contains(drain(core), "QUEUED"));
    size_t before = sent.size();
    for (uint32_t now : {0, 1, 101, 201}) { core.tick(now, 0); drain(core); }
    size_t transmissions = 0;
    for (size_t index = before; index < sent.size(); ++index) { if (sent[index] == orient) ++transmissions; }
    CHECK(transmissions == 3);

    serial(core, host(go, 1802));
    CHECK(contains(drain(core), "QUEUED"));
    before = sent.size();
    for (uint32_t now : {202, 302, 402}) { core.tick(now, 0); drain(core); }
    transmissions = 0;
    for (size_t index = before; index < sent.size(); ++index) { if (sent[index] == go) ++transmissions; }
    CHECK(transmissions == 3);

    serial(core, host(tree, 1803));
    CHECK(contains(drain(core), "QUEUED"));
    before = sent.size();
    for (uint32_t now : {403, 503, 603}) { core.tick(now, 0); drain(core); }
    transmissions = 0;
    for (size_t index = before; index < sent.size(); ++index) { if (sent[index] == tree) ++transmissions; }
    CHECK(transmissions == 3);

    rx(core, vector("ORIENTATION_LOCKED", finalVectors), 31);
    const auto received = drain(core);
    CHECK(contains(received, "\"t\":\"RADIO_RX\""));
    CHECK(contains(received, "ORIENTATION_LOCKED"));
    serial(core, host(changed(go, "final_rev", "0"), 1804));
    CHECK(contains(drain(core), "INVALID_FRAME"));
    serial(core, host(changed(go, "extra", "1"), 1805));
    CHECK(contains(drain(core), "INVALID_FRAME"));
}
void fourMembers() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    serial(core, host(fourAssignment));
    CHECK(contains(drain(core), "QUEUED"));
    core.tick(1, 0);
    core.tick(2, 0);
    CHECK(contains(sent, fourAssignment.c_str()));
    DynamicJsonDocument doc(1024);
    CHECK(!deserializeJson(doc, fourAssignment));
    doc["size"] = 3;
    serial(core, host(encode(doc.as<JsonVariantConst>()), 101));
    CHECK(contains(drain(core), "INVALID_FRAME"));
}
void framing() {
    gateway::Gateway core(1, boot, send);
    core.begin(true); drain(core);
    for (char c : vector("HOST_SYNC")) { core.serialByte(c, 0); }
    CHECK(!*core.session());
    core.serialByte('\r', 0); core.serialByte('\n', 0);
    CHECK(contains(drain(core), "SYNCED"));
    const std::vector<std::string> bad = {
        "", "[]", "{\"v\":1,\"t\":\"HOST_STATUS\"}x", " {\"v\":1,\"t\":\"HOST_STATUS\"}",
        "{\"v\":1, \"t\":\"HOST_STATUS\"}", "{\"v\":1.0,\"t\":\"HOST_STATUS\"}",
        "{\"v\":1,\"v\":1,\"t\":\"HOST_STATUS\"}", "{\"v\":2,\"t\":\"HOST_STATUS\"}",
        "{\"v\":1,\"t\":\"HOST_STATUS\",\"extra\":[]}", "{\"v\":1,\"t\":\"UNKNOWN\"}",
        "{\"v\":1,\"t\":\"HOST_STATUS\\u0000\"}", std::string("\xef\xbb\xbf") + vector("HOST_SYNC"),
        std::string("{\"v\":1,\"t\":\"HOST_STATUS\"}") + std::string(1, '\0')
    };
    for (const auto &line : bad) {
        serial(core, line);
        CHECK(contains(drain(core), "TRANSPORT_ERROR"));
    }
    serial(core, std::string(1025, 'x'));
    CHECK(contains(drain(core), "LINE_TOO_LONG"));
    serial(core, std::string(1024, 'x'));
    const auto exact = drain(core);
    CHECK(contains(exact, "INVALID_JSON") && !contains(exact, "LINE_TOO_LONG"));
    serial(core, "{\"v\":1,\"t\":\"HOST_STATUS\"}", 0, true);
    CHECK(contains(drain(core), "GATEWAY_READY"));
    CHECK(sent.empty());
}
void usbFixtures() {
    gateway::Gateway core(1, boot, send);
    driverReady = true; sent.clear();
    core.begin(true);
    CHECK(drain(core) == std::vector<std::string>{vector("GATEWAY_READY", usbVectors)});
    core.tick(2000, 0);
    CHECK(drain(core) == std::vector<std::string>{vector("HEARTBEAT", usbVectors)});
    serial(core, vector("HOST_SYNC"), 2000);
    CHECK(drain(core) == std::vector<std::string>{vector("HOST_SYNC_RESULT", usbVectors)});
    serial(core, vector("HOST_RADIO_TX"), 2000);
    CHECK(drain(core) == std::vector<std::string>{vector("RADIO_TX_RESULT", usbVectors)});
    core.tick(2000, 0); // BEACON.
    core.tick(2001, 0);
    CHECK(drain(core) == std::vector<std::string>{vector("RADIO_TX_STATUS", usbVectors)});
    rx(core, vector("HELLO"), 100);
    CHECK(drain(core) == std::vector<std::string>{vector("RADIO_RX", usbVectors)});
    serial(core, vector("HOST_DEVICES", usbVectors));
    const auto devices = drain(core);
    CHECK(devices.size() == 2);
    CHECK(devices[0] == vector("DEVICE_STATUS", usbVectors));
    CHECK(devices[1] == vector("DEVICES_END", usbVectors));
    serial(core, "");
    CHECK(drain(core) == std::vector<std::string>{vector("TRANSPORT_ERROR", usbVectors)});
    serial(core, vector("HOST_STATUS", usbVectors));
    CHECK(drain(core).size() == 2);
}
void discovery() {
    gateway::Gateway core(1, boot, send);
    sent.clear(); core.begin(true); drain(core);
    core.tick(1000, 0);
    CHECK(sent.empty());
    serial(core, changed(vector("HOST_SYNC"), "channel", "1"));
    CHECK(contains(drain(core), "INVALID_SYNC"));
    sync(core);
    core.tick(0, 0);
    CHECK(sent.size() == 1 && sent[0] == vector("BEACON"));
    core.tick(1599, 0); CHECK(sent.size() == 1);
    core.tick(1600, 800); CHECK(sent.size() == 2);
    core.tick(3999, 0); CHECK(sent.size() == 2);
    core.tick(4000, 0); CHECK(sent.size() == 3);
    serial(core, changed(vector("HOST_SYNC"), "s", uuid(999).c_str()));
    CHECK(contains(drain(core), "SESSION_LOCKED"));
    serial(core, vector("HOST_SYNC"));
    CHECK(contains(drain(core), "SYNCED"));
}
void fixtures() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    unsigned operation = 100;
    for (const char *type : {"HELLO_ACK", "ASSIGN", "GAME_START", "SYNC_STATE", "CELEBRATE", "EVENT_ACK"}) {
        // The last EVENT_ACK fixture is the milestone variant, not the reserved sequence variant.
        std::string frame = vector(type);
        if (strcmp(type, "EVENT_ACK") == 0) { frame = milestoneEventAck(); }
        serial(core, host(frame, operation++));
        CHECK(contains(drain(core), "QUEUED"));
    }
    for (const char *type : {"HELLO", "PRESENCE", "ASSIGN_ACK", "GAME_START_ACK", "CELEBRATE_ACK", "SYNC_REQUEST"}) {
        rx(core, vector(type));
        CHECK(contains(drain(core), "RADIO_RX"));
    }
    rx(core, vector("SHAKE"));
    CHECK(contains(drain(core), "INVALID_RADIO"));
    serial(core, host(vector("BEACON")));
    CHECK(contains(drain(core), "INVALID_FRAME"));
    serial(core, host(vector("EVENT_ACK")));
    CHECK(contains(drain(core), "INVALID_FRAME"));
}
void invalidRadio() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    for (const auto &frame : {
        std::string(251, 'x'), vector("HELLO") + " ", changed(vector("HELLO"), "h", "INVALID"),
        changed(vector("HELLO"), "b", "8899AABBCCDDEEFF"), changed(vector("HELLO"), "q", "1"),
        changed(vector("HELLO"), "fw", "\xff"), changed(vector("HELLO"), "fw", "\xc0\xaf"),
        changed(vector("HELLO"), "fw", "\xed\xa0\x80"), changed(vector("HELLO"), "fw", "\xf4\x90\x80\x80"),
        changed(vector("HELLO"), "s", uuid(999).c_str())}) {
        rx(core, frame);
        CHECK(contains(drain(core), "TRANSPORT_ERROR"));
    }
    rx(core, vector("HELLO"));
    CHECK(contains(drain(core), "\"duplicate\":false"));
    CHECK(sent.empty()); // No registration or business ACK generated by the transport.
    rx(core, changed(changed(vector("HELLO"), "b", "0000000000000001"), "fw", "1.0.\xc3\xa9"));
    CHECK(contains(drain(core), "RADIO_RX"));
}
void retryAndIds() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    serial(core, vector("HOST_RADIO_TX")); drain(core);
    serial(core, vector("HOST_RADIO_TX"));
    CHECK(contains(drain(core), "QUEUED"));
    serial(core, host(vector("ASSIGN"), 700));
    CHECK(contains(drain(core), "QUEUED"));
    serial(core, host(vector("GAME_START"), 700));
    CHECK(contains(drain(core), "ID_CONFLICT"));
    core.tick(0, 0); // BEACON first.
    core.tick(1, 400); CHECK(sent.size() == 2);
    core.tick(500, 0); CHECK(sent.size() == 2);
    core.tick(501, 0); CHECK(sent.size() == 3);
    core.tick(600, 0); CHECK(sent.size() == 3);
    core.tick(601, 0); CHECK(sent.size() == 4);
    core.tick(700, 0); CHECK(sent.size() == 4);
    CHECK(sent[1] == vector("ASSIGN") && sent[1] == sent[2] && sent[2] == sent[3]);
    serial(core, host(changed(vector("ASSIGN"), "letter", "A"), 101));
    CHECK(contains(drain(core), "ID_CONFLICT"));
    serial(core, vector("HOST_RADIO_TX"));
    CHECK(contains(drain(core), "QUEUED"));
    core.tick(701, 0); CHECK(sent.size() == 5); // Explicit same-id rearm after completion.
}
void overflowAndFailure() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    for (unsigned i = 0; i < gateway::QueueSize; ++i) {
        serial(core, host(changed(vector("GAME_START"), "id", uuid(200 + i).c_str()), 300 + i));
        CHECK(contains(drain(core), "QUEUED"));
    }
    serial(core, host(changed(vector("GAME_START"), "id", uuid(900).c_str()), 901));
    auto out = drain(core);
    CHECK(contains(out, "TX_QUEUE_FULL") && contains(out, "DRIVER_ERROR"));
    driverReady = false;
    core.tick(0, 0); drain(core);
    core.tick(1, 0);
    out = drain(core);
    CHECK(contains(out, "DRIVER_ERROR") && !contains(out, "DRIVER_ACCEPTED"));
    driverReady = true;
    gateway::Gateway failed(1, boot, send);
    failed.begin(false);
    CHECK(contains(drain(failed), "RADIO_INIT"));
    serial(failed, vector("HOST_SYNC"));
    CHECK(contains(drain(failed), "RADIO_INIT"));
}
void dedupAndDiagnostics() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    rx(core, vector("HELLO"), 100); drain(core);
    rx(core, vector("HELLO"), 200);
    CHECK(contains(drain(core), "\"duplicate\":true"));
    rx(core, changed(vector("HELLO"), "fw", "different"));
    CHECK(contains(drain(core), "EVENT_CONFLICT"));
    rx(core, changed(vector("HELLO"), "b", "0000000000000001"), 300);
    CHECK(contains(drain(core), "\"duplicate\":false"));
    serial(core, "{\"v\":1,\"t\":\"HOST_DEVICES\",\"offset\":0,\"limit\":1}");
    auto out = drain(core);
    CHECK(contains(out, "\"rx\":3") && contains(out, "\"duplicates\":1"));
    CHECK(contains(out, "\"total\":1") && contains(out, "\"b\":\"0000000000000001\""));
    core.dropped(2); drain(core);
    for (unsigned i = 0; i < 20; ++i) { serial(core, "{\"v\":1,\"t\":\"HOST_STATUS\"}"); }
    drain(core);
    serial(core, "{\"v\":1,\"t\":\"HOST_STATUS\"}");
    out = drain(core);
    CHECK(contains(out, "\"output_dropped\":24") && contains(out, "\"rx_dropped\":3"));
}
void frameBounds() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    const std::string firmware = "1.0.0" + std::string(250 - vector("HELLO").size(), 'x');
    const std::string exact = changed(vector("HELLO"), "fw", firmware.c_str());
    CHECK(exact.size() == 250);
    rx(core, exact);
    CHECK(contains(drain(core), "RADIO_RX"));
    const std::string oversized = changed(vector("HELLO"), "fw", (firmware + "x").c_str());
    CHECK(oversized.size() == 251);
    rx(core, oversized);
    CHECK(contains(drain(core), "INVALID_RADIO"));
    for (const auto &frame : {
        changed(vector("ASSIGN"), "to", "*"), changed(vector("ASSIGN"), "color", "22cc66"),
        changed(vector("ASSIGN"), "color", "000000"), changed(vector("ASSIGN"), "letter", "AB"),
        changed(vector("ASSIGN"), "dir", "NORTH"), changed(vector("ASSIGN"), "team", "too-long-team"),
        changed(vector("GAME_START"), "rev", "1"), changed(vector("SYNC_STATE"), "mode", "FINAL"),
        changed(vector("HELLO_ACK"), "accepted", "true")}) {
        serial(core, host(frame));
        CHECK(contains(drain(core), "INVALID_FRAME"));
    }
    for (const auto &field : {"rev", "pos", "size", "symbol"}) {
        DynamicJsonDocument frame(2048);
        CHECK(!deserializeJson(frame, vector("ASSIGN")));
        frame[field] = 0;
        serial(core, host(encode(frame.as<JsonVariantConst>())));
        CHECK(contains(drain(core), "INVALID_FRAME"));
        frame[field] = 2147483648U;
        serial(core, host(encode(frame.as<JsonVariantConst>())));
        CHECK(contains(drain(core), "INVALID_FRAME"));
    }
}
void pagination() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    for (unsigned i = 0; i < 70; ++i) {
        char hardware[17];
        snprintf(hardware, sizeof(hardware), "%016x", i);
        rx(core, changed(vector("HELLO"), "h", hardware), i);
        drain(core);
    }
    serial(core, "{\"v\":1,\"t\":\"HOST_DEVICES\",\"offset\":64,\"limit\":8}");
    auto out = drain(core);
    CHECK(out.size() == 7 && contains(out, "\"next\":70") && contains(out, "\"total\":70"));
    rx(core, changed(vector("HELLO"), "h", "ffffffffffffffff"));
    out = drain(core);
    CHECK(contains(out, "DEVICE_TABLE_FULL") && contains(out, "RADIO_RX"));
}
void rollover() {
    gateway::Gateway core(1, boot, send);
    sent.clear(); driverReady = true; core.begin(true); drain(core);
    const uint32_t now = UINT32_MAX - 50;
    serial(core, vector("HOST_SYNC"), now); drain(core);
    serial(core, host(vector("GAME_START")), now); drain(core);
    core.tick(now, 0); // BEACON.
    core.tick(now + 1, 0); CHECK(sent.size() == 2);
    core.tick(49, 0); CHECK(sent.size() == 2);
    core.tick(50, 0); CHECK(sent.size() == 3);
    core.tick(149, 0); CHECK(sent.size() == 3);
    core.tick(150, 0); CHECK(sent.size() == 4);
}
void manualReboot() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    serial(core, host(rebootFrame));
    CHECK(contains(drain(core), "QUEUED"));
    core.tick(0, 0); core.tick(1, 0); core.tick(101, 0); core.tick(201, 0);
    CHECK(sent.size() == 4);
    CHECK(sent.back() == rebootFrame);
    CHECK(contains(drain(core), "\"attempt\":3"));
}
void sessionLifecycle() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    serial(core, host(vector("GAME_START"), 810));
    drain(core);
    serial(core, host(vector("SESSION_END", lifecycleVectors), 810));
    CHECK(contains(drain(core), "ID_CONFLICT"));
    serial(core, host(rebootFrame, 812));
    CHECK(contains(drain(core), "QUEUED")); // Invalid END must not close or purge the session.
    serial(core, host(vector("SESSION_END", lifecycleVectors), 811));
    CHECK(contains(drain(core), "QUEUED"));
    core.tick(0, 0); core.tick(1, 0);
    CHECK(sent.size() == 2 && sent.back() == vector("SESSION_END", lifecycleVectors));
    serial(core, host(rebootFrame, 812));
    CHECK(contains(drain(core), "SESSION_ENDING"));
    const auto change = vector("HOST_SYNC", lifecycleVectors);
    serial(core, changed(change, "from", uuid(999).c_str()));
    CHECK(contains(drain(core), "SESSION_LOCKED"));
    serial(core, change);
    CHECK(contains(drain(core), "SYNCED"));
    core.tick(2, 0); core.tick(102, 0); core.tick(202, 0);
    CHECK(sent.size() == 3); // All A jobs were purged; only B's beacon remains.
    serial(core, host(rebootFrame, 813));
    CHECK(contains(drain(core), "SESSION_MISMATCH"));
    rx(core, vector("SYNC_REQUEST"));
    CHECK(contains(drain(core), "RADIO_RX"));
    rx(core, vector("SESSION_END_ACK", lifecycleVectors));
    CHECK(contains(drain(core), "RADIO_RX"));
    serial(core, host(vector("SESSION_END", lifecycleVectors), 814));
    CHECK(contains(drain(core), "QUEUED")); // Recovery of A remains possible during B.
    rx(core, vector("HELLO"));
    CHECK(contains(drain(core), "SESSION_MISMATCH")); // No arbitrary old-session traffic.
}
void raceActivation() {
    gateway::Gateway unbound(1, boot, send);
    unbound.begin(true); drain(unbound);
    rx(unbound, vector("PRESENCE"));
    CHECK(contains(drain(unbound), "SESSION_MISMATCH"));
    serial(unbound, "{\"v\":2,\"t\":\"HOST_CAPS\"}"); drain(unbound);
    unbound.tick(0, 0);
    CHECK(contains(drain(unbound), "\"lost\":0"));
    unbound.dropped(1); drain(unbound);
    unbound.tick(1000, 0);
    CHECK(contains(drain(unbound), "\"lost\":1"));
    gateway::Gateway core(1, boot, send);
    sync(core);
    serial(core, "{\"v\":2,\"t\":\"HOST_CAPS\"}");
    CHECK(contains(drain(core), "\"ordered_rx\":true"));
    serial(core, "{\"v\":2,\"t\":\"HOST_CLOCK\",\"id\":\"00000000-0000-4000-8000-000000000123\"}", 42);
    CHECK(contains(drain(core), "\"ms\":42"));
    const auto frame = vector("RACE_SET", raceVectors);
    serial(core, host(frame, 900));
    CHECK(contains(drain(core), "QUEUED"));
    for (uint32_t now : {0, 1, 101, 201}) { core.tick(now, 0); drain(core); }
    unsigned transmissions = 0;
    for (const auto &packet : sent) if (packet == frame) ++transmissions;
    CHECK(transmissions == 3);
    for (unsigned index = 0; index < 5; ++index) {
        serial(core, host(frame, 900)); drain(core);
        core.tick(301 + index * 100, 0); drain(core);
    }
    unsigned repeated = 0;
    for (const auto &packet : sent) if (packet == frame) ++repeated;
    CHECK(repeated == 3);
    rx(core, vector("RACE_ACK", raceVectors));
    auto output = drain(core);
    CHECK(contains(output, "\"v\":2,\"t\":\"RADIO_RX\""));
    CHECK(contains(output, "\"gb\":\"8899aabbccddeeff\""));
    rx(core, vector("RACE_ACK", raceVectors));
    CHECK(contains(drain(core), "\"duplicate\":true"));
    rx(core, vector("SHAKE", raceVectors));
    CHECK(contains(drain(core), "RX_UNRANKED"));
    DynamicJsonDocument idle(1024);
    CHECK(!deserializeJson(idle, frame));
    idle["n"] = 2; idle["on"] = false; idle["id"] = uuid(901);
    serial(core, host(encode(idle.as<JsonVariantConst>()), 902));
    CHECK(contains(drain(core), "QUEUED"));
    serial(core, host(frame, 900));
    CHECK(contains(drain(core), "STALE_COMMAND"));
    serial(core, host(changed(frame, "to", "*"), 904));
    CHECK(contains(drain(core), "INVALID_FRAME"));
    core.tick(2000, 0);
    CHECK(contains(drain(core), "RACE_RX_STATUS"));
}
void raceQuotaAcrossReboot() {
    savedQuotas.assign(gateway::DeviceLimit, gateway::ActivationQuota());
    gateway::Gateway first(1, boot, send, saveQuota);
    sync(first);
    const auto frame = vector("RACE_SET", raceVectors);
    serial(first, host(frame, 950)); drain(first);
    first.tick(0, 0); drain(first);
    first.tick(1, 0); drain(first);
    CHECK(savedQuotas[0].attempts == 1);
    gateway::Gateway restarted(1, "1111111111111111", send, saveQuota);
    CHECK(restarted.restoreActivationQuota(0, savedQuotas[0]));
    restarted.begin(true); drain(restarted);
    serial(restarted, vector("HOST_SYNC")); drain(restarted);
    serial(restarted, host(frame, 950)); drain(restarted);
    for (uint32_t now : {0, 1, 101, 201}) { restarted.tick(now, 0); drain(restarted); }
    CHECK(savedQuotas[0].attempts == 3);
    gateway::Gateway again(1, "2222222222222222", send, saveQuota);
    CHECK(again.restoreActivationQuota(0, savedQuotas[0]));
    again.begin(true); drain(again);
    serial(again, vector("HOST_SYNC")); drain(again);
    serial(again, host(frame, 950));
    CHECK(contains(drain(again), "\"attempt\":3"));
    for (uint32_t now : {0, 1, 101, 201}) { again.tick(now, 0); drain(again); }
    unsigned transmissions = 0;
    for (const auto &packet : sent) if (packet == frame) ++transmissions;
    CHECK(transmissions == 3);
    auto invalid = savedQuotas[0]; invalid.attempts = 4;
    CHECK(!again.restoreActivationQuota(0, invalid));
    gateway::Gateway failure(1, boot, send, saveQuota);
    sync(failure);
    serial(failure, host(frame, 951)); drain(failure);
    quotaStorageWorks = false;
    failure.tick(0, 0); drain(failure);
    failure.tick(1, 0);
    CHECK(contains(drain(failure), "RACE_STORAGE"));
    CHECK(!contains(sent, "RACE_SET"));
    quotaStorageWorks = true;
}
void orderedReception() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    gateway::OrderedRx capture;
    const auto shake = vector("SHAKE", raceVectors);
    CHECK(capture.push(source, shake.data(), shake.size(), 42));
    CHECK(capture.push(source, shake.data(), shake.size(), 42));
    gateway::OrderedRx::Packet packet;
    for (unsigned r = 1; r <= 2; ++r) {
        CHECK(capture.pop(packet)); CHECK(packet.rank == r && packet.ms == 42);
        core.receive(packet.source, packet.bytes, packet.length, packet.ms, packet.rank);
        auto output = drain(core);
        CHECK(contains(output, "\"ms\":42"));
        CHECK(contains(output, r == 1 ? "\"r\":1" : "\"r\":2"));
        CHECK(contains(output, r == 1 ? "\"duplicate\":false" : "\"duplicate\":true"));
    }
    // A separate gesture from the same Buddy keeps its own identity.
    DynamicJsonDocument next(1024);
    CHECK(!deserializeJson(next, shake)); next["q"] = next["q"].as<uint32_t>() + 1;
    const auto distinct = encode(next.as<JsonVariantConst>());
    CHECK(capture.push(source, distinct.data(), distinct.size(), 492));
    CHECK(capture.pop(packet));
    core.receive(packet.source, packet.bytes, packet.length, packet.ms, packet.rank);
    CHECK(contains(drain(core), "\"duplicate\":false"));
    const std::string bad = "{\"v\":2,\"t\":\"SHAKE\"}";
    CHECK(capture.push(source, bad.data(), bad.size(), 600)); CHECK(capture.pop(packet));
    core.receive(packet.source, packet.bytes, packet.length, packet.ms, packet.rank);
    CHECK(contains(drain(core), "\"r\":4,\"reason\":\"INVALID\""));
    for (unsigned i = 0; i < 16; ++i) CHECK(capture.push(source, shake.data(), shake.size(), 700));
    CHECK(!capture.push(source, shake.data(), shake.size(), 701));
    CHECK(capture.pop(packet));
    // No new reception can overtake a pending loss interval, even with a free slot.
    CHECK(!capture.push(source, shake.data(), shake.size(), 702));
    unsigned valid = 1, gaps = 0;
    uint32_t previous = packet.rank;
    while (capture.pop(packet)) {
        CHECK(packet.rank == ++previous);
        if (packet.gap) {
            ++gaps; core.receiveGap(packet.rank, "DROPPED");
            CHECK(contains(drain(core), "\"reason\":\"DROPPED\""));
        } else ++valid;
    }
    CHECK(valid == 16 && gaps == 2 && capture.high() == 22 && capture.lost() == 2);
    serial(core, "{\"v\":2,\"t\":\"HOST_CAPS\"}"); drain(core);
    core.receiveHighWater(capture.high()); core.tick(1000, 0);
    auto status = drain(core);
    CHECK(contains(status, "\"last_r\":22"));
    CHECK(contains(status, "\"lost\":3"));
    // USB saturation loses no hidden success: the next health signal reports it.
    for (unsigned i = 0; i < gateway::OutputSize + 1; ++i) core.receiveGap(23 + i, "INVALID");
    drain(core); core.tick(2000, 0);
    CHECK(contains(drain(core), "\"lost\":21"));
    gateway::OrderedRx wrap;
    CHECK(wrap.push(source, shake.data(), shake.size(), UINT32_MAX));
    CHECK(wrap.pop(packet) && !packet.gap);
    CHECK(wrap.push(source, shake.data(), shake.size(), 0));
    CHECK(wrap.pop(packet) && packet.gap && packet.invalid && wrap.fault());
    CHECK(wrap.push(source, shake.data(), shake.size(), 450));
    CHECK(wrap.pop(packet) && packet.gap && packet.invalid);
}
void concurrentReception() {
    gateway::OrderedRx capture;
    std::mutex callback;
    std::atomic<unsigned> finished{0};
    const auto shake = vector("SHAKE", raceVectors);
    uint32_t clock = 0;
    auto producer = [&]() {
        for (unsigned i = 0; i < 100; ++i) {
            std::lock_guard<std::mutex> guard(callback);
            capture.push(source, shake.data(), shake.size(), ++clock);
        }
        ++finished;
    };
    std::vector<std::thread> producers;
    for (unsigned i = 0; i < 14; ++i) producers.emplace_back(producer);
    uint32_t previous = 0, lastMs = 0, gaps = 0;
    while (true) {
        gateway::OrderedRx::Packet packet;
        bool retained, done;
        {
            std::lock_guard<std::mutex> guard(callback);
            retained = capture.pop(packet);
            done = finished == 14;
        }
        if (!retained) {
            if (done) break;
            std::this_thread::yield(); continue;
        }
        CHECK(packet.rank == ++previous);
        if (packet.gap) ++gaps;
        else { CHECK(packet.ms > lastMs); lastMs = packet.ms; }
    }
    for (auto &thread : producers) thread.join();
    CHECK(previous == 1400 && capture.high() == 1400 && capture.lost() == gaps);
}
bool save(const quest::Assignment &) { return true; }
void twoBuddies() {
    gateway::Gateway core(1, boot, send);
    sync(core);
    quest::Session a("0000112233445566", "0000000000000001", 1, save);
    quest::Session b("0000112233445577", "0000000000000002", 1, save);
    unsigned operation = 1000;
    size_t delivered = 0;
    unsigned assignAcks = 0, startAcks = 0, syncRequests = 0, presences = 0;
    auto pump = [&](uint32_t first, uint32_t last) {
        for (uint32_t now = first; now <= last; now += 10) {
            core.tick(now, 0);
            while (delivered < sent.size()) {
                const auto frame = sent[delivered++];
                a.receive(frame.data(), frame.size(), now, 0);
                b.receive(frame.data(), frame.size(), now, 0);
            }
            for (quest::Session *buddy : {&a, &b}) {
                char frame[251]; size_t length = 0;
                if (buddy->outgoing(now, 0, frame, length)) {
                    core.receive(source, frame, length, now);
                }
            }
            for (const auto &line : drain(core)) {
                DynamicJsonDocument doc(2048);
                CHECK(!deserializeJson(doc, line));
                if (strcmp(doc["t"], "RADIO_RX") != 0) { continue; }
                JsonObjectConst event = doc["frame"];
                const char *t = event["t"];
                if (strcmp(t, "PRESENCE") == 0) { ++presences; continue; }
                DynamicJsonDocument reply(1536);
                if (strcmp(t, "HELLO") == 0) {
                    CHECK(!deserializeJson(reply, vector("HELLO_ACK")));
                    reply["id"] = uuid(operation++); reply["to"] = event["h"];
                    reply["b"] = event["b"]; reply["q"] = event["q"];
                } else if (strcmp(t, "SYNC_REQUEST") == 0) {
                    ++syncRequests;
                    CHECK(!deserializeJson(reply, vector("ASSIGN")));
                    reply["id"] = uuid(strcmp(event["h"], "0000112233445566") == 0 ? 2000 : 2001);
                    reply["to"] = event["h"];
                } else {
                    if (strcmp(t, "ASSIGN_ACK") == 0) { ++assignAcks; }
                    else if (strcmp(t, "GAME_START_ACK") == 0) { ++startAcks; }
                    else { CHECK(false); }
                    CHECK(!deserializeJson(reply, milestoneEventAck()));
                    reply["h"] = event["h"]; reply["b"] = event["b"]; reply["q"] = event["q"];
                }
                serial(core, host(encode(reply.as<JsonVariantConst>()), operation++), now);
            }
        }
    };
    pump(0, 1500);
    CHECK(a.registered() && b.registered() && syncRequests >= 2 && assignAcks >= 2);
    CHECK(a.state() == quest::SessionState::Assigned && b.state() == quest::SessionState::Assigned);
    serial(core, host(vector("GAME_START"), operation++), 1510);
    pump(1510, 2500);
    CHECK(a.playing() && b.playing() && startAcks >= 2);
    a.cluesReached();
    serial(core, host(vector("GAME_START"), operation++), 2510);
    pump(2510, 3200);
    CHECK(a.state() == quest::SessionState::Clues); // Duplicate start never resets progress.
    const auto assignment = b.assignment();
    b = quest::Session("0000112233445577", "0000000000000003", 1, save);
    CHECK(b.restore(assignment) && !b.playing());
    pump(3210, 5000);
    CHECK(b.registered() && !b.playing());
    std::string state = changed(vector("SYNC_STATE"), "to", "0000112233445577");
    state = changed(state, "mode", "CLUES");
    serial(core, host(state, operation++), 5010);
    pump(5010, 5200);
    CHECK(b.state() == quest::SessionState::Clues);
    pump(5210, 20000);
    CHECK(presences >= 6);
    CHECK(a.state() == quest::SessionState::Clues && b.state() == quest::SessionState::Clues);
    // A Gateway reboot forgets its session; an explicit sync restores the same radio identity.
    gateway::Gateway restarted(1, "0000000000000004", send);
    restarted.begin(true); drain(restarted);
    CHECK(!*restarted.session());
    serial(restarted, vector("HOST_SYNC"));
    CHECK(contains(drain(restarted), "SYNCED"));
}
}

int main(int argc, char **argv) {
    try {
        CHECK(argc == 4);
        const std::string fixturePath(argv[1]);
        std::ifstream rebootInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "reboot-v1.jsonl");
        CHECK(bool(std::getline(rebootInput, rebootFrame)));
        if (!rebootFrame.empty() && rebootFrame.back() == '\r') rebootFrame.pop_back();
        std::ifstream lifecycleInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "session-lifecycle-v1.jsonl");
        std::string lifecycleLine;
        while (std::getline(lifecycleInput, lifecycleLine)) {
            if (!lifecycleLine.empty() && lifecycleLine.back() == '\r') lifecycleLine.pop_back();
            lifecycleVectors.push_back(lifecycleLine);
        }
        std::ifstream fourInput(argv[3]);
        std::ifstream raceInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "challenge-2-v2.jsonl");
        std::string raceLine;
        while (std::getline(raceInput, raceLine)) {
            if (!raceLine.empty() && raceLine.back() == '\r') raceLine.pop_back();
            raceVectors.push_back(raceLine);
        }
        CHECK(bool(std::getline(fourInput, fourAssignment)));
        if (!fourAssignment.empty() && fourAssignment.back() == '\r') { fourAssignment.pop_back(); }
        std::ifstream input(argv[1]);
        CHECK(input.good());
        std::string line;
        while (std::getline(input, line)) {
            if (!line.empty() && line.back() == '\r') { line.pop_back(); }
            if (!line.empty()) { vectors.push_back(line); }
        }
        std::ifstream finalInput(fixturePath.substr(0, fixturePath.find_last_of("\\/") + 1) + "final-v1.jsonl");
        while (std::getline(finalInput, line)) {
            if (!line.empty() && line.back() == '\r') { line.pop_back(); }
            if (!line.empty()) { finalVectors.push_back(line); }
        }
        std::ifstream usbInput(argv[2]);
        CHECK(usbInput.good());
        while (std::getline(usbInput, line)) {
            if (!line.empty() && line.back() == '\r') { line.pop_back(); }
            if (!line.empty()) { usbVectors.push_back(line); }
        }
        unsigned passed = 0;
        for (auto test : {framing, usbFixtures, discovery, fixtures, invalidRadio, retryAndIds,
                          overflowAndFailure, dedupAndDiagnostics, frameBounds, pagination, rollover, twoBuddies, fourMembers,
                          celebrationRoute, finalRoutes, manualReboot, sessionLifecycle, raceActivation, raceQuotaAcrossReboot,
                          orderedReception, concurrentReception}) {
            test(); ++passed;
        }
        std::cout << passed << " Gateway host tests PASS\n";
        return 0;
    } catch (const std::exception &error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
