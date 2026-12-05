#include "Hub.h"
#include "Console.h"
#include "Gateway.h"
#include <ArduinoJson.h>
#include <algorithm>
#include <assert.h>
#include <fstream>
#include <iostream>
#include <map>
#include <set>
#include <string>
#include <vector>
#include <cstring>
#include <new>

static bool failSlotAllocation = false;
static size_t allocationCountdown = 0;
void *operator new(std::size_t size, const std::nothrow_t &) noexcept {
    if (size == sizeof(virtualhub::Slot) &&
        (failSlotAllocation || (allocationCountdown && !--allocationCountdown))) {
        failSlotAllocation = false;
        return nullptr;
    }
    try { return ::operator new(size); }
    catch (const std::bad_alloc &) { return nullptr; }
}
void operator delete(void *pointer, const std::nothrow_t &) noexcept { ::operator delete(pointer); }

namespace {
const uint8_t Mac[6] = {0x24, 0x6f, 0x28, 0x12, 0x34, 0x56};
const uint8_t GatewayMac[6] = {1, 2, 3, 4, 5, 6};
std::map<std::string, std::string> fixtures;
std::map<std::string, std::string> finalFixtures;

struct MemoryStore : virtualhub::Store {
    virtualhub::Durable values[virtualhub::PrototypeLimit];
    bool present[virtualhub::PrototypeLimit] = {};
    unsigned writes[virtualhub::PrototypeLimit] = {};
    virtualhub::OperationError preparation = virtualhub::OperationError::None;
    bool migrationWritable = true;
    unsigned commits = 0;
    virtualhub::OperationError prepare(size_t) override { return preparation; }
    bool commitLoaded(size_t, const char *, const virtualhub::Durable &) override {
        ++commits;
        return migrationWritable;
    }
    bool writable = true, readable = true;
    virtualhub::LoadResult load(size_t i, const char *, virtualhub::Durable &value) override {
        if (!readable) { return virtualhub::LoadResult::Error; }
        value = values[i];
        return present[i] ? virtualhub::LoadResult::Loaded : virtualhub::LoadResult::Empty;
    }
    bool save(size_t i, const char *, const virtualhub::Durable &value) override {
        if (!writable) { return false; }
        values[i] = value;
        present[i] = true;
        ++writes[i];
        return true;
    }
};

std::string encode(const JsonDocument &doc) {
    std::string text;
    serializeJson(doc, text);
    return text;
}
std::string target(const char *type, const char *hardware) {
    StaticJsonDocument<1024> doc;
    assert(!deserializeJson(doc, fixtures.at(type)));
    doc["to"] = hardware;
    return encode(doc);
}
std::string targetFinal(const char *type, const char *hardware) {
    StaticJsonDocument<1024> doc;
    assert(!deserializeJson(doc, finalFixtures.at(type)));
    doc["to"] = hardware;
    return encode(doc);
}
bool receive(virtualhub::Hub &hub, const std::string &text, uint32_t now = 0, uint32_t random = 0,
             const uint8_t *source = GatewayMac) {
    assert(text.size() <= quest::RadioLimit);
    virtualhub::Datagram packet;
    memcpy(packet.source, source, 6);
    packet.length = uint16_t(text.size());
    memcpy(packet.bytes, text.data(), text.size());
    return hub.receive(packet, now, random);
}
std::string take(virtualhub::Hub &hub, uint32_t now, uint32_t random = 0) {
    char bytes[251];
    size_t length;
    hub.poll(now, random);
    return hub.take(now, random, bytes, length) ? std::string(bytes, length) : std::string();
}
std::string field(const std::string &text, const char *key) {
    StaticJsonDocument<1024> doc;
    const auto error = deserializeJson(doc, text);
    if (error) { std::cerr << "Invalid TX for " << key << ": [" << text << "] " << error.c_str() << "\n"; }
    assert(!error);
    const char *value = doc[key];
    assert(value);
    return value;
}
uint32_t number(const std::string &text, const char *key) {
    StaticJsonDocument<1024> doc;
    assert(!deserializeJson(doc, text));
    assert(doc[key].is<uint32_t>());
    return doc[key];
}
std::string eventAck(const std::string &event, bool accepted = true) {
    StaticJsonDocument<512> eventDoc, doc;
    assert(!deserializeJson(eventDoc, event));
    assert(!deserializeJson(doc, fixtures.at("EVENT_ACK")));
    doc["h"] = eventDoc["h"]; doc["b"] = eventDoc["b"]; doc["q"] = eventDoc["q"];
    doc["s"] = eventDoc["s"];
    doc["accepted"] = accepted;
    return encode(doc);
}
void helloAck(virtualhub::Hub &hub, const std::string &hello, uint32_t now) {
    assert(field(hello, "t") == "HELLO");
    StaticJsonDocument<512> doc;
    assert(!deserializeJson(doc, fixtures.at("HELLO_ACK")));
    doc["to"] = field(hello, "h"); doc["b"] = field(hello, "b"); doc["q"] = number(hello, "q");
    doc["s"] = field(hello, "s");
    assert(receive(hub, encode(doc), now));
}
void registered(virtualhub::Hub &hub) {
    assert(receive(hub, fixtures.at("BEACON")));
    for (size_t i = 0; i < hub.count(); ++i) {
        const uint32_t now = 5000 + uint32_t(i) * 100;
        const auto hello = take(hub, now);
        assert(field(hello, "h") == hub.slot(i)->hardware);
        assert(number(hello, "q") == 1);
        helloAck(hub, hello, now);
        // Acknowledge the sync event to avoid retries in unrelated tests.
        const auto sync = take(hub, now + 30);
        if (sync.empty()) { std::cerr << "Missing sync index=" << i << " at=" << now + 30 << "\n"; }
        assert(field(sync, "t") == "SYNC_REQUEST");
        assert(number(sync, "q") == 2);
        assert(receive(hub, eventAck(sync), now + 30));
    }
}
void assigned(virtualhub::Hub &hub, size_t i, uint32_t now) {
    StaticJsonDocument<1024> doc;
    assert(!deserializeJson(doc, target("ASSIGN", hub.slot(i)->hardware)));
    doc["pos"] = unsigned(i + 1);
    assert(receive(hub, encode(doc), now));
    const auto ack = take(hub, now);
    assert(field(ack, "t") == "ASSIGN_ACK");
    assert(receive(hub, eventAck(ack), now));
}

void identities() {
    std::set<std::string> identities;
    for (size_t i = 0; i < virtualhub::FutureLimit; ++i) {
        char h[17], again[17], other[17];
        virtualhub::hardwareId(Mac, i, h);
        virtualhub::hardwareId(Mac, i, again);
        assert(strlen(h) == 16 && !strncmp(h, "ff", 2) && !strcmp(h, again));
        assert(identities.insert(h).second);
        uint8_t second[6]; memcpy(second, Mac, 6); ++second[5];
        virtualhub::hardwareId(second, i, other);
        assert(strcmp(h, other));
    }
    char invalid[17];
    virtualhub::hardwareId(Mac, 65, invalid);
    assert(!*invalid);
}
void activation_gate() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    for (uint32_t now = 0; now < 20000; now += 10) {
        assert(!receive(hub, fixtures.at("BEACON"), now));
        assert(take(hub, now).empty());
    }
    assert(!hub.gatewayKnown() && !hub.count());
    assert(!hub.enable(0) && !hub.enable(2) && !hub.enable(66));
    assert(hub.enable(1) && hub.enable(1) && !hub.enable(4));
}
void uart_parser() {
    using virtualhub::parseCommand;
    using virtualhub::Command;
    assert(parseCommand("help").type == Command::Help);
    assert(parseCommand("status").type == Command::Status);
    assert(parseCommand("list").type == Command::List);
    assert(parseCommand("enable 4").argument == 4);
    assert(parseCommand("reboot 2").type == Command::Reboot);
    assert(parseCommand("shake 7").type == Command::Shake && parseCommand("shake 7").argument == 7);
    assert(parseCommand("race").type == Command::Race);
    assert(parseCommand("final 5").type == Command::Final && parseCommand("final 5").argument == 5);
    assert(parseCommand("final").type == Command::InvalidArgument);
    assert(parseCommand("shake-symbol T02 triangle").type == Command::ShakeSymbol);
    assert(parseCommand("shake-symbol T02 coeur").symbol == 6);
    assert(parseCommand("duel T02 T10").type == Command::SelectDuel);
    assert(parseCommand("a1").type == Command::QuickShake && parseCommand("a1").symbol == 1);
    assert(parseCommand("b7").type == Command::QuickShake && parseCommand("b7").side == 'b');
    for (const char *bad : {"enable", "enable -1", "enable 4 extra", "reboot 1x",
                            "shake", "shake 1x", "shake +1", "shake 999999999999999999999999",
                            "enable 999999999999999999999999", "status extra", "reboot +1", "help extra",
                            "race extra", "shake-symbol T02 triangle extra", "duel T02",
                            "a8", "b0"}) {
        assert(parseCommand(bad).type == Command::InvalidArgument);
    }
    assert(parseCommand("shake-symbol T02 octogone").type == Command::ShakeSymbol);
    assert(parseCommand("shake-symbol T02 octogone").symbol == 0);
    assert(parseCommand(nullptr).type == Command::Invalid);
    assert(parseCommand("unknown").type == Command::Invalid);
    assert(parseCommand(" \tenable \t4 \t").argument == 4);
    assert(parseCommand(" status \t").type == Command::Status);
}

std::string consoleText;
void captureConsole(const char *line) { consoleText += std::string(line) + "\n"; }
void uart_lines() {
    virtualhub::ConsoleLine line;
    std::vector<std::string> lines;
    for (char c : std::string("status\r\nlist\nhelp\rreboot 2\b1\r\n\n")) {
        if (line.feed(c)) { lines.emplace_back(line.text()); assert(!line.overflow()); }
    }
    assert((lines == std::vector<std::string>{"status", "list", "help", "reboot 1", ""}));
    for (unsigned i = 0; i < 63; ++i) { assert(!line.feed('a')); }
    assert(line.feed('\n') && !line.overflow() && strlen(line.text()) == 63);
    for (unsigned i = 0; i < 80; ++i) { assert(!line.feed('b')); }
    assert(line.feed('\r') && line.overflow() && strlen(line.text()) == 63);
    assert(!line.feed('\n'));
    assert(!line.feed('x') && line.feed('\n') && !line.overflow());
    assert(!strcmp(line.text(), "x"));
}
void uart_responses_and_errors() {
    using virtualhub::Command;
    using virtualhub::OperationError;
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    auto run = [&](const char *line, bool radio = true, bool overflow = false) {
        consoleText.clear();
        return virtualhub::consoleExecute(line, overflow, &hub, radio, captureConsole);
    };
    run("help");
    const auto help = consoleText.substr(std::string("> help\n").size());
    consoleText.clear();
    virtualhub::consoleHelp(captureConsole);
    assert(consoleText == help);
    run("unknown");
    assert(consoleText == "> unknown\nERROR UNKNOWN_COMMAND: command not recognized\n" + help);
    run("enable");
    assert(consoleText.find("ERROR INVALID_ARGUMENT") != std::string::npos);
    run("reboot 1");
    assert(consoleText.find("no active Buddy") != std::string::npos);
    run("enable 2", false);
    assert(consoleText.find("enable accepts only 1, 4, 10, 20, 35, 50 or 65") != std::string::npos);
    run("enable 1", false);
    assert(consoleText.find("ERROR RADIO_FAILURE") != std::string::npos && !hub.count());
    store.readable = false;
    run("enable 1");
    assert(hub.lastError() == OperationError::StorageFailure && !hub.count());
    assert(consoleText.find("ERROR STORAGE_FAILURE") != std::string::npos);
    store.readable = true;
    failSlotAllocation = true;
    run("enable 1");
    assert(!failSlotAllocation && hub.lastError() == OperationError::OutOfMemory && !hub.count());
    assert(consoleText.find("ERROR OUT_OF_MEMORY") != std::string::npos);
    run("enable 1");
    assert(consoleText.find("> enable 1\nOK: 1 virtual Buddies enabled\n") == 0);
    assert(hub.lastError() == OperationError::None);
    run("shake 1");
    assert(consoleText.find("ERROR NOT_ACTIVE: virtual Buddy #1") != std::string::npos);
    run("shake 2");
    assert(consoleText.find("ERROR INVALID_INDEX: valid range is 1..1") != std::string::npos);
    const std::string boot = hub.slot(0)->boot, hardware = hub.slot(0)->hardware;
    run("enable 1");
    assert(boot == hub.slot(0)->boot);
    run("enable 4", false);
    assert(consoleText.find("count locked at 1; physical Hub reset required") != std::string::npos);
    run("reboot 2");
    assert(consoleText.find("valid reboot indices are 1..1") != std::string::npos);
    run("reboot 0");
    assert(consoleText.find("valid reboot indices are 1..1") != std::string::npos);
    store.readable = false;
    run("reboot 1");
    assert(consoleText.find("ERROR STORAGE_FAILURE") != std::string::npos);
    assert(consoleText.find("OK:") == std::string::npos && boot == hub.slot(0)->boot);
    store.readable = true;
    failSlotAllocation = true;
    run("reboot 1");
    assert(consoleText.find("ERROR OUT_OF_MEMORY") != std::string::npos && boot == hub.slot(0)->boot);
    run("reboot 1");
    assert(consoleText.find("> reboot 1\nOK: rebooting virtual Buddy #1\n") == 0);
    assert(consoleText.find("h=" + hardware + " old_boot=" + boot + " new_boot=" + hub.slot(0)->boot) != std::string::npos);
    assert(consoleText.find("Resync: DISCOVERING") != std::string::npos);
    assert(consoleText.find("no server confirmation.") != std::string::npos);
    assert(boot != hub.slot(0)->boot && !hub.slot(0)->core.registered());
    run("reboot 1", false);
    assert(consoleText.find("local reboot complete but resync blocked") != std::string::npos);
    assert(run("status") == Command::Status && consoleText.find("> status\nOK: local status") == 0);
    assert(run("list") == Command::List && consoleText == "> list\nOK: 1 active virtual Buddies\n");
    run("enable 4", true, true);
    assert(consoleText.find("[truncated]") != std::string::npos && hub.count() == 1);
    run(" \t");
    assert(consoleText.empty());

    store.present[0] = true;
    store.values[0].assignment.revision = 1;
    virtualhub::Hub corrupt(Mac, 100, 1, store);
    consoleText.clear();
    virtualhub::consoleExecute("enable 1", false, &corrupt, true, captureConsole);
    assert(corrupt.lastError() == OperationError::StorageFailure && !corrupt.count());
    assert(consoleText.find("ERROR STORAGE_FAILURE") != std::string::npos);
    store.present[0] = false;
    store.values[0] = virtualhub::Durable();

    virtualhub::Hub four(Mac, 100, 1, store);
    consoleText.clear();
    virtualhub::consoleExecute("enable 4", false, &four, true, captureConsole);
    assert(consoleText.find("> enable 4\nOK: 4 virtual Buddies enabled\n") == 0 && four.count() == 4);
    const std::string otherBoot = four.slot(0)->boot;
    consoleText.clear();
    virtualhub::consoleExecute("reboot 2", false, &four, true, captureConsole);
    assert(consoleText.find("> reboot 2\nOK: rebooting virtual Buddy #2\n") == 0);
    assert(otherBoot == four.slot(0)->boot);

    virtualhub::Hub exhausted(Mac, UINT64_MAX, 1, store);
    consoleText.clear();
    virtualhub::consoleExecute("enable 1", false, &exhausted, true, captureConsole);
    assert(exhausted.lastError() == OperationError::BootExhausted);
    assert(consoleText.find("ERROR BOOT_EXHAUSTED") != std::string::npos);
}
void source_binding() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    assert(!receive(hub, target("ASSIGN", hub.slot(0)->hardware)));
    assert(!hub.gatewayKnown());
    std::string malformed = fixtures.at("BEACON") + " ";
    assert(!receive(hub, malformed) && !hub.gatewayKnown());
    assert(receive(hub, fixtures.at("BEACON")) && hub.gatewayKnown());
    uint8_t other[6] = {};
    assert(!receive(hub, fixtures.at("BEACON"), 10, 0, other));
    assert(hub.metrics().foreignSource == 1);
}
void independent_registration_assignment() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    registered(hub);
    std::set<std::string> boots;
    for (size_t i = 0; i < 4; ++i) {
        assert(hub.slot(i)->core.registered());
        assert(hub.slot(i)->counters.hello == 1);
        assert(boots.insert(hub.slot(i)->boot).second);
        assigned(hub, i, 5400 + uint32_t(i) * 50);
        assert(store.writes[i] == 1);
        assert(store.values[i].assignment.position == i + 1);
        assert(hub.slot(i)->counters.eventAck == 2);
        for (size_t j = i + 1; j < 4; ++j) { assert(store.writes[j] == 0); }
    }
    assert(hub.metrics().txPeak <= 4);
}
void targeted_start_and_sequence_isolation() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    registered(hub);
    for (size_t i = 0; i < 4; ++i) { assigned(hub, i, 5400 + uint32_t(i) * 50); }
    assert(receive(hub, target("GAME_START", hub.slot(2)->hardware), 5700));
    const auto ack = take(hub, 8000);
    assert(field(ack, "h") == hub.slot(2)->hardware && number(ack, "q") == 4);
    assert(receive(hub, eventAck(ack), 8000));
    for (size_t i = 0; i < 4; ++i) { assert(hub.slot(i)->core.playing() == (i == 2)); }
    for (size_t i = 0; i < 4; ++i) {
        const auto presence = take(hub, 13000 + uint32_t(i) * 50);
        const auto h = field(presence, "h");
        size_t index = 0;
        while (index < 4 && h != hub.slot(index)->hardware) { ++index; }
        assert(index < 4 && field(presence, "t") == "PRESENCE");
        assert(number(presence, "q") == (index == 2 ? 5 : 4));
        assert(store.writes[index] == 1);
    }
}
void retry_and_rejection() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub);
    const auto assign = target("ASSIGN", hub.slot(0)->hardware);
    assert(receive(hub, assign, 5100));
    const auto first = take(hub, 5100);
    assert(take(hub, 5219).empty());
    const auto retry = take(hub, 5220);
    assert(first == retry);
    assert(receive(hub, eventAck(first, false), 5220) == false);
    assert(hub.slot(0)->core.eventFailed());
    assert(receive(hub, assign, 5300));
    assert(take(hub, 5300) == first);
    assert(store.writes[0] == 1);
    assert(receive(hub, eventAck(first), 5300));
    assert(receive(hub, assign, 5400));
    assert(take(hub, 5400) == first);
    assert(store.writes[0] == 1);
}
void start_presence_no_synthetic_gameplay() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub);
    assigned(hub, 0, 5100);
    assert(receive(hub, fixtures.at("GAME_START"), 5200));
    const auto start = take(hub, 5200);
    assert(field(start, "t") == "GAME_START_ACK");
    assert(receive(hub, eventAck(start), 5200));
    assert(hub.slot(0)->core.playing());
    const auto presence = take(hub, 9000);
    assert(field(presence, "t") == "PRESENCE");
    assert(number(presence, "q") > number(start, "q"));
    assert(take(hub, 12999).empty());
    assert(field(take(hub, 13000), "t") == "PRESENCE");
    assert(store.writes[0] == 1);
    assert(hub.slot(0)->core.state() == quest::SessionState::Ball);
}
void end_new_session() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    registered(hub);
    assert(receive(hub, fixtures.at("SESSION_END"), 6000));
    for (size_t i = 0; i < 4; ++i) {
        const auto ack = take(hub, 9000 + uint32_t(i) * 50);
        assert(field(ack, "t") == "SESSION_END_ACK");
        assert(!hub.slot(i)->core.registered() && store.writes[i] == 1);
    }
    assert(!receive(hub, fixtures.at("BEACON"), 9300));
    StaticJsonDocument<512> beacon;
    deserializeJson(beacon, fixtures.at("BEACON"));
    beacon["s"] = "00000000-0000-4000-8000-000000000002";
    assert(receive(hub, encode(beacon), 9400));
    std::string hello;
    for (unsigned i = 0; i < 8; ++i) {
        hello = take(hub, 14500 + i * 30);
        if (field(hello, "t") == "HELLO") { break; }
        assert(field(hello, "t") == "SESSION_END_ACK");
    }
    assert(field(hello, "t") == "HELLO");
    assert(field(hello, "s") == "00000000-0000-4000-8000-000000000002");
}
void reboot_isolation() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    registered(hub);
    assigned(hub, 0, 5400);
    const std::string oldH = hub.slot(0)->hardware, oldB = hub.slot(0)->boot, otherB = hub.slot(1)->boot;
    const auto otherCounters = hub.slot(1)->counters;
    assert(hub.reboot(0) && !hub.reboot(4));
    assert(hub.slot(0)->hardware == oldH && hub.slot(0)->boot != oldB);
    assert(hub.slot(1)->boot == otherB && hub.slot(1)->counters.hello == otherCounters.hello);
    assert(!hub.slot(0)->core.registered() && !hub.slot(0)->core.playing());
    assert(hub.slot(0)->core.assignment().revision == 1);
    assert(receive(hub, fixtures.at("BEACON"), 5500));
    const auto hello = take(hub, 5500);
    assert(number(hello, "q") == 1 && field(hello, "b") != oldB);
    helloAck(hub, hello, 5500);
    const auto sync = take(hub, 5530);
    assert(field(sync, "t") == "SYNC_REQUEST" && number(sync, "rev") == 1);
    virtualhub::Hub restarted(Mac, 200, 1, store);
    assert(restarted.count() == 0 && take(restarted, 6000).empty());
    assert(restarted.enable(1));
    assert(oldH == restarted.slot(0)->hardware && oldB != restarted.slot(0)->boot);
    assert(!restarted.slot(0)->core.registered());
}
void durable_failure() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub);
    store.writable = false;
    assert(!receive(hub, target("ASSIGN", hub.slot(0)->hardware), 5100));
    assert(hub.slot(0)->core.assignment().revision == 0);
    assert(take(hub, 5100).empty());
    assert(hub.metrics().storageErrors == 1);
    store.readable = false;
    virtualhub::Hub failed(Mac, 200, 1, store);
    assert(!failed.enable(4) && failed.count() == 0);
}
void end_reboot_does_not_confirm_old_operations() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub); assigned(hub, 0, 5100);
    assert(receive(hub, fixtures.at("SESSION_END"), 5200));
    const std::string h = hub.slot(0)->hardware;
    assert(hub.reboot(0));
    assert(!receive(hub, fixtures.at("BEACON"), 5300));
    assert(take(hub, 10000).empty());
    assert(hub.slot(0)->hardware == h && !hub.slot(0)->core.assignment().revision);
    assert(store.writes[0] == 2);
}
void bounded_fifo() {
    virtualhub::BoundedQueue<unsigned, virtualhub::RxCapacity> queue;
    for (unsigned i = 0; i < 8; ++i) { assert(queue.push(i)); }
    assert(!queue.push(99) && queue.peak() == 8 && queue.dropped() == 1);
    for (unsigned i = 0; i < 8; ++i) { unsigned v; assert(queue.pop(v) && v == i); }
    unsigned v;
    assert(!queue.pop(v) && queue.size() == 0);
    assert(queue.push(100) && queue.pop(v) && v == 100);
}
void scheduler_jitter_and_capacity() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    assert(receive(hub, fixtures.at("BEACON")));
    hub.poll(5000, 0);
    assert(hub.metrics().txSize == 4 && hub.metrics().txPeak == 4);
    for (unsigned i = 0; i < 100; ++i) { hub.poll(5000, i); }
    assert(hub.metrics().txSize == 4);
    char bytes[251]; size_t length;
    assert(!hub.take(5000, 20, bytes, length));
    assert(!hub.take(5019, 0, bytes, length));
    assert(hub.take(5020, 20, bytes, length));
    assert(!hub.take(5069, 0, bytes, length));
    assert(hub.take(5070, 0, bytes, length));
    assert(!hub.take(5099, 0, bytes, length));
    assert(hub.take(5100, 0, bytes, length));
    assert(hub.take(5130, 0, bytes, length));
    assert(!hub.take(5160, 0, bytes, length));
}

void bounded_ack_burst_and_no_presence_writes() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub);
    const auto assign = target("ASSIGN", hub.slot(0)->hardware);
    assert(receive(hub, assign, 5100));
    uint32_t previous = 0;
    unsigned emissions = 0;
    for (uint32_t now = 5100; now < 6100; ++now) {
        assert(receive(hub, assign, now));
        const auto ack = take(hub, now, 0);
        if (!ack.empty()) {
            assert(field(ack, "t") == "ASSIGN_ACK");
            if (previous) { assert(now - previous >= 30); }
            previous = now;
            ++emissions;
        }
        assert(hub.metrics().txSize <= 1);
    }
    assert(emissions == 34 && store.writes[0] == 1);
}

void retry_budget_and_sync_restore() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub);
    assert(receive(hub, target("ASSIGN", hub.slot(0)->hardware), 5100));
    const uint32_t times[] = {5100, 5220, 5460, 5940, 6900, 8500};
    std::string first;
    for (auto now : times) {
        const auto ack = take(hub, now);
        if (first.empty()) { first = ack; }
        assert(ack == first);
    }
    const auto presence = take(hub, 10100);
    assert(field(presence, "t") == "PRESENCE" && hub.slot(0)->core.eventFailed());
    assert(hub.reboot(0));
    assert(receive(hub, fixtures.at("BEACON"), 10200));
    const auto hello = take(hub, 10200);
    helloAck(hub, hello, 10200);
    assert(field(take(hub, 10230), "t") == "SYNC_REQUEST");
    assert(receive(hub, target("SYNC_STATE", hub.slot(0)->hardware), 10300));
    assert(hub.slot(0)->core.playing());
    assert(store.writes[0] == 1);
    assert(!receive(hub, eventAck(first), 10300));
}

void race_and_celebration_restore() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub); assigned(hub, 0, 5100);
    assert(receive(hub, target("CELEBRATE", hub.slot(0)->hardware), 5200));
    const auto celebration = take(hub, 5200);
    assert(field(celebration, "t") == "CELEBRATE_ACK");
    assert(receive(hub, eventAck(celebration), 5200));
    StaticJsonDocument<512> race;
    deserializeJson(race, fixtures.at("RACE_SET"));
    race["to"] = hub.slot(0)->hardware;
    assert(receive(hub, encode(race), 5300));
    const auto ack = take(hub, 5300);
    assert(field(ack, "t") == "RACE_ACK" && number(ack, "v") == 2);
    assert(hub.slot(0)->core.raceActive());
    assert(receive(hub, eventAck(ack), 5300));
    assert(hub.reboot(0));
    assert(!hub.slot(0)->core.raceActive());
    assert(store.values[0].race.sequence == number(ack, "n"));
    assert(receive(hub, fixtures.at("SESSION_END"), 5400));
    assert(!store.values[0].race.sequence && !store.values[0].assignment.revision);
}

void gateway_accepts_same_mac_distinct_h() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(65));
    gateway::Gateway gateway(1, "1234567890abcdef", nullptr);
    gateway.begin(true);
    char output[gateway::LineLimit + 2]; size_t length;
    while (gateway.output(output, length)) {}
    StaticJsonDocument<512> sync, beacon;
    deserializeJson(sync, fixtures.at("HOST_SYNC"));
    deserializeJson(beacon, fixtures.at("BEACON"));
    sync["s"] = beacon["s"];
    sync.remove("from");
    for (char c : encode(sync) + "\n") { gateway.serialByte(c, 0); }
    while (gateway.output(output, length)) {}
    std::set<std::string> forwarded;
    assert(receive(hub, fixtures.at("BEACON")));
    for (size_t i = 0; i < hub.count(); ++i) {
        const auto hello = take(hub, 5000 + uint32_t(i) * 50);
        gateway.receive(Mac, hello.data(), hello.size(), 5000 + uint32_t(i) * 50);
        while (gateway.output(output, length)) {
            StaticJsonDocument<2048> doc;
            assert(!deserializeJson(doc, output, length));
            assert(strcmp(doc["t"], "ERROR") != 0);
            if (strcmp(doc["t"], "RADIO_RX") == 0) {
                forwarded.insert(doc["frame"]["h"].as<const char *>());
                assert(strcmp(doc["source"], "246f28123456") == 0);
                assert(strcmp(doc["frame"]["fw"], "virtual-buddy-hub-06.3c.2e") == 0);
            }
        }
    }
    assert(forwarded.size() == 65);
}

uint32_t lastDrainAt = 0;
uint32_t registerLoaded(virtualhub::Hub &hub, uint32_t start, const std::string &beacon);
std::vector<std::string> drainAcks(virtualhub::Hub &hub, const char *type, uint32_t now, size_t count = 10) {
    std::vector<std::string> events;
    std::set<std::string> identities;
    const bool ending = !strcmp(type, "SESSION_END_ACK");
    for (uint32_t at = now; at <= now + 5500 && events.size() < count; at += 10) {
        const auto event = take(hub, at);
        if (event.empty()) { continue; }
        if (field(event, "t") == "PRESENCE") { continue; }
        assert(field(event, "t") == type);
        const bool first = identities.insert(field(event, "h")).second;
        if (ending && !first) { continue; }
        assert(first);
        const bool confirmed = receive(hub, eventAck(event), at + 5);
        if (!confirmed && !ending) { std::cerr << "Rejected confirmation at=" << at << " event=" << event << "\n"; }
        // Production Session clears s on close; it does not consume EVENT_ACK for end retries.
        assert(confirmed != ending);
        events.push_back(event);
        lastDrainAt = at + 5;
    }
    if (events.size() != count) { std::cerr << "Missing " << type << " got=" << events.size() << " expected=" << count << "\n"; }
    assert(events.size() == count);
    assert(hub.metrics().txSize <= hub.count());
    if (!ending) {
        for (size_t i = 0; i < hub.count(); ++i) { assert(!hub.slot(i)->length || !hub.slot(i)->priority); }
    }
    return events;
}
void tenAssignments(virtualhub::Hub &hub, uint32_t now, const char *session = nullptr) {
    for (size_t i = 0; i < hub.count(); ++i) {
        StaticJsonDocument<1024> doc;
        assert(!deserializeJson(doc, target("ASSIGN", hub.slot(i)->hardware)));
        doc["pos"] = unsigned(i % 5 + 1);
        doc["size"] = 5;
        doc["symbol"] = unsigned(i % 5 + 1);
        doc["team"] = i < 5 ? "T02" : "T03";
        if (session) { doc["s"] = session; }
        assert(receive(hub, encode(doc), now));
    }
    const auto assignments = drainAcks(hub, "ASSIGN_ACK", now);
    for (const auto &event : assignments) { assert(number(event, "q") == 3); }
    for (size_t i = 0; i < hub.count(); ++i) {
        assert(hub.slot(i)->assigned);
        assert(hub.slot(i)->core.assignment().position == i % 5 + 1);
        assert(hub.slot(i)->core.assignment().symbol == i % 5 + 1);
    }
}
void tenThreeTeamAssignments(virtualhub::Hub &hub, uint32_t now) {
    for (size_t i = 0; i < hub.count(); ++i) {
        StaticJsonDocument<1024> doc;
        assert(!deserializeJson(doc, target("ASSIGN", hub.slot(i)->hardware)));
        const size_t group = i < 4 ? 0 : i < 8 ? 1 : 2;
        const size_t position = group == 0 ? i + 1 : group == 1 ? i - 3 : i - 7;
        doc["pos"] = unsigned(position);
        doc["size"] = 4;
        doc["symbol"] = unsigned(position);
        doc["team"] = group == 0 ? "T01" : group == 1 ? "T02" : "T03";
        assert(receive(hub, encode(doc), now));
    }
    drainAcks(hub, "ASSIGN_ACK", now);
    for (size_t i = 0; i < hub.count(); ++i) { assert(hub.slot(i)->assigned); }
}

void assignGroups(virtualhub::Hub &hub, const std::vector<size_t> &sizes,
                  const std::vector<std::string> &teams, uint32_t now) {
    assert(sizes.size() == teams.size());
    size_t index = 0;
    size_t maxSize = 0;
    for (size_t size : sizes) {
        assert(size >= 4 && size <= 7);
        if (size > maxSize) { maxSize = size; }
    }
    for (size_t position = 1; position <= maxSize; ++position) {
        for (size_t group = 0; group < sizes.size(); ++group) {
            if (position > sizes[group]) { continue; }
            StaticJsonDocument<1024> doc;
            assert(!deserializeJson(doc, target("ASSIGN", hub.slot(index)->hardware)));
            doc["team"] = teams[group];
            doc["size"] = unsigned(sizes[group]);
            doc["pos"] = unsigned(position);
            doc["symbol"] = unsigned(position);
            assert(receive(hub, encode(doc), now));
            ++index;
        }
    }
    assert(index == hub.count());
    drainAcks(hub, "ASSIGN_ACK", now, hub.count());
}

uint32_t activateGroups(virtualhub::Hub &hub, const std::vector<bool> &active,
                        uint32_t now, const char *duel = "aabbccddeeff0011") {
    assert(active.size() == hub.count());
    assert(receive(hub, fixtures.at("GAME_START"), now));
    drainAcks(hub, "GAME_START_ACK", now, hub.count());
    now = lastDrainAt + 100;
    for (size_t i = 0; i < hub.count(); ++i) {
        assert(receive(hub, target("CELEBRATE", hub.slot(i)->hardware), now));
    }
    drainAcks(hub, "CELEBRATE_ACK", now, hub.count());
    now = lastDrainAt + 100;
    for (size_t i = 0; i < hub.count(); ++i) {
        StaticJsonDocument<512> doc;
        assert(!deserializeJson(doc, target("RACE_SET", hub.slot(i)->hardware)));
        doc["d"] = duel;
        doc["on"] = active[i];
        assert(receive(hub, encode(doc), now));
    }
    drainAcks(hub, "RACE_ACK", now, hub.count());
    return lastDrainAt + 100;
}

unsigned consoleLineCount = 0;
void countConsoleLine(const char *) { ++consoleLineCount; }

void race_console_symbols_and_mapping() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(20));
    uint32_t now = registerLoaded(hub, 0, fixtures.at("BEACON"));
    assignGroups(hub, {4, 5, 7, 4}, {"T01", "T02", "T03", "T04"}, now + 100);
    std::vector<bool> active(20, false);
    for (size_t i = 0; i < 20; ++i) {
        const char *team = hub.slot(i)->core.assignment().team;
        active[i] = !strcmp(team, "T02") || !strcmp(team, "T03");
    }
    now = activateGroups(hub, active, lastDrainAt + 100);
    unsigned writes[20];
    for (size_t i = 0; i < 20; ++i) { writes[i] = store.writes[i]; assert(writes[i] >= 2); }
    const uint32_t generatedBefore = hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated;

    consoleText.clear();
    assert(virtualhub::consoleExecute("race", false, &hub, true, captureConsole, now) ==
           virtualhub::Command::Race);
    assert(consoleText.find("DUEL ACTIVE") != std::string::npos);
    assert(consoleText.find("A/B unmapped") != std::string::npos);
    assert(consoleText.find("T02 (#") != std::string::npos);
    assert(consoleText.find("T03 (#") != std::string::npos);
    assert(consoleText.find("T01 (#") != std::string::npos && consoleText.find("spectators (4)") != std::string::npos);
    assert(consoleText.find("-   Rond      (#02) ACTIVE") != std::string::npos);
    assert(consoleText.find("1 Rond, 2 Carr") != std::string::npos);

    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR DUEL_MAPPING_REQUIRED") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == generatedBefore);

    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T02 rond", false, &hub, true, captureConsole, now);
    assert(consoleText.find("OK: SHAKE queued for T02 / Rond / virtual #2") != std::string::npos);
    for (const char *symbol : {"rond", "carre", "triangle", "croix", "trait", "coeur", "etoile"}) {
        consoleText.clear();
        char command[40];
        snprintf(command, sizeof(command), "shake-symbol T03 %s", symbol);
        virtualhub::consoleExecute(command, false, &hub, true, captureConsole, now);
        assert(consoleText.find("OK: SHAKE queued for T03 / ") != std::string::npos);
    }
    for (const char *symbol : {"carre", "triangle"}) {
        consoleText.clear();
        char command[40];
        snprintf(command, sizeof(command), "shake-symbol T02 %s", symbol);
        virtualhub::consoleExecute(command, false, &hub, true, captureConsole, now);
        assert(consoleText.find("OK: SHAKE queued for T02 / ") != std::string::npos);
    }
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == generatedBefore + 10);

    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T02 octogone", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR UNKNOWN_SYMBOL") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T10 rond", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR UNKNOWN_TEAM") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T02 croix", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR QUEUE_FULL") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T01 rond", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR NOT_ACTIVE") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated ==
           generatedBefore + 10);

    consoleText.clear();
    for (uint32_t at = now; at < now + 10000 && hub.metrics().shakeSize; at += 10) {
        const auto frame = take(hub, at);
        if (frame.empty() || field(frame, "t") != "SHAKE") { continue; }
        size_t index = 0;
        while (index < hub.count() && strcmp(hub.slot(index)->hardware, field(frame, "h").c_str()) != 0) { ++index; }
        assert(index < hub.count());
        hub.radioSubmission(index, true);
    }
    assert(hub.metrics().shakeSize == 0);
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T03 etoile", false, &hub, true, captureConsole, now + 100);
    assert(consoleText.find("ERROR COOLDOWN") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("duel T05 T03", false, &hub, true, captureConsole, now + 500);
    assert(consoleText.find("manual duel mapping A=T05 B=T03") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR NO_MATCH") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("duel T02 T03", false, &hub, true, captureConsole, now + 500);
    assert(consoleText.find("manual duel mapping A=T02 B=T03") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("race", false, &hub, true, captureConsole, now + 500);
    assert(consoleText.find("a3  Triangle  (#10) ACTIVE") != std::string::npos);
    assert(consoleText.find("b7  Étoile   (#20) ACTIVE") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("b7", false, &hub, true, captureConsole, now + 500);
    assert(consoleText == "> b7\nOK b7 — T03 Étoile (#20) queued\n");
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T02 triangle", false, &hub, false, captureConsole, now + 1000);
    assert(consoleText.find("ERROR RADIO_UNAVAILABLE") != std::string::npos);

    for (size_t i = 0; i < 20; ++i) { assert(store.writes[i] == writes[i]); }
}

void final_console_queues_distinct_radio_events_and_never_fakes_ack() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    registered(hub);
    for (size_t i = 0; i < hub.count(); ++i) { assigned(hub, i, 6500 + uint32_t(i) * 100); }
    for (size_t i = 0; i < hub.count(); ++i) {
        assert(receive(hub, targetFinal("SYNC_STATE_ORIENT", hub.slot(i)->hardware), 7100 + uint32_t(i) * 100));
        assert(hub.slot(i)->core.finalMode() == quest::FinalMode::Orient);
    }

    const uint32_t generatedBefore = hub.metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)].generated;
    consoleText.clear();
    virtualhub::consoleExecute("final 5", false, &hub, true, captureConsole, 8000);
    assert(consoleText.find("requested 5, eligible 4; no events queued") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)].generated == generatedBefore);
    for (size_t i = 0; i < hub.count(); ++i) { assert(!hub.slot(i)->core.finalLockedLocally()); }

    consoleText.clear();
    virtualhub::consoleExecute("final 4", false, &hub, true, captureConsole, 8100);
    assert(consoleText.find("selected 4, queued 4; EVENT_ACK pending") != std::string::npos);
    std::set<std::string> selectedIds;
    for (size_t i = 0; i < hub.count(); ++i) {
        assert(hub.slot(i)->core.finalLockedLocally());
        selectedIds.insert(hub.slot(i)->hardware);
    }
    assert(selectedIds.size() == 4 && hub.finalConfirmedCount() == 0);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)].generated == 4);

    std::map<std::string, std::string> events;
    for (uint32_t at = 8100; at < 9000 && events.size() < 4; at += 10) {
        const auto frame = take(hub, at);
        if (frame.empty() || field(frame, "t") != "ORIENTATION_LOCKED") { continue; }
        const std::string hardware = field(frame, "h");
        assert(selectedIds.count(hardware));
        auto inserted = events.emplace(hardware, frame);
        if (!inserted.second) { assert(inserted.first->second == frame); }
        hub.driverSubmission(true);
        assert(hub.finalConfirmedCount() == 0);
    }
    assert(events.size() == 4);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)].dequeued >= 4);

    const uint32_t beforeRepeat = hub.metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)].generated;
    consoleText.clear();
    virtualhub::consoleExecute("final 4", false, &hub, true, captureConsole, 9000);
    assert(consoleText.find("requested 4, eligible 0; no events queued") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)].generated == beforeRepeat);

    const auto firstEvent = events.begin()->second;
    assert(receive(hub, eventAck(firstEvent), 9010));
    assert(hub.finalConfirmedCount() == 1);
    consoleText.clear();
    virtualhub::consoleExecute("status", false, &hub, true, captureConsole, 9020);
    assert(consoleText.find("FINAL EVENT_ACK confirmations observed: 1") != std::string::npos);
}

void race_lookup_boundaries_and_transitions() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(10));
    registered(hub);
    assignGroups(hub, {5, 5}, {"T07", "T10"}, 6500);
    unsigned writes[10];
    for (size_t i = 0; i < 10; ++i) { writes[i] = store.writes[i]; }
    consoleText.clear();
    virtualhub::consoleExecute("race", false, &hub, true, captureConsole, 7000);
    assert(consoleText.find("NO_ACTIVE_RACE: no virtual Buddy currently activated") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T07 rond", false, &hub, true, captureConsole, 7000);
    assert(consoleText.find("ERROR NOT_ACTIVE") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == 0);

    std::vector<bool> active(10, true);
    const uint32_t now = activateGroups(hub, active, lastDrainAt + 100);
    size_t match = 0;
    assert(hub.findTeamSymbol("T07", 1, match) == virtualhub::TeamSymbolResult::Found && match == 0);
    consoleText.clear();
    virtualhub::consoleExecute("duel T07 T10", false, &hub, true, captureConsole, now);
    assert(consoleText.find("OK: manual duel mapping") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now);
    assert(consoleText == "> a1\nOK a1 — T07 Rond (#01) queued\n");
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T10 rond", false, &hub, true, captureConsole, now);
    assert(consoleText.find("OK: SHAKE queued for T10 / Rond / virtual #2") != std::string::npos);

    consoleText.clear();
    virtualhub::consoleExecute("duel T07 T07", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR INVALID_ARGUMENT") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("duel T02 T10", false, &hub, true, captureConsole, now);
    assert(consoleText.find("manual duel mapping A=T02 B=T10") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR NO_MATCH") != std::string::npos);

    const auto writesBefore = store.writes[0];
    assert(hub.reboot(0));
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T07 rond", false, &hub, true, captureConsole, now + 1);
    assert(consoleText.find("ERROR NOT_ACTIVE") != std::string::npos);
    assert(store.writes[0] == writesBefore);

    StaticJsonDocument<512> idle;
    assert(!deserializeJson(idle, target("RACE_SET", hub.slot(2)->hardware)));
    idle["n"] = 2; idle["on"] = false;
    idle["id"] = "00000000-0000-4000-8000-000000000102";
    assert(receive(hub, encode(idle), now + 10));
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T07 carre", false, &hub, true, captureConsole, now + 11);
    assert(consoleText.find("ERROR NOT_ACTIVE") != std::string::npos);

    assert(receive(hub, fixtures.at("SESSION_END"), now + 20));
    consoleText.clear();
    virtualhub::consoleExecute("race", false, &hub, true, captureConsole, now + 30);
    assert(consoleText.find("NO_ACTIVE_RACE: no virtual Buddy currently activated") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now + 31);
    assert(consoleText.find("ERROR NOT_ACTIVE") != std::string::npos);
    for (size_t i = 0; i < 10; ++i) { assert(store.writes[i] >= writes[i]); }
}

void race_console_shortcuts_mixed_membership() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(10));
    const uint32_t registeredAt = registerLoaded(hub, 0, fixtures.at("BEACON"));
    assignGroups(hub, {5, 5}, {"T01", "T02"}, registeredAt + 100);
    const std::vector<bool> active = {true, true, true, false, true, true, false, true, true, false};
    const uint32_t now = activateGroups(hub, active, lastDrainAt + 100);

    consoleText.clear();
    virtualhub::consoleExecute("race", false, &hub, true, captureConsole, now);
    assert(consoleText.find("-   Triangle  (#05) ACTIVE") != std::string::npos);
    assert(consoleText.find("-   Rond      (#02) ACTIVE") != std::string::npos);
    assert(consoleText.find("-   Croix     (#08) ACTIVE") != std::string::npos);

    consoleText.clear();
    virtualhub::consoleExecute("duel T03 T02", false, &hub, true, captureConsole, now + 1);
    assert(consoleText.find("manual duel mapping A=T03 B=T02") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("race", false, &hub, true, captureConsole, now + 2);
    assert(consoleText.find("A=T03 B=T02") != std::string::npos);
    assert(consoleText.find("b1  Rond      (#02) ACTIVE") != std::string::npos);
    assert(consoleText.find("b4  Croix     (#08) ACTIVE") != std::string::npos);
    assert(consoleText.find("a1  ") == std::string::npos);

    const uint32_t generatedBefore = hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated;
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now + 3);
    assert(consoleText.find("ERROR NO_MATCH") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == generatedBefore);
    consoleText.clear();
    virtualhub::consoleExecute("b1", false, &hub, true, captureConsole, now + 4);
    assert(consoleText == "> b1\nOK b1 — T02 Rond (#02) queued\n");
    assert(std::count(consoleText.begin(), consoleText.end(), '\n') == 2);
}

void race_console_65_render_bound() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(65));
    uint32_t now = registerLoaded(hub, 0, fixtures.at("BEACON"));
    std::vector<size_t> sizes;
    std::vector<std::string> teams;
    for (size_t team = 1; team <= 10; ++team) {
        const size_t size = team <= 5 ? 7 : 6;
        sizes.push_back(size);
        char name[9];
        snprintf(name, sizeof(name), "T%02u", unsigned(team));
        teams.push_back(name);
    }
    assignGroups(hub, sizes, teams, now + 100);
    std::vector<bool> active(65, true);
    now = activateGroups(hub, active, lastDrainAt + 100);
    size_t index = 0;
    assert(hub.findTeamSymbol("T10", 6, index) == virtualhub::TeamSymbolResult::Found);
    assert(index < hub.count() && !strcmp(hub.slot(index)->core.assignment().team, "T10"));
    consoleLineCount = 0;
    virtualhub::consoleExecute("race", false, &hub, true, countConsoleLine, now);
    assert(consoleLineCount <= 80);
    assert(consoleLineCount >= 65);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == 0);
}

void ambiguous_symbol_lookup_refused() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(4));
    registered(hub);
    for (size_t i = 0; i < 4; ++i) {
        StaticJsonDocument<1024> doc;
        assert(!deserializeJson(doc, target("ASSIGN", hub.slot(i)->hardware)));
        doc["team"] = "T02";
        doc["size"] = 4;
        doc["pos"] = unsigned(i + 1);
        doc["symbol"] = unsigned(i < 2 ? 1 : i + 1);
        assert(receive(hub, encode(doc), 6500));
    }
    drainAcks(hub, "ASSIGN_ACK", 6500, 4);
    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T02 rond", false, &hub, true, captureConsole, 7000);
    assert(consoleText.find("ERROR AMBIGUOUS_MATCH") != std::string::npos);
    assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == 0);
    for (size_t i = 0; i < 4; ++i) { assert(hub.slot(i)->counters.shakeRequested == 0); }
}

void shake_symbol_matches_index_path() {
    MemoryStore symbolStore, indexStore, quickStore;
    virtualhub::Hub symbolHub(Mac, 100, 1, symbolStore);
    virtualhub::Hub indexHub(Mac, 100, 1, indexStore);
    virtualhub::Hub quickHub(Mac, 100, 1, quickStore);
    assert(symbolHub.enable(4) && indexHub.enable(4) && quickHub.enable(4));
    registered(symbolHub);
    registered(indexHub);
    registered(quickHub);
    assignGroups(symbolHub, {4}, {"T02"}, 6500);
    assignGroups(indexHub, {4}, {"T02"}, 6500);
    assignGroups(quickHub, {4}, {"T02"}, 6500);
    const uint32_t symbolNow = activateGroups(symbolHub, {true, true, true, true}, lastDrainAt + 100);
    const uint32_t indexNow = activateGroups(indexHub, {true, true, true, true}, lastDrainAt + 100);
    const uint32_t quickNow = activateGroups(quickHub, {true, true, true, true}, lastDrainAt + 100);
    const uint32_t now = std::max(symbolNow, std::max(indexNow, quickNow));
    const unsigned symbolWrites = symbolStore.writes[2];
    const unsigned indexWrites = indexStore.writes[2];
    const unsigned quickWrites = quickStore.writes[2];
    const unsigned symbolAcks = symbolHub.slot(2)->counters.eventAck;
    const unsigned indexAcks = indexHub.slot(2)->counters.eventAck;
    const unsigned quickAcks = quickHub.slot(2)->counters.eventAck;

    consoleText.clear();
    virtualhub::consoleExecute("shake-symbol T02 triangle", false, &symbolHub, true,
                               captureConsole, now);
    assert(consoleText.find("OK: SHAKE queued for T02 / Triangle / virtual #3") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("shake 3", false, &indexHub, true, captureConsole, now);
    assert(consoleText.find("OK: SHAKE queued for virtual Buddy #03") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("duel T02 T03", false, &quickHub, true, captureConsole, now);
    assert(consoleText.find("manual duel mapping A=T02 B=T03") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("a3", false, &quickHub, true, captureConsole, now + 1);
    assert(consoleText == "> a3\nOK a3 — T02 Triangle (#03) queued\n");
    assert(std::count(consoleText.begin(), consoleText.end(), '\n') == 2);

    auto takeTargetShake = [](virtualhub::Hub &hub, size_t index, uint32_t start) {
        for (uint32_t at = start; at < start + 1000; at += 10) {
            const auto frame = take(hub, at);
            if (!frame.empty() && field(frame, "t") == "SHAKE" &&
                field(frame, "h") == hub.slot(index)->hardware) { return frame; }
        }
        return std::string();
    };
    const auto symbolFrame = takeTargetShake(symbolHub, 2, now + 1);
    const auto indexFrame = takeTargetShake(indexHub, 2, now + 1);
    const auto quickFrame = takeTargetShake(quickHub, 2, now + 1);
    assert(!symbolFrame.empty() && !indexFrame.empty() && !quickFrame.empty());
    StaticJsonDocument<512> symbolDoc, indexDoc, quickDoc;
    assert(!deserializeJson(symbolDoc, symbolFrame) && !deserializeJson(indexDoc, indexFrame) &&
           !deserializeJson(quickDoc, quickFrame));
    assert(symbolDoc["t"] == "SHAKE" && indexDoc["t"] == "SHAKE" && quickDoc["t"] == "SHAKE");
    const uint32_t symbolQ = symbolDoc["q"], indexQ = indexDoc["q"], quickQ = quickDoc["q"];
    symbolDoc["q"] = 0;
    indexDoc["q"] = 0;
    quickDoc["q"] = 0;
    assert(encode(symbolDoc) == encode(indexDoc) && encode(symbolDoc) == encode(quickDoc));
    assert(symbolQ > 0 && indexQ > 0 && quickQ > 0);
    assert(symbolHub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == 1);
    assert(indexHub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == 1);
    assert(quickHub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)].generated == 1);
    assert(symbolHub.slot(2)->counters.shakeRequested == 1 && indexHub.slot(2)->counters.shakeRequested == 1 &&
           quickHub.slot(2)->counters.shakeRequested == 1);
    assert(symbolStore.writes[2] == symbolWrites && indexStore.writes[2] == indexWrites);
    assert(quickStore.writes[2] == quickWrites && symbolHub.slot(2)->counters.eventAck == symbolAcks &&
           indexHub.slot(2)->counters.eventAck == indexAcks && quickHub.slot(2)->counters.eventAck == quickAcks);
    symbolHub.radioSubmission(2, true);
    indexHub.radioSubmission(2, true);
    quickHub.radioSubmission(2, false);
    assert(symbolHub.slot(2)->counters.shakeSubmitted == 1 && indexHub.slot(2)->counters.shakeSubmitted == 1 &&
           quickHub.slot(2)->counters.shakeErrors == 1);
    assert(symbolHub.slot(2)->core.state() == quest::SessionState::WaitingForNextChallenge);
    assert(indexHub.slot(2)->core.state() == quest::SessionState::WaitingForNextChallenge);
    assert(quickHub.slot(2)->core.state() == quest::SessionState::WaitingForNextChallenge);
}

void virtual_shake_routing() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(10));
    assert(hub.requestShake(0, 100, true) == virtualhub::ShakeResult::NotActive);
    registered(hub);
    tenThreeTeamAssignments(hub, 6500);
    uint32_t now = lastDrainAt + 100;
    assert(receive(hub, fixtures.at("GAME_START"), now));
    drainAcks(hub, "GAME_START_ACK", now);
    assert(hub.requestShake(0, lastDrainAt + 1, true) == virtualhub::ShakeResult::NotActive);
    now = lastDrainAt + 100;
    for (size_t i = 0; i < 10; ++i) {
        assert(receive(hub, target("CELEBRATE", hub.slot(i)->hardware), now));
    }
    drainAcks(hub, "CELEBRATE_ACK", now);
    now = lastDrainAt + 100;
    assert(hub.requestShake(0, now, true) == virtualhub::ShakeResult::NotActive);
    for (size_t i = 0; i < 8; ++i) {
        assert(receive(hub, target("RACE_SET", hub.slot(i)->hardware), now));
    }
    const auto raceAcks = drainAcks(hub, "RACE_ACK", now, 8);
    assert(!hub.slot(8)->core.raceActive() && !hub.slot(9)->core.raceActive());
    const unsigned writes[10] = {
        store.writes[0], store.writes[1], store.writes[2], store.writes[3], store.writes[4],
        store.writes[5], store.writes[6], store.writes[7], store.writes[8], store.writes[9],
    };
    const uint32_t shakeAt = lastDrainAt + 100;
    for (size_t i = 0; i < 8; ++i) {
        assert(hub.requestShake(i, shakeAt, true) == virtualhub::ShakeResult::Queued);
    }
    assert(hub.metrics().shakeSize == 8);
    const auto acknowledgedRace = std::find_if(raceAcks.begin(), raceAcks.end(), [&](const std::string &candidate) {
        return field(candidate, "h") == hub.slot(0)->hardware;
    });
    assert(acknowledgedRace != raceAcks.end());
    assert(receive(hub, eventAck(*acknowledgedRace), shakeAt + 1));
    assert(hub.metrics().shakeSize == 8);
    assert(hub.requestShake(0, shakeAt, true) == virtualhub::ShakeResult::TxBusy);
    assert(hub.requestShake(8, shakeAt, true) == virtualhub::ShakeResult::NotActive);
    assert(hub.requestShake(9, shakeAt, true) == virtualhub::ShakeResult::NotActive);
    assert(receive(hub, target("RACE_SET", hub.slot(8)->hardware), shakeAt + 2, 40));
    std::string criticalAck;
    for (uint32_t at = shakeAt + 2; at < shakeAt + 1000 && criticalAck.empty(); at += 10) {
        const auto frame = take(hub, at);
        if (frame.empty()) { continue; }
        assert(field(frame, "t") != "SHAKE");
        if (field(frame, "t") != "RACE_ACK") { continue; }
        criticalAck = frame;
    }
    assert(!criticalAck.empty() && receive(hub, eventAck(criticalAck), shakeAt + 1000));
    assert(hub.metrics().shakeSize == 8);

    std::map<std::string, std::string> shakes;
    for (uint32_t at = shakeAt; at < shakeAt + 5000 && shakes.size() < 8; at += 10) {
        const auto frame = take(hub, at);
        if (frame.empty() || field(frame, "t") != "SHAKE") { continue; }
        const size_t index = size_t(std::stoul(field(frame, "h").substr(14), nullptr, 16) - 1);
        assert(index < 8);
        hub.radioSubmission(index, true);
        assert(shakes.emplace(field(frame, "h"), frame).second);
        StaticJsonDocument<512> doc;
        assert(!deserializeJson(doc, frame));
        assert(doc.size() == 8 && doc["v"] == 2 && doc["t"] == "SHAKE");
        assert(doc["h"] == hub.slot(index)->hardware && doc["b"] == hub.slot(index)->boot);
        assert(doc["s"] == hub.slot(index)->core.sessionId());
        assert(doc["d"] == field(fixtures.at("RACE_SET"), "d"));
        assert(doc["n"] == hub.slot(index)->core.raceRevision());
        const auto ack = std::find_if(raceAcks.begin(), raceAcks.end(), [&](const std::string &candidate) {
            return field(candidate, "h") == hub.slot(index)->hardware;
        });
        assert(ack != raceAcks.end() && uint32_t(doc["q"]) > number(*ack, "q"));
        assert(!receive(hub, eventAck(frame), at));
    }
    assert(shakes.size() == 8 && hub.metrics().shakeSize == 0);
    for (size_t i = 0; i < 8; ++i) {
        assert(hub.slot(i)->counters.shakeSubmitted == 1);
        assert(store.writes[i] == writes[i]);
        assert(hub.requestShake(i, shakeAt + 100, true) == virtualhub::ShakeResult::Cooldown);
    }
    assert(hub.slot(8)->counters.shakeRefused == 1 && hub.slot(9)->counters.shakeRefused == 1);

    assert(hub.requestShake(0, shakeAt + 450, true) == virtualhub::ShakeResult::Queued);
    assert(hub.requestShake(1, shakeAt + 450, true) == virtualhub::ShakeResult::Queued);
    std::map<std::string, std::string> nextShakes;
    for (uint32_t at = shakeAt + 450; at < shakeAt + 1500 && nextShakes.size() < 2; at += 10) {
        const auto frame = take(hub, at);
        if (!frame.empty() && field(frame, "t") == "SHAKE") {
            const size_t index = field(frame, "h") == hub.slot(0)->hardware ? 0 : 1;
            hub.radioSubmission(index, true);
            assert(nextShakes.emplace(field(frame, "h"), frame).second);
        }
    }
    for (size_t i = 0; i < 2; ++i) {
        assert(nextShakes.count(hub.slot(i)->hardware));
        assert(number(nextShakes.at(hub.slot(i)->hardware), "q") >
               number(shakes.at(hub.slot(i)->hardware), "q"));
        assert(hub.slot(i)->counters.shakeSubmitted == 2);
    }
    assert(hub.requestShake(0, shakeAt + 899, true) == virtualhub::ShakeResult::Cooldown);
    assert(hub.requestShake(0, shakeAt + 900, true) == virtualhub::ShakeResult::Queued);
    const auto beforeIdle = hub.metrics().canceled;
    StaticJsonDocument<512> idle;
    assert(!deserializeJson(idle, target("RACE_SET", hub.slot(0)->hardware)));
    idle["n"] = 2; idle["on"] = false;
    idle["id"] = "00000000-0000-4000-8000-000000000102";
    assert(receive(hub, encode(idle), shakeAt + 910));
    assert(!hub.slot(0)->core.raceActive() && hub.metrics().canceled >= beforeIdle + 1);
    assert(hub.slot(0)->counters.shakeCanceled == 1);
    assert(hub.requestShake(0, shakeAt + 920, true) == virtualhub::ShakeResult::NotActive);
    auto oldActive = target("RACE_SET", hub.slot(0)->hardware);
    assert(!receive(hub, oldActive, shakeAt + 925));
    assert(!hub.slot(0)->core.raceActive());
    StaticJsonDocument<512> active;
    assert(!deserializeJson(active, target("RACE_SET", hub.slot(0)->hardware)));
    active["n"] = 3; active["on"] = true;
    active["d"] = "0000000000000002";
    active["id"] = "00000000-0000-4000-8000-000000000103";
    assert(receive(hub, encode(active), shakeAt + 930));
    drainAcks(hub, "RACE_ACK", shakeAt + 930, 1);
    assert(hub.slot(0)->core.raceActive());
    assert(hub.requestShake(0, shakeAt + 1380, true) == virtualhub::ShakeResult::Queued);
    bool failedShakeSent = false;
    for (uint32_t at = shakeAt + 1380; at < shakeAt + 2380 && !failedShakeSent; at += 10) {
        const auto frame = take(hub, at);
        if (frame.empty() || field(frame, "t") != "SHAKE") { continue; }
        assert(field(frame, "h") == hub.slot(0)->hardware);
        hub.radioSubmission(0, false);
        failedShakeSent = true;
    }
    assert(failedShakeSent && hub.slot(0)->counters.shakeErrors == 1);
    assert(hub.metrics().shakeSize == 0);
    for (uint32_t at = shakeAt + 2380; at < shakeAt + 2580; at += 10) {
        const auto frame = take(hub, at);
        assert(frame.empty() || field(frame, "t") != "SHAKE");
    }

    assert(hub.requestShake(1, shakeAt + 1380, true) == virtualhub::ShakeResult::Queued);
    char bytes[quest::RadioLimit + 1];
    size_t length = 0;
    const bool emitted = hub.take(shakeAt + 2380, 0, bytes, length);
    assert(!emitted || field(std::string(bytes, length), "t") != "SHAKE");
    assert(hub.metrics().shakeSize == 0 && hub.slot(0)->counters.shakeCanceled == 1);
    assert(hub.slot(1)->counters.shakeCanceled == 1);
    assert(receive(hub, fixtures.at("SESSION_END"), shakeAt + 2600));
    assert(!hub.slot(0)->core.raceActive());
    assert(hub.requestShake(0, shakeAt + 2610, true) == virtualhub::ShakeResult::NotActive);
}

void ten_transitions_and_reboots() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(10) && hub.enable(10) && !hub.enable(4));
    registered(hub);
    std::set<std::string> boots, identities;
    uint32_t registrationMax = 0;
    for (size_t i = 0; i < 10; ++i) {
        assert(boots.insert(hub.slot(i)->boot).second && identities.insert(hub.slot(i)->hardware).second);
        assert(hub.slot(i)->counters.hello == 1 && hub.slot(i)->counters.eventAck == 1);
        assert(hub.slot(i)->counters.registrationMs <= 6000);
        if (hub.slot(i)->counters.registrationMs > registrationMax) {
            registrationMax = hub.slot(i)->counters.registrationMs;
        }
    }
    tenAssignments(hub, 6500);
    assert(receive(hub, target("GAME_START", hub.slot(9)->hardware), 7100));
    const auto targeted = drainAcks(hub, "GAME_START_ACK", 7100, 1).front();
    assert(field(targeted, "h") == hub.slot(9)->hardware && number(targeted, "q") == 4);
    for (size_t i = 0; i < 9; ++i) { assert(!hub.slot(i)->core.playing()); }
    uint32_t now = lastDrainAt + 100;
    assert(receive(hub, fixtures.at("GAME_START"), now));
    const auto starts = drainAcks(hub, "GAME_START_ACK", now);
    for (const auto &event : starts) { assert(number(event, "q") >= 4); }
    now = lastDrainAt + 100;
    for (size_t i = 0; i < 10; ++i) {
        assert(hub.slot(i)->core.playing());
        assert(receive(hub, target("CELEBRATE", hub.slot(i)->hardware), now));
    }
    drainAcks(hub, "CELEBRATE_ACK", now);
    now = lastDrainAt + 100;
    for (size_t i = 0; i < 10; ++i) {
        assert(hub.slot(i)->core.teamCompleted());
        assert(receive(hub, target("RACE_SET", hub.slot(i)->hardware), now));
    }
    const auto races = drainAcks(hub, "RACE_ACK", now);
    std::string oldRace;
    for (const auto &event : races) {
        if (field(event, "h") == hub.slot(9)->hardware) { oldRace = event; }
    }
    assert(!oldRace.empty());
    now = lastDrainAt + 100;
    for (size_t i = 0; i < 10; ++i) {
        assert(hub.slot(i)->core.raceActive());
        StaticJsonDocument<512> idle;
        assert(!deserializeJson(idle, target("RACE_SET", hub.slot(i)->hardware)));
        idle["n"] = 2; idle["on"] = false;
        idle["id"] = "00000000-0000-4000-8000-000000000102";
        assert(receive(hub, encode(idle), now));
    }
    drainAcks(hub, "RACE_ACK", now);
    now = lastDrainAt + 100;
    const std::string oldBoot = hub.slot(9)->boot, unchangedBoot = hub.slot(0)->boot;
    assert(hub.reboot(9) && !hub.reboot(10));
    assert(hub.slot(0)->boot == unchangedBoot && hub.slot(9)->boot != oldBoot);
    assert(!hub.slot(9)->core.registered() && !hub.slot(9)->core.raceActive() && !hub.slot(9)->assigned);
    assert(hub.requestShake(9, now, true) == virtualhub::ShakeResult::NotActive);
    assert(!receive(hub, eventAck(oldRace), now));
    assert(receive(hub, fixtures.at("BEACON"), now));
    std::string hello;
    for (uint32_t at = now; at < now + 6000; at += 30) {
        const auto frame = take(hub, at);
        if (!frame.empty() && field(frame, "t") == "HELLO") { hello = frame; now = at; break; }
    }
    assert(field(hello, "h") == hub.slot(9)->hardware && number(hello, "q") == 1);
    helloAck(hub, hello, now);
    const auto sync = take(hub, now + 30);
    assert(field(sync, "t") == "SYNC_REQUEST" && number(sync, "q") == 2 && number(sync, "rev") == 1);
    assert(receive(hub, eventAck(sync), now + 35));
    assert(receive(hub, target("SYNC_STATE", hub.slot(9)->hardware), now + 100));
    assert(hub.slot(9)->assigned && !hub.slot(9)->core.raceActive());
    uint32_t submitMax = 0, confirmationMax = 0;
    for (size_t i = 0; i < 9; ++i) {
        const auto &c = hub.slot(i)->counters;
        assert(c.ackSubmitMaxMs <= 5500 && c.eventAckMaxMs == 5);
        if (c.ackSubmitMaxMs > submitMax) { submitMax = c.ackSubmitMaxMs; }
        if (c.eventAckMaxMs > confirmationMax) { confirmationMax = c.eventAckMaxMs; }
    }

    virtualhub::Hub reset(Mac, 1000, 1, store);
    assert(!reset.count() && take(reset, now + 200).empty() && reset.enable(10));
    for (size_t i = 0; i < 10; ++i) {
        assert(!boots.count(reset.slot(i)->boot) && identities.count(reset.slot(i)->hardware));
        assert(reset.slot(i)->core.assignment().revision == 1);
        assert(!reset.slot(i)->core.registered() && !reset.slot(i)->core.raceActive() && !reset.slot(i)->assigned);
        assert(store.values[i].race.sequence == 2);
    }
    now += 300;
    assert(receive(reset, fixtures.at("BEACON"), now));
    for (const auto &oldAck : starts) { assert(!receive(reset, eventAck(oldAck), now)); }
    assert(receive(reset, fixtures.at("SESSION_END"), now + 100));
    drainAcks(reset, "SESSION_END_ACK", now + 100);
    assert(reset.requestShake(0, now + 101, true) == virtualhub::ShakeResult::NotActive);
    now = lastDrainAt + 100;
    assert(!receive(reset, fixtures.at("BEACON"), now));
    for (size_t i = 0; i < 10; ++i) {
        assert(!store.values[i].assignment.revision && !store.values[i].race.sequence);
        assert(*store.values[i].ended.session);
    }
    virtualhub::Hub afterCut(Mac, 2000, 1, store);
    assert(afterCut.enable(10) && !receive(afterCut, fixtures.at("BEACON"), now));
    assert(take(afterCut, now).empty());
    const char *sessionB = "00000000-0000-4000-8000-000000000002";
    StaticJsonDocument<512> beacon;
    assert(!deserializeJson(beacon, fixtures.at("BEACON")));
    beacon["s"] = sessionB;
    assert(receive(afterCut, encode(beacon), now));
    size_t registeredCount = 0;
    for (uint32_t at = now + 5000; at < now + 7000; at += 50) {
        const auto frame = take(afterCut, at);
        if (frame.empty()) { continue; }
        if (field(frame, "t") == "HELLO") { helloAck(afterCut, frame, at); ++registeredCount; }
        else { assert(field(frame, "t") == "SYNC_REQUEST"); assert(receive(afterCut, eventAck(frame), at)); }
    }
    assert(registeredCount == 10);
    tenAssignments(afterCut, now + 7100, sessionB);
    for (size_t i = 0; i < 10; ++i) {
        assert(!strcmp(store.values[i].assignment.session, sessionB));
        assert(strcmp(store.values[i].ended.session, sessionB));
    }
    StaticJsonDocument<512> endB;
    assert(!deserializeJson(endB, fixtures.at("SESSION_END")));
    endB["s"] = sessionB;
    endB["id"] = "00000000-0000-4000-8000-000000000051";
    assert(receive(afterCut, encode(endB), now + 7500));
    drainAcks(afterCut, "SESSION_END_ACK", now + 7500);
    for (size_t i = 0; i < 10; ++i) {
        assert(!strcmp(store.values[i].ended.session, sessionB));
        assert(!store.values[i].assignment.revision && !store.values[i].race.sequence);
    }
    std::cout << "MEASURE host: registration_max_ms=" << registrationMax << " ack_submit_max_ms="
              << submitMax << " confirmation_max_ms=" << confirmationMax
              << " wait_max_ms=" << hub.metrics().waitMaxMs << " (not RF)\n";
}

void ten_storage_and_uart_failures() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    store.preparation = virtualhub::OperationError::StorageFailure;
    assert(!hub.enable(10) && !hub.count());
    store.preparation = virtualhub::OperationError::OutOfMemory;
    assert(!hub.enable(10) && !hub.count());
    store.preparation = virtualhub::OperationError::None;
    consoleText.clear();
    virtualhub::consoleExecute("enable 10", false, &hub, true, captureConsole);
    assert(hub.count() == 10 && consoleText.find("OK: 10 virtual Buddies enabled") != std::string::npos);
    registered(hub);
    store.writable = false;
    for (size_t i = 0; i < 10; ++i) {
        assert(!receive(hub, target("ASSIGN", hub.slot(i)->hardware), 6500));
        assert(!hub.slot(i)->core.assignment().revision && hub.slot(i)->storageFailed);
    }
    assert(hub.metrics().storageErrors == 11 && take(hub, 6500).empty());
    store.writable = true;
    tenAssignments(hub, 6600);
    store.values[9].assignment.position = 99;
    const unsigned commits = store.commits;
    virtualhub::Hub corrupt(Mac, 200, 1, store);
    assert(!corrupt.enable(10) && !corrupt.count());
    assert(store.commits == commits + 9);
    assert(store.present[9] && store.values[9].assignment.position == 99);
    store.values[9].assignment.position = 5;
    strcpy(store.values[9].reboot.session, store.values[9].assignment.session);
    virtualhub::Hub corruptJournal(Mac, 250, 1, store);
    assert(!corruptJournal.enable(10) && !corruptJournal.count());
    store.values[9].reboot = quest::RebootOperation();
    store.migrationWritable = false;
    virtualhub::Hub failedMigration(Mac, 300, 1, store);
    assert(!failedMigration.enable(10) && !failedMigration.count());
    assert(store.values[9].assignment.position == 5);
    consoleText.clear();
    virtualhub::consoleExecute("reboot 10", false, &hub, true, captureConsole);
    assert(consoleText.find("ERROR STORAGE_FAILURE") != std::string::npos);
    store.migrationWritable = true;
    consoleText.clear();
    virtualhub::consoleExecute("reboot 10", false, &hub, true, captureConsole);
    assert(consoleText.find("OK: rebooting virtual Buddy #10") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("reboot 11", false, &hub, true, captureConsole);
    assert(consoleText.find("valid reboot indices are 1..10") != std::string::npos);
    assert(receive(hub, target("BUDDY_REBOOT", hub.slot(0)->hardware), 7100));
    const uint32_t storageErrors = hub.metrics().storageErrors;
    store.preparation = virtualhub::OperationError::OutOfMemory;
    hub.poll(8200, 0);
    assert(hub.slot(0)->rebootFailed && hub.metrics().rebootErrors == 1);
    assert(hub.metrics().storageErrors == storageErrors);
    store.preparation = virtualhub::OperationError::None;
    assert(hub.reboot(0) && !hub.slot(0)->rebootFailed);
}

void nvs_schema_and_budget() {
    virtualhub::Stored record;
    virtualhub::hardwareId(Mac, 9, record.hardware);
    const std::string hardware = record.hardware;
    assert(virtualhub::validStored(record, 648, hardware.c_str()));
    assert(!virtualhub::validStored(record, 647, hardware.c_str()));
    record.schema = 2;
    assert(!virtualhub::validStored(record, 648, hardware.c_str()));
    record.schema = 1; record.hardware[16] = 'x';
    assert(!virtualhub::validStored(record, 648, hardware.c_str()));
    record.hardware[16] = 0;
    assert(!virtualhub::validStored(record, 648, "ff02000000000101"));
    record.value.race.frame[quest::RadioLimit] = 'x';
    assert(!virtualhub::validStored(record, 648, hardware.c_str()));
    record.value.race.frame[quest::RadioLimit] = 0;
    assert(virtualhub::nvsRequiredEntries(10) == 465);
    assert(virtualhub::nvsRequiredEntries(0) == 215);
    assert(630 - 10 * virtualhub::NvsEntriesPerIdentity >= virtualhub::nvsRequiredEntries(0));
    assert(630 - 65 * int(virtualhub::NvsEntriesPerIdentity) < 215);
}

void ten_anti_reboot_history() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(10));
    registered(hub);
    tenAssignments(hub, 6500);
    std::vector<std::string> boots;
    for (size_t i = 0; i < 10; ++i) { boots.emplace_back(hub.slot(i)->boot); }
    assert(receive(hub, fixtures.at("BUDDY_REBOOT"), 7100));
    for (size_t i = 0; i < 10; ++i) {
        assert(store.values[i].reboot.sequence == 1);
        assert(hub.slot(i)->boot == boots[i]);
    }
    hub.poll(8200, 0);
    for (size_t i = 0; i < 10; ++i) {
        assert(hub.slot(i)->boot != boots[i] && !hub.slot(i)->core.rebootDue(9000));
        assert(store.values[i].reboot.sequence == 1);
    }
    assert(receive(hub, fixtures.at("BEACON"), 8300));
    assert(!receive(hub, fixtures.at("BUDDY_REBOOT"), 8400));
    hub.poll(10000, 0);
    for (size_t i = 0; i < 10; ++i) {
        boots[i] = hub.slot(i)->boot;
        assert(!hub.slot(i)->core.rebootDue(10000) && store.writes[i] == 2);
    }
    assert(receive(hub, fixtures.at("SESSION_END"), 10100));
    for (size_t i = 0; i < 10; ++i) {
        assert(store.values[i].reboot.sequence == 1 && store.writes[i] == 3);
    }
    virtualhub::Hub reset(Mac, 1000, 1, store);
    assert(reset.enable(10));
    for (size_t i = 0; i < 10; ++i) {
        assert(store.values[i].reboot.sequence == 1 && !reset.slot(i)->core.rebootDue(20000));
        assert(!reset.slot(i)->core.assignment().revision && *store.values[i].ended.session);
    }
}

void ten_scheduler_fairness() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(10) && receive(hub, fixtures.at("BEACON")));
    hub.poll(5000, 0);
    assert(hub.metrics().txSize == 10);
    for (unsigned i = 0; i < 100; ++i) { hub.poll(5000, i); }
    assert(hub.metrics().txSize == 10 && hub.metrics().backpressurePolls == 1000);
    const auto hello = take(hub, 5000);
    assert(field(hello, "h") == hub.slot(0)->hardware);
    helloAck(hub, hello, 5000);
    const auto sync = take(hub, 5030);
    assert(receive(hub, eventAck(sync), 5035));
    std::set<std::string> served;
    uint32_t previous = 0;
    // A permanent stream of duplicate ASSIGN commands to #1 must not starve the other HELLOs.
    for (uint32_t now = 5100; now <= 10600; now += 50) {
        assert(receive(hub, target("ASSIGN", hub.slot(0)->hardware), now));
        const auto frame = take(hub, now, 20);
        if (frame.empty()) { continue; }
        if (previous) { assert(now - previous >= 50); }
        previous = now;
        if (field(frame, "t") == "HELLO") { served.insert(field(frame, "h")); }
        else { assert(field(frame, "t") == "ASSIGN_ACK"); }
        assert(hub.metrics().txSize <= 10);
        if (served.size() == 9) { break; }
    }
    assert(served.size() == 9 && hub.metrics().promoted >= 9);
    assert(hub.metrics().waitMaxMs <= 5500);
    std::cout << "MEASURE host sustained priority: 9 ordinary identities served <=5500 ms, promotions="
              << hub.metrics().promoted << " max_wait_ms=" << hub.metrics().waitMaxMs << "\n";
}

void progressive_capacity_and_resources() {
    for (size_t count : {1u, 4u, 10u, 20u, 35u, 50u, 65u}) {
        MemoryStore store;
        virtualhub::Hub hub(Mac, 100, 1, store);
        assert(hub.enable(count) && hub.count() == count && hub.enable(count));
        assert(!hub.enable(count == 1 ? 4 : 1));
        std::set<std::string> boots, ids;
        for (size_t i = 0; i < count; ++i) {
            assert(boots.insert(hub.slot(i)->boot).second);
            assert(ids.insert(hub.slot(i)->hardware).second);
        }
        assert(!hub.slot(count));
    }
    const size_t bytes = sizeof(virtualhub::Slot);
    const size_t required = virtualhub::HeapReserveBytes + 66 * (bytes + 16);
    assert(virtualhub::sufficientHeap(required, bytes + 16, 65, bytes));
    assert(!virtualhub::sufficientHeap(required - 1, bytes + 16, 65, bytes));
    assert(!virtualhub::sufficientHeap(required * 2, bytes + 15, 65, bytes));
    for (auto error : {virtualhub::OperationError::OutOfMemory, virtualhub::OperationError::StorageFailure}) {
        MemoryStore store;
        store.preparation = error;
        virtualhub::Hub hub(Mac, 100, 1, store);
        assert(!hub.enable(65) && !hub.count() && !hub.gatewayKnown());
        assert(hub.lastError() == error && take(hub, 5000).empty());
    }
    MemoryStore store;
    store.present[64] = true;
    store.values[64].assignment.position = 99;
    virtualhub::Hub corrupt(Mac, 100, 1, store);
    assert(!corrupt.enable(65) && !corrupt.count() && !corrupt.slot(0));
    failSlotAllocation = true;
    virtualhub::Hub noMemory(Mac, 200, 1, store);
    assert(!noMemory.enable(65) && !noMemory.count() && !noMemory.slot(0));
    allocationCountdown = 65;
    virtualhub::Hub fragmented(Mac, 300, 1, store);
    assert(!fragmented.enable(65) && !fragmented.count() && !fragmented.slot(0));
    assert(fragmented.lastError() == virtualhub::OperationError::OutOfMemory);
    struct FinalBudgetStore : MemoryStore {
        unsigned prepares = 0;
        virtualhub::OperationError prepare(size_t) override {
            return ++prepares == 2 ? virtualhub::OperationError::OutOfMemory : virtualhub::OperationError::None;
        }
    } finalStore;
    virtualhub::Hub afterCaches(Mac, 400, 1, finalStore);
    assert(!afterCaches.enable(65) && !afterCaches.count() && !afterCaches.slot(0));
    MemoryStore vanishedStore;
    virtualhub::Hub vanished(Mac, 500, 1, vanishedStore);
    assert(vanished.enable(1));
    registered(vanished);
    assigned(vanished, 0, 5100);
    vanishedStore.present[0] = false;
    assert(!receive(vanished, target("CELEBRATE", vanished.slot(0)->hardware), 5200));
    assert(vanishedStore.writes[0] == 1 && vanished.slot(0)->storageFailed);
    assert(!vanished.slot(0)->core.teamCompleted());
    assert(virtualhub::parseCommand("list 11 20").last == 20);
    for (const char *bad : {"list 1", "list 0 10", "list 20 11", "list 1 65 extra"}) {
        assert(virtualhub::parseCommand(bad).type == virtualhub::Command::InvalidArgument);
    }
    assert(virtualhub::nvsRequiredEntries(65) == 1840);
}

void sixtyfive_priority_fairness() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(65) && receive(hub, fixtures.at("BEACON")));
    const auto first = take(hub, 5000);
    helloAck(hub, first, 5000);
    std::set<std::string> served;
    uint32_t allServedAt = 0;
    for (uint32_t now = 5050; now < 45050; now += 50) {
        assert(receive(hub, target("ASSIGN", hub.slot(0)->hardware), now));
        const auto frame = take(hub, now, 20);
        if (frame.empty()) { continue; }
        if (field(frame, "t") == "HELLO") { served.insert(field(frame, "h")); }
        assert(hub.metrics().txSize <= 10);
        if (served.size() == 64 && !allServedAt) { allServedAt = now; }
    }
    assert(served.size() == 64 && hub.metrics().promoted > 0);
    std::cout << "MEASURE host 40s priority storm: 64 HELLO served="
              << allServedAt - 5050 << " ms, max_buffer_wait=" << hub.metrics().waitMaxMs << " ms\n";
}

uint32_t registerLoaded(virtualhub::Hub &hub, uint32_t start, const std::string &beacon) {
    assert(receive(hub, beacon, start));
    std::set<std::string> synced;
    uint32_t now = start;
    for (; now < start + 15000 && synced.size() < hub.count(); now += 10) {
        const auto frame = take(hub, now, now * 17);
        if (frame.empty()) { continue; }
        const auto type = field(frame, "t");
        if (type == "HELLO") {
            assert(number(frame, "q") == 1);
            helloAck(hub, frame, now);
        } else if (type == "SYNC_REQUEST") {
            assert(number(frame, "q") == 2);
            assert(receive(hub, eventAck(frame), now));
            synced.insert(field(frame, "h"));
        } else { assert(type == "PRESENCE"); }
        assert(hub.metrics().txSize <= virtualhub::TxCapacity);
    }
    assert(synced.size() == hub.count());
    std::cout << "MEASURE host registration " << hub.count() << " identities="
              << now - start << " ms\n";
    return now;
}

uint32_t ackLoaded(virtualhub::Hub &hub, const char *type, size_t count, uint32_t start) {
    std::set<std::string> acked;
    uint32_t now = start;
    for (; now < start + 15000 && acked.size() < count; now += 10) {
        const auto frame = take(hub, now, now * 17);
        if (frame.empty()) { continue; }
        const auto emitted = field(frame, "t");
        if (emitted == type) {
            const bool confirmed = receive(hub, eventAck(frame), now);
            assert(confirmed != (emitted == "SESSION_END_ACK"));
            acked.insert(field(frame, "h"));
        } else if (emitted != "PRESENCE") {
            assert(receive(hub, eventAck(frame), now));
        }
        assert(hub.metrics().txSize <= virtualhub::TxCapacity);
    }
    assert(acked.size() == count);
    std::cout << "MEASURE host " << type << " " << count << " identities=" << now - start << " ms\n";
    return now;
}

void early_end_after_activation() {
    for (size_t count : {1u, 20u, 65u}) {
        MemoryStore store;
        virtualhub::Hub hub(Mac, 100, 1, store);
        assert(hub.enable(count));
        assert(receive(hub, fixtures.at("BEACON"), 0));
        assert(receive(hub, fixtures.at("SESSION_END"), 1));
        const uint32_t now = ackLoaded(hub, "SESSION_END_ACK", count, 1);
        for (size_t i = 0; i < count; ++i) {
            assert(store.writes[i] == 1 && *store.values[i].ended.session);
            assert(!hub.slot(i)->core.registered() && !hub.slot(i)->core.raceActive());
        }
        assert(receive(hub, fixtures.at("SESSION_END"), now));
        for (size_t i = 0; i < count; ++i) { assert(store.writes[i] == 1); }
        virtualhub::Hub reset(Mac, 1000, 1, store);
        assert(!reset.count() && reset.enable(count));
        assert(!receive(reset, fixtures.at("BEACON"), now));
    }
    MemoryStore failedStore;
    virtualhub::Hub failed(Mac, 2000, 1, failedStore);
    assert(failed.enable(20) && receive(failed, fixtures.at("BEACON"), 0));
    failedStore.writable = false;
    assert(!receive(failed, fixtures.at("SESSION_END"), 1));
    for (size_t i = 0; i < 20; ++i) {
        assert(failedStore.writes[i] == 0 && failed.slot(i)->storageFailed);
    }
    assert(failed.metrics().txSize == 0);
}

void sixtyfive_lifecycle_and_shakes() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(65));
    uint32_t now = registerLoaded(hub, 0, fixtures.at("BEACON"));
    for (size_t i = 0; i < hub.count(); ++i) {
        StaticJsonDocument<1024> doc;
        assert(!deserializeJson(doc, target("ASSIGN", hub.slot(i)->hardware)));
        char team[9];
        snprintf(team, sizeof(team), "team%02u", unsigned(i / 7));
        doc["team"] = team;
        doc["pos"] = unsigned(i % 7 + 1); doc["size"] = 7;
        doc["symbol"] = unsigned(i % 7 + 1);
        assert(receive(hub, encode(doc), now));
    }
    now = ackLoaded(hub, "ASSIGN_ACK", 65, now);
    for (size_t i = 0; i < 65; ++i) {
        assert(hub.slot(i)->assigned && hub.slot(i)->core.assignment().position == i % 7 + 1);
        assert(store.writes[i] == 1);
    }
    const unsigned otherAcks = hub.slot(0)->counters.eventAck;
    StaticJsonDocument<1024> revised;
    assert(!deserializeJson(revised, target("ASSIGN", hub.slot(64)->hardware)));
    revised["rev"] = 2;
    revised["id"] = "00000000-0000-4000-8000-000000000064";
    assert(receive(hub, encode(revised), now));
    now = ackLoaded(hub, "ASSIGN_ACK", 1, now);
    assert(hub.slot(64)->core.assignment().revision == 2 && hub.slot(0)->core.assignment().revision == 1);
    assert(hub.slot(0)->counters.eventAck == otherAcks);
    StaticJsonDocument<512> start;
    assert(!deserializeJson(start, target("GAME_START", hub.slot(64)->hardware)));
    start["rev"] = 2;
    assert(receive(hub, encode(start), now));
    assert(receive(hub, fixtures.at("GAME_START"), now));
    now = ackLoaded(hub, "GAME_START_ACK", 65, now);
    for (size_t i = 0; i < 65; ++i) { assert(hub.slot(i)->core.playing()); }
    for (size_t i = 0; i < 65; ++i) {
        StaticJsonDocument<512> celebration;
        assert(!deserializeJson(celebration, target("CELEBRATE", hub.slot(i)->hardware)));
        if (i == 64) { celebration["rev"] = 2; }
        assert(receive(hub, encode(celebration), now));
    }
    now = ackLoaded(hub, "CELEBRATE_ACK", 65, now);
    // Only two teams receive the real activation command; spectators remain IDLE.
    for (size_t i = 0; i < 14; ++i) {
        assert(receive(hub, target("RACE_SET", hub.slot(i)->hardware), now));
    }
    now = ackLoaded(hub, "RACE_ACK", 14, now);
    for (size_t i = 14; i < 65; ++i) {
        assert(hub.requestShake(i, now, true) == virtualhub::ShakeResult::NotActive);
    }
    for (size_t i = 0; i < 10; ++i) {
        assert(hub.requestShake(i, now, true) == virtualhub::ShakeResult::Queued);
    }
    assert(hub.requestShake(10, now, true) == virtualhub::ShakeResult::TxBusy);
    const uint32_t expire = now + 1000;
    const auto frame = take(hub, expire);
    assert(frame.empty() || field(frame, "t") != "SHAKE");
    for (size_t i = 0; i < 10; ++i) { assert(hub.slot(i)->counters.shakeExpired == 1); }
    now = expire + 100;
    assert(hub.requestShake(0, now, true) == virtualhub::ShakeResult::Queued);
    bool shakeSent = false;
    for (uint32_t end = now + 1000; now < end && !shakeSent; now += 10) {
        const auto shake = take(hub, now);
        if (shake.empty() || field(shake, "t") != "SHAKE") { continue; }
        assert(field(shake, "h") == hub.slot(0)->hardware);
        hub.radioSubmission(0, true);
        shakeSent = true;
    }
    assert(shakeSent && hub.slot(0)->counters.shakeSubmitted == 1);
    const std::string oldBoot = hub.slot(0)->boot, otherBoot = hub.slot(64)->boot;
    assert(hub.reboot(0) && hub.slot(0)->boot != oldBoot && hub.slot(64)->boot == otherBoot);
    assert(!hub.slot(0)->core.raceActive());
    assert(hub.requestShake(0, now, true) == virtualhub::ShakeResult::NotActive);
    // Sustained presence with fresh real BEACON frames, no storage writes.
    std::map<std::string, unsigned> presence;
    std::map<std::string, uint32_t> lastPresence;
    uint32_t steadyGap = 0;
    const uint32_t until = now + 120000;
    for (; now < until; now += 10) {
        if (now % 2000 == 0) { assert(receive(hub, fixtures.at("BEACON"), now)); }
        const auto tx = take(hub, now, now * 17);
        if (tx.empty()) { continue; }
        const auto type = field(tx, "t");
        if (type == "HELLO") { helloAck(hub, tx, now); }
        else if (type == "PRESENCE") {
            const auto h = field(tx, "h");
            if (lastPresence.count(h)) { steadyGap = std::max(steadyGap, now - lastPresence[h]); }
            lastPresence[h] = now;
            ++presence[h];
        }
        else { assert(receive(hub, eventAck(tx), now)); }
        assert(hub.metrics().txSize <= 10 && hub.metrics().shakeSize <= 10);
    }
    uint32_t maxGap = 0;
    for (size_t i = 0; i < 65; ++i) {
        assert(presence[hub.slot(i)->hardware] >= 10);
        assert(store.writes[i] == (i < 14 ? 3u : i == 64 ? 3u : 2u));
        maxGap = std::max(maxGap, hub.slot(i)->counters.presenceGapMaxMs);
    }
    std::cout << "MEASURE host presence: lifecycle_max_gap=" << maxGap
              << " steady_120s_max_gap=" << steadyGap << " ms\n";
    assert(steadyGap <= 10000);
    assert(receive(hub, fixtures.at("SESSION_END"), now));
    now = ackLoaded(hub, "SESSION_END_ACK", 65, now);
    virtualhub::Hub reset(Mac, 1000, 1, store);
    assert(!reset.count() && take(reset, now).empty() && reset.enable(65));
    for (size_t i = 0; i < 65; ++i) {
        assert(!reset.slot(i)->core.raceActive() && !reset.slot(i)->core.assignment().revision);
        assert(*store.values[i].ended.session);
    }
    StaticJsonDocument<512> next;
    assert(!deserializeJson(next, fixtures.at("BEACON")));
    next["s"] = "00000000-0000-4000-8000-000000000099";
    now = registerLoaded(reset, now + 100, encode(next));
    for (size_t i = 0; i < 65; ++i) {
        StaticJsonDocument<1024> assignment;
        assert(!deserializeJson(assignment, target("ASSIGN", reset.slot(i)->hardware)));
        assignment["s"] = next["s"];
        assert(receive(reset, encode(assignment), now));
    }
    ackLoaded(reset, "ASSIGN_ACK", 65, now);
    for (size_t i = 0; i < 65; ++i) {
        assert(reset.slot(i)->assigned && !reset.slot(i)->core.raceActive());
    }
}

void distribution(const char *label, size_t count, std::vector<uint32_t> samples) {
    assert(!samples.empty());
    std::sort(samples.begin(), samples.end());
    std::cout << "LOAD count=" << count << " " << label
              << " p50=" << samples[(samples.size() - 1) * 50 / 100]
              << " p95=" << samples[(samples.size() - 1) * 95 / 100]
              << " max=" << samples.back() << " ms\n";
}

void measure_duplicate_cancellation(bool verify = false) {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1) && receive(hub, fixtures.at("BEACON")));
    const auto hello = take(hub, 5000);
    helloAck(hub, hello, 5000);
    const auto sync = take(hub, 5030);
    assert(receive(hub, eventAck(sync), 5030));
    assigned(hub, 0, 5100);
    hub.poll(9000, 0);
    assert(hub.slot(0)->length);
    helloAck(hub, hello, 9001);
    std::cout << "LOAD duplicate_HELLO_ACK presence_retained=" << bool(hub.slot(0)->length) << "\n";
    if (verify) { assert(hub.slot(0)->length && hub.slot(0)->pendingKind == virtualhub::FrameKind::Presence); }
    if (hub.slot(0)->length) { assert(field(take(hub, 9030), "t") == "PRESENCE"); }
    assert(receive(hub, target("ASSIGN", hub.slot(0)->hardware), 9100));
    hub.poll(9100, 0);
    assert(hub.slot(0)->length);
    helloAck(hub, hello, 9101);
    std::cout << "LOAD duplicate_HELLO_ACK assignment_ack_retained=" << bool(hub.slot(0)->length) << "\n";
    if (verify) {
        assert(hub.slot(0)->length && hub.slot(0)->pendingKind == virtualhub::FrameKind::AssignAck);
        assert(store.writes[0] == 1 && hub.metrics().duplicateResponsesKept == 2);
        assert(field(take(hub, 9130), "t") == "ASSIGN_ACK");
        assert(hub.slot(0)->counters.ackSubmitMaxMs == 4030);
        assert(hub.metrics().traffic[size_t(virtualhub::FrameKind::AssignAck)].queueWait.maximumMs == 30);
    }
}

void response_isolation_and_telemetry() {
    measure_duplicate_cancellation(true);
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub); assigned(hub, 0, 5100);
    assert(receive(hub, target("CELEBRATE", hub.slot(0)->hardware), 5200));
    const auto celebrate = take(hub, 5200);
    assert(receive(hub, eventAck(celebrate), 5200));
    const auto active = target("RACE_SET", hub.slot(0)->hardware);
    assert(receive(hub, active, 5300));
    const auto race = take(hub, 5300);
    assert(receive(hub, eventAck(race), 5300));
    hub.poll(9000, 0);
    const auto sequence = hub.slot(0)->pendingSequence;
    assert(hub.slot(0)->pendingKind == virtualhub::FrameKind::Presence);
    assert(receive(hub, eventAck(race), 9001));
    assert(hub.slot(0)->length && hub.slot(0)->pendingSequence == sequence);
    assert(hub.requestShake(0, 9002, true) == virtualhub::ShakeResult::Queued);
    assert(receive(hub, active, 9003));
    assert(hub.slot(0)->shakeLength && hub.slot(0)->length);
    char bytes[251]; size_t length = 0;
    assert(hub.take(9030, 0, bytes, length));
    assert(field(std::string(bytes, length), "t") == "SHAKE");
    hub.driverSubmission(true);
    const auto &shake = hub.metrics().traffic[size_t(virtualhub::FrameKind::Shake)];
    assert(shake.generated == 1 && shake.dequeued == 1 && shake.driverAccepted == 1);
    assert(shake.bytesAccepted == length && shake.queueWait.count == 1);
    assert(field(take(hub, 9060), "t") == "PRESENCE");
    hub.driverSubmission(false);
    const auto &presence = hub.metrics().traffic[size_t(virtualhub::FrameKind::Presence)];
    assert(presence.generated == 1 && presence.dequeued == 1 && !presence.canceled && presence.driverRejected == 1);
    assert(hub.metrics().backpressurePolls ==
           hub.metrics().pendingBlockedPolls + hub.metrics().poolBlockedPolls);
    virtualhub::Latency latency;
    for (uint32_t ms : {0u, 50u, 51u, 250u, 251u, 1000u, 1001u, 3000u, 3001u, 10000u, 10001u, 30000u, 30001u}) {
        latency.observe(ms);
    }
    assert(latency.count == 13 && latency.maximumMs == 30001);
    for (size_t i = 0; i < 6; ++i) { assert(latency.buckets[i] == 2); }
    assert(latency.buckets[6] == 1);
}

void old_end_does_not_invalidate_new_session() {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(1));
    registered(hub); assigned(hub, 0, 5100);
    uint32_t now = lastDrainAt + 100;
    auto startA = target("GAME_START", hub.slot(0)->hardware);
    assert(receive(hub, startA, now));
    const auto startAckA = drainAcks(hub, "GAME_START_ACK", now, 1).front();
    now = lastDrainAt + 100;
    assert(receive(hub, target("CELEBRATE", hub.slot(0)->hardware), now));
    const auto celebrateAckA = drainAcks(hub, "CELEBRATE_ACK", now, 1).front();
    now = lastDrainAt + 100;
    assert(receive(hub, target("RACE_SET", hub.slot(0)->hardware), now));
    const auto raceAckA = drainAcks(hub, "RACE_ACK", now, 1).front();
    assert(field(startAckA, "t") == "GAME_START_ACK");
    assert(field(celebrateAckA, "t") == "CELEBRATE_ACK");
    assert(field(raceAckA, "t") == "RACE_ACK");
    consoleText.clear();
    virtualhub::consoleExecute("duel T02 T03", false, &hub, true, captureConsole, lastDrainAt + 10);
    assert(consoleText.find("manual duel mapping A=T02 B=T03") != std::string::npos);

    now = lastDrainAt + 100;
    assert(receive(hub, fixtures.at("SESSION_END"), now));
    StaticJsonDocument<512> beacon;
    assert(!deserializeJson(beacon, fixtures.at("BEACON")));
    const char *sessionB = "00000000-0000-4000-8000-000000000099";
    beacon["s"] = sessionB;
    const uint32_t beaconAt = now + 100;
    assert(receive(hub, encode(beacon), beaconAt));
    drainAcks(hub, "SESSION_END_ACK", beaconAt, 1);

    std::string hello;
    uint32_t helloAt = beaconAt;
    for (; helloAt < beaconAt + 10000; helloAt += 10) {
        const auto frame = take(hub, helloAt);
        if (frame.empty()) { continue; }
        const auto type = field(frame, "t");
        if (type == "HELLO" && field(frame, "h") == hub.slot(0)->hardware) {
            hello = frame;
            break;
        }
        assert(type == "PRESENCE" || type == "SESSION_END_ACK");
    }
    assert(!hello.empty());
    helloAck(hub, hello, helloAt);

    std::string sync;
    uint32_t syncAt = helloAt + 10;
    for (; syncAt < helloAt + 10000; syncAt += 10) {
        const auto frame = take(hub, syncAt);
        if (frame.empty()) { continue; }
        const auto type = field(frame, "t");
        if (type == "SYNC_REQUEST" && field(frame, "h") == hub.slot(0)->hardware) {
            sync = frame;
            break;
        }
        assert(type == "PRESENCE" || type == "SESSION_END_ACK");
    }
    assert(!sync.empty() && receive(hub, eventAck(sync), syncAt));

    now = syncAt + 100;
    StaticJsonDocument<1024> assign;
    assert(!deserializeJson(assign, target("ASSIGN", hub.slot(0)->hardware)));
    assign["s"] = sessionB;
    assign["team"] = "T02";
    assert(receive(hub, encode(assign), now));
    drainAcks(hub, "ASSIGN_ACK", now, 1);
    now = lastDrainAt + 100;

    StaticJsonDocument<512> startB;
    assert(!deserializeJson(startB, target("GAME_START", hub.slot(0)->hardware)));
    startB["s"] = sessionB;
    assert(receive(hub, encode(startB), now));
    drainAcks(hub, "GAME_START_ACK", now, 1);
    now = lastDrainAt + 100;

    StaticJsonDocument<512> celebrateB;
    assert(!deserializeJson(celebrateB, target("CELEBRATE", hub.slot(0)->hardware)));
    celebrateB["s"] = sessionB;
    assert(receive(hub, encode(celebrateB), now));
    drainAcks(hub, "CELEBRATE_ACK", now, 1);
    now = lastDrainAt + 100;

    StaticJsonDocument<512> raceB;
    assert(!deserializeJson(raceB, target("RACE_SET", hub.slot(0)->hardware)));
    raceB["s"] = sessionB;
    assert(receive(hub, encode(raceB), now));
    drainAcks(hub, "RACE_ACK", now, 1);
    now = lastDrainAt + 10;
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now);
    assert(consoleText.find("ERROR DUEL_MAPPING_REQUIRED") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("duel T02 T03", false, &hub, true, captureConsole, now + 1);
    assert(consoleText.find("manual duel mapping A=T02 B=T03") != std::string::npos);
    consoleText.clear();
    virtualhub::consoleExecute("a1", false, &hub, true, captureConsole, now + 2);
    assert(consoleText == "> a1\nOK a1 — T02 Rond (#01) queued\n");

    bool present = false;
    for (uint32_t at = 10100; at < 12000 && !present; at += 50) {
        const auto tx = take(hub, at);
        present = !tx.empty() && field(tx, "t") == "PRESENCE";
    }
    assert(present && hub.slot(0)->present);
    const unsigned writes = store.writes[0];
    assert(receive(hub, fixtures.at("SESSION_END"), 12000));
    assert(hub.slot(0)->assigned && hub.slot(0)->present && hub.slot(0)->core.registered());
    assert(store.writes[0] == writes && !strcmp(hub.slot(0)->core.sessionId(), sessionB));
}

void measure_delayed_link(size_t count) {
    MemoryStore store;
    virtualhub::Hub hub(Mac, 100, 1, store);
    assert(hub.enable(count));
    struct Reply { std::string bytes; unsigned priority; uint32_t ready; };
    std::vector<Reply> replies;
    std::vector<std::pair<uint32_t, std::string>> uplinks;
    std::vector<uint32_t> helloFirst(count), registeredAt(count), assignedAt(count), startAt(count);
    std::vector<uint32_t> commandAt(count), assignmentDelay(count), presenceLast(count), presenceGaps;
    std::vector<uint32_t> startSequence(count), startFirst(count), startReceipt(count);
    std::vector<unsigned> ackSeen(count), startAckSeen(count);
    uint32_t nextIngest = 0, nextDownlink = 0, registrationDone = 0, assignmentDone = 0, startDone = 0;
    unsigned helloFrames = 0, ackFrames = 0, presenceFrames = 0;
    size_t ingressPeak = 0, repliesPeak = 0;
    const auto indexOf = [&hub, count](const std::string &h) {
        size_t i = 0;
        while (i < count && h != hub.slot(i)->hardware) { ++i; }
        assert(i < count);
        return i;
    };
    const auto enqueue = [&replies](const std::string &bytes, unsigned priority, uint32_t ready) {
        for (const auto &reply : replies) { if (reply.bytes == bytes) { return; } }
        replies.push_back({bytes, priority, ready});
    };
    for (uint32_t now = 10; now < 240000; now += 10) {
        if (now == 10 || now % 2000 == 0) { assert(receive(hub, fixtures.at("BEACON"), now, now * 17)); }
        if (!uplinks.empty() && now >= nextIngest) {
            const auto tx = uplinks.front().second;
            uplinks.erase(uplinks.begin());
            nextIngest = now + 80;
            const auto type = field(tx, "t");
            const size_t i = indexOf(field(tx, "h"));
            if (type == "HELLO") {
                StaticJsonDocument<512> ack;
                assert(!deserializeJson(ack, fixtures.at("HELLO_ACK")));
                ack["to"] = hub.slot(i)->hardware; ack["b"] = field(tx, "b"); ack["q"] = number(tx, "q");
                enqueue(encode(ack), 1, now + 100);
            } else if (type == "SYNC_REQUEST") {
                StaticJsonDocument<512> sync;
                assert(!deserializeJson(sync, target("SYNC_STATE", hub.slot(i)->hardware)));
                sync["rev"] = unsigned(hub.slot(i)->core.assignment().revision);
                sync["phase"] = hub.slot(i)->core.playing() ? "STARTED" : "REGISTRATION";
                sync["mode"] = hub.slot(i)->core.playing() ? "BALL" : "WAIT";
                char id[37];
                snprintf(id, sizeof(id), "00000000-0000-4000-8000-%012u",
                         unsigned(i * 100000 + number(tx, "q")));
                sync["id"] = id;
                enqueue(encode(sync), 0, now + 100);
            } else if (type == "ASSIGN_ACK" || type == "GAME_START_ACK") {
                // Drop the first business receipt for every fifth identity.
                auto &seen = type == "ASSIGN_ACK" ? ackSeen[i] : startAckSeen[i];
                if (++seen != 1 || i % 5 != 0) { enqueue(eventAck(tx), 0, now + 100); }
            }
        }
        if (now >= nextDownlink) {
            size_t chosen = replies.size();
            for (size_t i = 0; i < replies.size(); ++i) {
                if (replies[i].ready > now) { continue; }
                if (chosen == replies.size() || replies[i].priority < replies[chosen].priority) { chosen = i; }
            }
            if (chosen != replies.size()) {
                const auto reply = replies[chosen].bytes;
                replies.erase(replies.begin() + chosen);
                nextDownlink = now + 350;
                const auto type = field(reply, "t");
                const size_t i = indexOf(field(reply, type == "EVENT_ACK" ? "h" : "to"));
                if (type == "ASSIGN") { commandAt[i] = now; }
                const bool accepted = receive(hub, reply, now, now * 17);
                if (accepted && type == "EVENT_ACK" && startSequence[i] == number(reply, "q")) {
                    if (!startReceipt[i]) { startReceipt[i] = now; }
                }
            }
        }
        const auto tx = take(hub, now, now * 17);
        if (!tx.empty()) {
            hub.driverSubmission(true);
            const auto type = field(tx, "t");
            // This model measures PRESENCE at Hub TX, not the bridge's separate coalesced HTTP lane.
            if (type != "PRESENCE") { uplinks.emplace_back(now, tx); }
            const size_t i = indexOf(field(tx, "h"));
            if (type == "HELLO") { ++helloFrames; if (!helloFirst[i]) { helloFirst[i] = now; } }
            else if (type == "PRESENCE") {
                ++presenceFrames;
                if (presenceLast[i]) { presenceGaps.push_back(now - presenceLast[i]); }
                presenceLast[i] = now;
            } else {
                ++ackFrames;
                if (type == "ASSIGN_ACK" && !assignmentDelay[i]) { assignmentDelay[i] = now - commandAt[i]; }
                if (type == "GAME_START_ACK" && !startFirst[i]) {
                    startSequence[i] = number(tx, "q");
                    startFirst[i] = now;
                }
            }
        }
        ingressPeak = std::max(ingressPeak, uplinks.size());
        repliesPeak = std::max(repliesPeak, replies.size());
        size_t registered = 0, assignedCount = 0, playing = 0;
        for (size_t i = 0; i < count; ++i) {
            if (hub.slot(i)->core.registered()) {
                ++registered; if (!registeredAt[i]) { registeredAt[i] = now; }
            }
            if (hub.slot(i)->assigned) {
                ++assignedCount; if (!assignedAt[i]) { assignedAt[i] = now; }
            }
            if (hub.slot(i)->core.playing()) {
                ++playing; if (!startAt[i]) { startAt[i] = now; }
            }
        }
        if (registered == count && !registrationDone) {
            registrationDone = now;
            for (size_t i = 0; i < count; ++i) {
                enqueue(target("ASSIGN", hub.slot(i)->hardware), 2, now + 100);
            }
        }
        if (assignedCount == count && !assignmentDone) {
            assignmentDone = now;
            // The shared GAME_START is broadcast, delivered once through the real Hub receive path.
            assert(receive(hub, fixtures.at("GAME_START"), now, now * 17));
        }
        const size_t startedConfirmed = size_t(std::count_if(startReceipt.begin(), startReceipt.end(),
                                                            [](uint32_t at) { return at != 0; }));
        if (playing == count && startedConfirmed == count && !startDone) { startDone = now; }
        if (startDone && now > startDone + 60000) { break; }
    }
    if (!registrationDone || !assignmentDone || !startDone) {
        std::cout << "LOAD count=" << count << " NOT_CONVERGED_WITHIN_240000_MS"
                  << " registered=" << std::count_if(registeredAt.begin(), registeredAt.end(),
                                                      [](uint32_t at) { return at != 0; })
                  << " assigned=" << std::count_if(assignedAt.begin(), assignedAt.end(),
                                                    [](uint32_t at) { return at != 0; })
                  << " HELLO=" << helloFrames << " critical=" << ackFrames
                  << " ingress_peak=" << ingressPeak << " replies_peak=" << repliesPeak << "\n";
        assert(registrationDone && assignmentDone && startDone);
        return;
    }
    std::vector<uint32_t> receiptDelay, assignmentReceipt, startDelay;
    for (size_t i = 0; i < count; ++i) {
        receiptDelay.push_back(registeredAt[i] - helloFirst[i]);
        assignmentReceipt.push_back(assignedAt[i] - commandAt[i]);
        startDelay.push_back(startFirst[i] - assignmentDone);
        assert(store.writes[i] == 1);
    }
    distribution("hello_first", count, helloFirst);
    distribution("hello_to_receipt", count, receiptDelay);
    distribution("assign_to_first_tx", count, assignmentDelay);
    distribution("assign_to_receipt", count, assignmentReceipt);
    distribution("start_to_first_tx", count, startDelay);
    std::vector<uint32_t> startReceiptDelay;
    for (size_t i = 0; i < count; ++i) { startReceiptDelay.push_back(startReceipt[i] - assignmentDone); }
    distribution("start_to_receipt", count, startReceiptDelay);
    distribution("presence_tx_gap", count, presenceGaps);
    std::cout << "LOAD count=" << count << " registered_ms=" << registrationDone
              << " assigned_ms=" << assignmentDone - registrationDone
              << " HELLO=" << helloFrames << " critical=" << ackFrames << " PRESENCE=" << presenceFrames
              << " ingress_peak=" << ingressPeak << " replies_peak=" << repliesPeak
              << " canceled=" << hub.metrics().canceled << "\n";
}
}

int main(int argc, char **argv) {
    assert(argc == 2 || (argc == 3 && !strcmp(argv[2], "--measure-load")));
    for (const char *name : {"contract-v1.jsonl", "session-lifecycle-v1.jsonl", "challenge-2-v2.jsonl", "reboot-v1.jsonl"}) {
        std::ifstream input(std::string(argv[1]) + "\\" + name);
        assert(input.good());
        std::string line;
        while (std::getline(input, line)) {
            StaticJsonDocument<2048> doc;
            assert(!deserializeJson(doc, line));
            const char *type = doc["t"];
            if (type && doc["v"] == 1) { fixtures[type] = encode(doc); }
            if (type && !strcmp(type, "RACE_SET")) { fixtures[type] = encode(doc); }
        }
    }
    {
        std::ifstream input(std::string(argv[1]) + "\\final-v1.jsonl");
        assert(input.good());
        std::string line;
        while (std::getline(input, line)) {
            StaticJsonDocument<2048> doc;
            assert(!deserializeJson(doc, line));
            const char *type = doc["t"];
            if (!strcmp(type, "SYNC_STATE")) {
                char key[32];
                snprintf(key, sizeof(key), "SYNC_STATE_%s", doc["mode"].as<const char *>());
                finalFixtures[key] = encode(doc);
            } else { finalFixtures[type] = encode(doc); }
        }
    }
    // The activation fixture includes IDLE too; use the shared ACTIVE vector.
    {
        std::ifstream input(std::string(argv[1]) + "\\challenge-2-v2.jsonl");
        std::string line;
        while (std::getline(input, line)) {
            StaticJsonDocument<2048> doc;
            assert(!deserializeJson(doc, line));
            if (doc["t"] == "RACE_SET" && doc["on"] == true) { fixtures["RACE_SET"] = encode(doc); break; }
        }
    }
    if (argc == 3) {
        measure_duplicate_cancellation();
        for (size_t count : {10u, 35u, 65u}) { measure_delayed_link(count); }
        return 0;
    }
#define RUN(test) test(); std::cout << "PASS " #test "\n"
    RUN(identities);
    RUN(activation_gate);
    RUN(uart_parser);
    RUN(uart_lines);
    RUN(uart_responses_and_errors);
    RUN(source_binding);
    RUN(independent_registration_assignment);
    RUN(targeted_start_and_sequence_isolation);
    RUN(retry_and_rejection);
    RUN(start_presence_no_synthetic_gameplay);
    RUN(end_new_session);
    RUN(reboot_isolation);
    RUN(durable_failure);
    RUN(end_reboot_does_not_confirm_old_operations);
    RUN(bounded_fifo);
    RUN(scheduler_jitter_and_capacity);
    RUN(bounded_ack_burst_and_no_presence_writes);
    RUN(retry_budget_and_sync_restore);
    RUN(race_and_celebration_restore);
    RUN(gateway_accepts_same_mac_distinct_h);
    RUN(race_console_symbols_and_mapping);
    RUN(final_console_queues_distinct_radio_events_and_never_fakes_ack);
    RUN(race_console_shortcuts_mixed_membership);
    RUN(race_lookup_boundaries_and_transitions);
    RUN(race_console_65_render_bound);
    RUN(ambiguous_symbol_lookup_refused);
    RUN(shake_symbol_matches_index_path);
    RUN(virtual_shake_routing);
    RUN(ten_transitions_and_reboots);
    RUN(ten_storage_and_uart_failures);
    RUN(nvs_schema_and_budget);
    RUN(ten_anti_reboot_history);
    RUN(ten_scheduler_fairness);
    RUN(progressive_capacity_and_resources);
    RUN(sixtyfive_priority_fairness);
    RUN(sixtyfive_lifecycle_and_shakes);
    RUN(early_end_after_activation);
    RUN(response_isolation_and_telemetry);
    RUN(old_end_does_not_invalidate_new_session);
    std::cout << "39 Hub tests PASS\n";
}
