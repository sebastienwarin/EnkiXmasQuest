#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_system.h>
#include <atomic>
#include "Gateway.h"
#include "OrderedRx.h"

#ifndef QUEST_RADIO_CHANNEL
#define QUEST_RADIO_CHANNEL 1
#endif
static_assert(QUEST_RADIO_CHANNEL >= 1 && QUEST_RADIO_CHANNEL <= 11, "Invalid radio channel");

namespace {
constexpr uint8_t Broadcast[6] = {255, 255, 255, 255, 255, 255};
gateway::OrderedRx incoming;
portMUX_TYPE receiveMux = portMUX_INITIALIZER_UNLOCKED;
std::atomic<uint32_t> dropped{0};
std::atomic<uint32_t> invalid{0};

bool send(const char *bytes, size_t length) {
    return esp_now_send(Broadcast, reinterpret_cast<const uint8_t *>(bytes), length) == ESP_OK;
}
Preferences quotaStorage;
bool quotaStorageReady = false;
struct StoredQuota {
    uint32_t schema = 1;
    gateway::ActivationQuota value;
};
bool saveQuota(size_t index, const gateway::ActivationQuota &value) {
    char key[8];
    snprintf(key, sizeof(key), "r%u", unsigned(index));
    StoredQuota record;
    record.value = value;
    return quotaStorageReady && quotaStorage.putBytes(key, &record, sizeof(record)) == sizeof(record);
}
gateway::Gateway bridge(QUEST_RADIO_CHANNEL, "0000000000000000", send, saveQuota);

void receive(const uint8_t *source, const uint8_t *bytes, int length) {
    if (!source || !bytes || length <= 0 || length > int(gateway::RadioLimit)) { ++invalid; return; }
    portENTER_CRITICAL(&receiveMux);
    const bool retained = incoming.push(source, reinterpret_cast<const char *>(bytes), length, millis());
    if (!retained) { ++dropped; }
    portEXIT_CRITICAL(&receiveMux);
}

bool beginRadio() {
    WiFi.persistent(false);
    WiFi.setAutoReconnect(false);
    if (!WiFi.mode(WIFI_STA) || esp_wifi_set_ps(WIFI_PS_NONE) != ESP_OK ||
        esp_wifi_set_channel(QUEST_RADIO_CHANNEL, WIFI_SECOND_CHAN_NONE) != ESP_OK ||
        esp_now_init() != ESP_OK || esp_now_register_recv_cb(receive) != ESP_OK) { return false; }
    esp_now_peer_info_t peer = {};
    memcpy(peer.peer_addr, Broadcast, sizeof(Broadcast));
    peer.channel = QUEST_RADIO_CHANNEL;
    peer.ifidx = WIFI_IF_STA;
    return esp_now_add_peer(&peer) == ESP_OK;
}
}

void setup() {
    Serial.begin(115200);
    quotaStorageReady = quotaStorage.begin("quest-race", false);
    if (quotaStorageReady) {
        for (size_t index = 0; index < gateway::DeviceLimit; ++index) {
            char key[8];
            snprintf(key, sizeof(key), "r%u", unsigned(index));
            if (!quotaStorage.isKey(key)) { continue; }
            StoredQuota record;
            if (quotaStorage.getBytesLength(key) != sizeof(record) ||
                quotaStorage.getBytes(key, &record, sizeof(record)) != sizeof(record) ||
                record.schema != 1 || !bridge.restoreActivationQuota(index, record.value)) {
                quotaStorageReady = false;
                break;
            }
        }
    }
    char boot[17];
    snprintf(boot, sizeof(boot), "%08lx%08lx",
             static_cast<unsigned long>(esp_random()), static_cast<unsigned long>(esp_random()));
    bridge.begin(beginRadio(), boot);
}
void loop() {
    for (unsigned count = 0; count < 256 && Serial.available(); ++count) {
        bridge.serialByte(static_cast<char>(Serial.read()), millis());
    }
    gateway::OrderedRx::Packet packet;
    for (unsigned count = 0; count < 4 && bridge.canReceive(); ++count) {
        portENTER_CRITICAL(&receiveMux);
        const bool retained = incoming.pop(packet);
        portEXIT_CRITICAL(&receiveMux);
        if (!retained) { break; }
        if (packet.gap) { bridge.receiveGap(packet.rank, packet.invalid ? "INVALID" : "DROPPED"); }
        else { bridge.receive(packet.source, packet.bytes, packet.length, packet.ms, packet.rank); }
    }
    portENTER_CRITICAL(&receiveMux);
    incoming.observeTime(millis());
    const uint32_t high = incoming.high();
    const uint32_t classifiedLost = incoming.lost();
    const uint32_t droppedCount = dropped.exchange(0);
    const bool exhausted = incoming.fault();
    portEXIT_CRITICAL(&receiveMux);
    bridge.receiveHighWater(high);
    static bool exhaustionReported = false;
    if (exhausted && !exhaustionReported) {
        exhaustionReported = true; bridge.dropped(1, "RX_EPOCH_EXHAUSTED");
    }
    static uint32_t previousLost = 0;
    const uint32_t classifiedDelta = classifiedLost - previousLost;
    previousLost = classifiedLost;
    bridge.dropped(droppedCount - classifiedDelta);
    bridge.dropped(classifiedDelta, "RX_QUEUE_FULL", false);
    bridge.dropped(invalid.exchange(0), "INVALID_RADIO");
    bridge.tick(millis(), esp_random());
    static char output[gateway::LineLimit + 2];
    static size_t length = 0;
    static size_t offset = 0;
    if (offset == length && bridge.output(output, length)) { offset = 0; }
    const size_t available = static_cast<size_t>(Serial.availableForWrite());
    if (offset < length && available) {
        const size_t remaining = length - offset;
        offset += Serial.write(reinterpret_cast<const uint8_t *>(output + offset),
                               remaining < available ? remaining : available);
    }
}