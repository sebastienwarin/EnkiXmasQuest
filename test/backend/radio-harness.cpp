#include "Gateway.h"
#include "Hub.h"
#include "OrderedRx.h"
#include "Session.h"
#include <ArduinoJson.h>
#include <cstring>
#include <deque>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

namespace {
struct Buddy {
    std::unique_ptr<quest::Session> core;
    quest::Assignment assignment;
    quest::RebootOperation reboot;
    quest::SessionEnd ended;
    quest::Celebration celebration;
    quest::RaceContext race;
    bool powered = true;
    std::string hardware;
    unsigned boots = 0;
};
struct HubStore : virtualhub::Store {
    virtualhub::Durable values[virtualhub::PrototypeLimit];
    bool present[virtualhub::PrototypeLimit] = {};
    virtualhub::LoadResult load(size_t index, const char *, virtualhub::Durable &value) override {
        value = values[index];
        return present[index] ? virtualhub::LoadResult::Loaded : virtualhub::LoadResult::Empty;
    }
    bool save(size_t index, const char *, const virtualhub::Durable &value) override {
        values[index] = value;
        present[index] = true;
        return true;
    }
};
std::vector<Buddy> buddies;
std::unique_ptr<HubStore> hubStore;
std::unique_ptr<virtualhub::Hub> hub;
const uint8_t hubMac[6] = {0x24, 0x6f, 0x28, 0x12, 0x34, 0x56};
const uint8_t gatewayMac[6] = {1, 2, 3, 4, 5, 6};
std::vector<gateway::ActivationQuota> quotas(gateway::DeviceLimit);
std::unique_ptr<gateway::Gateway> gatewayCore;
gateway::OrderedRx incoming;
std::deque<char> usbInput;
std::string usbOutput;
size_t usbOffset = 0;
unsigned currentBuddy = 0;
uint32_t now = 0, randomState = 123456789, dropAckUntil = 0, gatewayBoots = 0;
uint32_t rxQueueDropped = 0;
int missedReboot = -1;
int missedEnd = -1;
int dropRaceAck = -1;
unsigned raceRadio = 0, raceAckPackets = 0;
bool connected = true;
bool hubConnected = true;
unsigned inputCredit = 0, outputCredit = 0;
std::vector<std::string> messages;
uint32_t randomValue() {
    randomState ^= randomState << 13;
    randomState ^= randomState >> 17;
    return randomState ^= randomState << 5;
}
const char *finalModeName(quest::FinalMode mode) {
    switch (mode) {
    case quest::FinalMode::None: return "NONE";
    case quest::FinalMode::Orient: return "ORIENT";
    case quest::FinalMode::LocalLocked: return "LOCAL_LOCKED";
    case quest::FinalMode::Validated: return "VALIDATED";
    case quest::FinalMode::White: return "WHITE";
    case quest::FinalMode::Tree: return "TREE";
    }
    return "UNKNOWN";
}
bool save(const quest::Assignment &value) { buddies[currentBuddy].assignment = value; return true; }
bool saveReboot(const quest::RebootOperation &value) { buddies[currentBuddy].reboot = value; return true; }
bool saveEnd(const quest::SessionEnd &value) {
    buddies[currentBuddy].ended = value;
    buddies[currentBuddy].assignment = quest::Assignment();
    return true;
}
bool saveCelebration(const quest::Celebration &value) { buddies[currentBuddy].celebration = value; return true; }
bool saveRace(const quest::RaceContext &value) { buddies[currentBuddy].race = value; return true; }
bool saveQuota(size_t index, const gateway::ActivationQuota &value) { quotas[index] = value; return true; }
void bootBuddy(unsigned index) {
    auto &buddy = buddies[index];
    char boot[17];
    snprintf(boot, sizeof(boot), "%016llx", static_cast<unsigned long long>(++buddy.boots));
    buddy.core.reset(new quest::Session(buddy.hardware.c_str(), boot, 1, save, saveReboot, saveEnd, saveCelebration, saveRace));
    if (buddy.assignment.revision) buddy.core->restore(buddy.assignment);
    if (buddy.reboot.sequence) buddy.core->restoreReboot(buddy.reboot);
    if (*buddy.ended.session) buddy.core->restoreEnd(buddy.ended);
    if (*buddy.celebration.session) buddy.core->restoreCelebration(buddy.celebration);
    if (buddy.race.sequence) buddy.core->restoreRace(buddy.race);
}
bool sendRadio(const char *bytes, size_t length) {
    StaticJsonDocument<1024> frame;
    if (deserializeJson(frame, bytes, length)) return false;
    const std::string type = frame["t"].as<const char *>();
    if (type == "EVENT_ACK" && now < dropAckUntil) return true;
    if (type == "RACE_SET") ++raceRadio;
    if (hub) {
        if (hubConnected) {
            virtualhub::Datagram packet;
            memcpy(packet.source, gatewayMac, sizeof(gatewayMac));
            packet.length = uint16_t(length);
            memcpy(packet.bytes, bytes, length);
            hub->receive(packet, now, randomValue());
        }
        return true;
    }
    for (unsigned index = 0; index < buddies.size(); ++index) {
        if (!buddies[index].powered || (type == "SESSION_END" && int(index) == missedEnd)) continue;
        if (type == "BUDDY_REBOOT" && int(index) == missedReboot) continue;
        currentBuddy = index;
        buddies[index].core->receive(bytes, length, now, randomValue());
    }
    return true;
}
void bootGateway() {
    char boot[17];
    snprintf(boot, sizeof(boot), "%016llx", static_cast<unsigned long long>(++gatewayBoots));
    gatewayCore.reset(new gateway::Gateway(1, boot, sendRadio, saveQuota));
    for (size_t index = 0; index < quotas.size(); ++index) {
        if (quotas[index].revision) gatewayCore->restoreActivationQuota(index, quotas[index]);
    }
    gatewayCore->begin(true);
    rxQueueDropped = 0;
    incoming = gateway::OrderedRx();
    usbInput.clear();
    usbOutput.clear();
    usbOffset = 0;
}
void serialOutput() {
    if (!connected) return;
    outputCredit += 11520;
    unsigned budget = outputCredit / 1000;
    outputCredit %= 1000;
    while (budget) {
        if (usbOffset == usbOutput.size()) {
            char bytes[gateway::LineLimit + 2]; size_t length;
            if (!gatewayCore->output(bytes, length)) break;
            usbOutput.assign(bytes, length);
            usbOffset = 0;
        }
        const unsigned sent = unsigned(std::min(size_t(budget), usbOutput.size() - usbOffset));
        usbOffset += sent;
        budget -= sent;
        if (usbOffset == usbOutput.size()) messages.push_back(usbOutput.substr(0, usbOutput.size() - 1));
    }
}
void tick() {
    inputCredit += 11520;
    unsigned budget = inputCredit / 1000;
    inputCredit %= 1000;
    while (connected && budget-- && !usbInput.empty()) {
        gatewayCore->serialByte(usbInput.front(), now);
        usbInput.pop_front();
    }
    if (hub && hubConnected) {
        hub->poll(now, randomValue());
        char bytes[251]; size_t length;
        if (hub->take(now, randomValue(), bytes, length)) {
            const bool accepted = incoming.push(hubMac, bytes, length, now);
            hub->driverSubmission(accepted);
            if (!accepted) { ++rxQueueDropped; gatewayCore->dropped(1); }
        }
    }
    for (unsigned index = 0; index < buddies.size(); ++index) {
        auto &buddy = buddies[index];
        if (!buddy.powered) continue;
        if (buddy.core->rebootDue(now)) bootBuddy(index);
        buddy.core->advance(now);
        char bytes[251]; size_t length;
        if (buddy.core->outgoing(now, randomValue(), bytes, length)) {
            if (std::string(bytes, length).find("\"RACE_ACK\"") != std::string::npos) {
                ++raceAckPackets;
                if (int(index) == dropRaceAck) { dropRaceAck = -1; continue; }
            }
            const uint8_t mac[6] = {0, 0, 0, 0, 0, uint8_t(index + 1)};
            if (!incoming.push(mac, bytes, length, now)) { ++rxQueueDropped; gatewayCore->dropped(1); }
        }
    }
    gateway::OrderedRx::Packet packet;
    for (unsigned count = 0; count < 4 && gatewayCore->canReceive() && incoming.pop(packet); ++count) {
        if (packet.gap) gatewayCore->receiveGap(packet.rank, packet.invalid ? "INVALID" : "DROPPED");
        else gatewayCore->receive(packet.source, packet.bytes, packet.length, packet.ms, packet.rank);
    }
    gatewayCore->receiveHighWater(incoming.high());
    gatewayCore->tick(now, randomValue());
    serialOutput();
}
}

int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        DynamicJsonDocument request(16384);
        if (deserializeJson(request, line)) return 2;
        if (request.containsKey("count")) {
            const unsigned count = request["count"];
            if (count < 4 || count > 70) return 2;
            buddies.clear(); hub.reset(); hubStore.reset(); now = 0;
            connected = hubConnected = true; dropAckUntil = 0;
            quotas.assign(gateway::DeviceLimit, gateway::ActivationQuota());
            raceRadio = raceAckPackets = 0; dropRaceAck = -1;
            if (request["hub"] == true) {
                if (!virtualhub::supportedCount(count)) return 2;
                hubStore.reset(new HubStore());
                hub.reset(new virtualhub::Hub(hubMac, 100, 1, *hubStore));
                if (!hub->enable(count)) return 2;
            } else {
                buddies.resize(count);
                for (unsigned i = 0; i < count; ++i) {
                    char hardware[17];
                    snprintf(hardware, sizeof(hardware), "%016llx", static_cast<unsigned long long>(i + 1));
                    buddies[i].hardware = hardware;
                    bootBuddy(i);
                }
            }
            bootGateway();
        }
        if (request["gateway_reboot"] == true) bootGateway();
        if (request.containsKey("connected")) connected = request["connected"];
        if (request.containsKey("drop_ack_until")) dropAckUntil = request["drop_ack_until"];
        if (request.containsKey("hub_connected")) hubConnected = request["hub_connected"];
        if (request.containsKey("hub_reboot") && (!hub || !hub->reboot(request["hub_reboot"].as<size_t>()))) return 2;
        if (request.containsKey("missed_reboot")) missedReboot = request["missed_reboot"];
        if (request.containsKey("missed_end")) missedEnd = request["missed_end"];
        if (request.containsKey("drop_race_ack")) dropRaceAck = request["drop_race_ack"];
        if (request.containsKey("power_off")) buddies[request["power_off"].as<unsigned>()].powered = false;
        if (request.containsKey("power_on")) {
            const unsigned index = request["power_on"];
            buddies[index].powered = true;
            bootBuddy(index);
        }
        int finalResult = -1;
        size_t selectedCount = 0, available = 0;
        if (request.containsKey("hub_final")) {
            if (!hub) return 2;
            size_t selected[virtualhub::PrototypeLimit] = {};
            finalResult = int(hub->simulateFinal(request["hub_final"].as<size_t>(), now,
                                                selected, selectedCount, available));
        }
        for (JsonVariantConst frame : request["usb"].as<JsonArrayConst>()) {
            std::string bytes;
            serializeJson(frame, bytes);
            for (char c : bytes) usbInput.push_back(c);
            usbInput.push_back('\n');
        }
        for (JsonVariantConst frame : request["radio"].as<JsonArrayConst>()) {
            std::string bytes;
            serializeJson(frame, bytes);
            const uint8_t mac[6] = {0, 0, 0, 0, 0, 1};
            if (!incoming.push(mac, bytes.data(), bytes.size(), now)) {
                ++rxQueueDropped; gatewayCore->dropped(1, "RX_QUEUE_FULL", false);
            }
        }
        const uint32_t until = request["until"] | now;
        if (until < now || until - now > 600000) return 2;
        while (now < until) { ++now; tick(); }
        DynamicJsonDocument response(131072);
        response["rx_queue_dropped"] = rxQueueDropped;
        response["shake_high"] = incoming.high();
        response["shake_lost"] = incoming.lost();
        response["race_radio"] = raceRadio;
        response["race_ack_packets"] = raceAckPackets;
        if (hub) {
            response["hub_confirmed"] = hub->finalConfirmedCount();
            response["hub_final_result"] = finalResult;
            response["hub_final_selected"] = selectedCount;
            response["hub_final_available"] = available;
            const auto &traffic = hub->metrics().traffic[size_t(virtualhub::FrameKind::OrientationLocked)];
            response["hub_orientation_generated"] = traffic.generated;
            response["hub_orientation_dequeued"] = traffic.dequeued;
        }
        auto output = response.createNestedArray("messages");
        for (const auto &message : messages) {
            DynamicJsonDocument frame(2048);
            if (deserializeJson(frame, message)) return 2;
            output.add(frame.as<JsonObjectConst>());
        }
        messages.clear();
        auto devices = response.createNestedArray("buddies");
        for (const auto &buddy : buddies) {
            auto device = devices.createNestedObject();
            device["registered"] = buddy.core->registered();
            device["revision"] = buddy.core->assignment().revision;
            device["playing"] = buddy.core->playing();
            device["failed"] = buddy.core->eventFailed();
            device["boots"] = buddy.boots;
            device["session"] = buddy.core->sessionId();
            device["stored_revision"] = buddy.assignment.revision;
            device["powered"] = buddy.powered;
            device["team_completed"] = buddy.core->teamCompleted();
            device["race_active"] = buddy.core->raceActive();
            device["race_n"] = buddy.core->raceRevision();
        }
        if (hub) for (size_t index = 0; index < hub->count(); ++index) {
            const auto *slot = hub->slot(index);
            auto device = devices.createNestedObject();
            device["hardware"] = slot->hardware;
            device["boot"] = slot->boot;
            device["registered"] = slot->core.registered();
            device["revision"] = slot->core.assignment().revision;
            device["playing"] = slot->core.playing();
            device["failed"] = slot->core.eventFailed();
            device["session"] = slot->core.sessionId();
            device["stored_revision"] = slot->core.assignment().revision;
            device["final_mode"] = finalModeName(slot->core.finalMode());
            device["final_revision"] = slot->core.finalRevision();
            device["final_confirmed"] = slot->core.finalConfirmed();
            device["transition_at"] = slot->transitionAt;
        }
        if (response.overflowed()) return 3;
        serializeJson(response, std::cout);
        std::cout << std::endl;
    }
}
