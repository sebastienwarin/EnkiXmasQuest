#include "QuestRadio.h"

#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_system.h>
#include <atomic>
#include <string.h>
#include "QuestConfig.h"

namespace production {
namespace {
struct Datagram {
    uint8_t source[6];
    uint16_t length;
    char bytes[quest::RadioLimit];
};
struct StoredAssignment {
    uint32_t schema = 1;
    quest::Assignment value;
};
struct StoredCelebration {
    uint32_t schema = 1;
    quest::Celebration value;
};
struct StoredRace {
    uint32_t schema = 1;
    quest::RaceContext value;
};
Preferences storage;
bool storageReady = false;
bool radioReady = false;
bool peerReady = false;
bool gatewayKnown = false;
uint8_t gateway[6] = {};
char hardwareValue[17] = {};
QueueHandle_t incoming = nullptr;
std::atomic<uint32_t> dropped{0};
uint32_t reportedDropped = 0;
bool reportedFailure = false;
bool rebootStorageValid = true;

bool save(const quest::Assignment &value) {
    StoredAssignment record;
    record.value = value;
    if (!storageReady || storage.putBytes("assignment", &record, sizeof(record)) != sizeof(record)) {
        Serial.println("Quest: NVS assignment write failed; no ASSIGN_ACK");
        return false;
    }
    return true;
}
bool saveReboot(const quest::RebootOperation &operation) {
    if (!storageReady || !rebootStorageValid ||
        storage.putBytes("reboot", &operation, sizeof(operation)) != sizeof(operation)) {
        Serial.println("Quest: NVS reboot operation write failed; reboot refused");
        return false;
    }
    return true;
}
bool saveEnd(const quest::SessionEnd &value) {
    if (!storageReady || storage.putBytes("ended", &value, sizeof(value)) != sizeof(value)) {
        Serial.println("Quest: NVS session end write failed; release refused");
        return false;
    }
    if (storage.isKey("assignment") && !storage.remove("assignment")) {
        Serial.println("Quest: NVS obsolete assignment removal failed; persisted tombstone prevents restore");
    }
    if (storage.isKey("celebration") && !storage.remove("celebration")) {
        Serial.println("Quest: NVS obsolete celebration removal failed");
    }
    return true;
}
bool saveCelebration(const quest::Celebration &value) {
    StoredCelebration record;
    record.value = value;
    if (!storageReady || storage.putBytes("celebration", &record, sizeof(record)) != sizeof(record)) {
        Serial.println("Quest: NVS celebration write failed; no CELEBRATE_ACK");
        return false;
    }
    return true;
}
bool saveRace(const quest::RaceContext &value) {
    StoredRace record;
    record.value = value;
    if (!storageReady || storage.putBytes("race", &record, sizeof(record)) != sizeof(record)) {
        Serial.println("Quest: NVS race write failed; no RACE_ACK");
        return false;
    }
    return true;
}
quest::Session core("", "", QUEST_RADIO_CHANNEL, save, saveReboot, saveEnd, saveCelebration, saveRace);

void onReceive(const uint8_t *source, const uint8_t *bytes, int length) {
    if (!source || !bytes || length <= 0 || length > int(quest::RadioLimit)) { ++dropped; return; }
    Datagram message;
    memcpy(message.source, source, 6);
    message.length = static_cast<uint16_t>(length);
    memcpy(message.bytes, bytes, length);
    if (xQueueSend(incoming, &message, 0) != pdTRUE) { ++dropped; }
}
}

bool begin() {
    uint8_t mac[6];
    if (esp_efuse_mac_get_default(mac) != ESP_OK) {
        Serial.println("Quest: factory eFuse MAC read failed");
        return false;
    }
    quest::hardwareId(mac, hardwareValue);
    if (!WiFi.mode(WIFI_STA)) { Serial.println("Quest: Wi-Fi STA initialization failed"); return false; }
    char boot[17];
    snprintf(boot, sizeof(boot), "%08lx%08lx",
             static_cast<unsigned long>(esp_random()), static_cast<unsigned long>(esp_random()));
    core = quest::Session(hardwareValue, boot, QUEST_RADIO_CHANNEL, save, saveReboot, saveEnd,
                          saveCelebration, saveRace);
    storageReady = storage.begin("quest-v1", false);
    if (!storageReady) { Serial.println("Quest: NVS unavailable"); }
    if (storageReady && storage.isKey("reboot")) {
        quest::RebootOperation operation;
        rebootStorageValid = storage.getBytesLength("reboot") == sizeof(operation) &&
            storage.getBytes("reboot", &operation, sizeof(operation)) == sizeof(operation) &&
            core.restoreReboot(operation);
        if (!rebootStorageValid) { Serial.println("Quest: invalid NVS reboot operation; remote reboot disabled"); }
    }
    if (storageReady && storage.isKey("assignment")) {
        StoredAssignment record;
        if (storage.getBytesLength("assignment") != sizeof(record) ||
            storage.getBytes("assignment", &record, sizeof(record)) != sizeof(record) ||
            record.schema != 1 || !core.restore(record.value)) {
            Serial.println("Quest: invalid NVS assignment; waiting for server assignment");
        }
        if (storageReady && storage.isKey("ended")) {
            quest::SessionEnd value;
            if (storage.getBytesLength("ended") != sizeof(value) ||
                storage.getBytes("ended", &value, sizeof(value)) != sizeof(value) || !core.restoreEnd(value)) {
                Serial.println("Quest: invalid NVS session end; radio disabled to prevent obsolete session restore");
                return false;
            }
        }
        if (storageReady && storage.isKey("celebration")) {
            StoredCelebration record;
            if (storage.getBytesLength("celebration") != sizeof(record) ||
                storage.getBytes("celebration", &record, sizeof(record)) != sizeof(record) ||
                record.schema != 1 || !core.restoreCelebration(record.value)) {
                Serial.println("Quest: invalid NVS celebration record; duplicate safety unavailable");
            }
        }
    }
    if (storageReady && storage.isKey("assignment") && storage.isKey("race")) {
        StoredRace record;
        if (storage.getBytesLength("race") != sizeof(record) ||
            storage.getBytes("race", &record, sizeof(record)) != sizeof(record) ||
            record.schema != 1 || !core.restoreRace(record.value)) {
            Serial.println("Quest: invalid NVS race context; radio disabled to prevent obsolete activation");
            return false;
        }
    }
    incoming = xQueueCreate(8, sizeof(Datagram));
    if (!incoming) { Serial.println("Quest: RX queue allocation failed"); return false; }
    radioReady = esp_wifi_set_ps(WIFI_PS_NONE) == ESP_OK &&
        esp_wifi_set_channel(QUEST_RADIO_CHANNEL, WIFI_SECOND_CHAN_NONE) == ESP_OK &&
        esp_now_init() == ESP_OK &&
        esp_now_register_recv_cb(onReceive) == ESP_OK;
    Serial.printf("Quest h=%s ESP-NOW=%s channel=%u BLE test=OFF\n",
                  hardwareValue, radioReady ? "OK" : "ERROR", QUEST_RADIO_CHANNEL);
    return radioReady;
}

void poll(uint32_t now) {
    if (!radioReady) { return; }
    Datagram message;
    for (unsigned count = 0; count < 8 && xQueueReceive(incoming, &message, 0) == pdTRUE; ++count) {
        if (gatewayKnown && memcmp(gateway, message.source, 6)) { ++dropped; continue; }
        const auto previous = core.state();
        const auto result = core.receive(message.bytes, message.length, now, esp_random());
        if (!peerReady && result == quest::ReceiveResult::Accepted) {
            memcpy(gateway, message.source, 6);
            gatewayKnown = true;
            esp_now_peer_info_t peer = {};
            memcpy(peer.peer_addr, message.source, 6);
            peer.channel = QUEST_RADIO_CHANNEL;
            peer.ifidx = WIFI_IF_STA;
            if (esp_now_add_peer(&peer) != ESP_OK) {
                Serial.println("Quest: gateway peer registration failed");
                continue;
            }
            peerReady = true;
        }
        if (result != quest::ReceiveResult::Accepted && result != quest::ReceiveResult::Duplicate) {
            Serial.printf("Quest: rejected RX reason=%u\n", unsigned(result));
        }
        if (previous != core.state()) {
            Serial.printf("Quest: state=%u rev=%lu\n", unsigned(core.state()),
                          static_cast<unsigned long>(core.assignment().revision));
        }
    }
    core.advance(now);
    if (peerReady) {
        char output[quest::RadioLimit + 1];
        size_t length = 0;
        if (core.outgoing(now, esp_random(), output, length) &&
            esp_now_send(gateway, reinterpret_cast<const uint8_t *>(output), length) != ESP_OK) {
            Serial.println("Quest: ESP-NOW send failed (no application ACK)");
        }
    }
    if (core.eventFailed() && !reportedFailure) { Serial.println("Quest: application ACK refused/missing or sequence exhausted"); }
    reportedFailure = core.eventFailed();
    if (core.rebootDue(now)) {
        Serial.println("Quest: persisted manual reboot operation; restarting");
        ESP.restart();
    }
    const uint32_t count = dropped.load();
    if (count != reportedDropped) {
        Serial.printf("Quest: rejected/overflow datagrams=%lu\n", static_cast<unsigned long>(count));
        reportedDropped = count;
    }
}
bool sendShake() {
    if (!core.raceActive()) { return false; }
    if (!radioReady || !peerReady) {
        Serial.println("Quest: SHAKE not sent; radio or gateway peer unavailable");
        return false;
    }
    char output[quest::RadioLimit + 1];
    size_t length = 0;
    if (!core.shake(output, length)) {
        Serial.println("Quest: SHAKE refused; activation or assignment is not confirmed");
        return false;
    }
    if (esp_now_send(gateway, reinterpret_cast<const uint8_t *>(output), length) != ESP_OK) {
        Serial.println("Quest: SHAKE radio send failed; gesture is not retried");
        return false;
    }
    return true;
}
quest::Session &session() { return core; }
const char *hardware() { return hardwareValue; }
bool ready() { return radioReady; }
}
