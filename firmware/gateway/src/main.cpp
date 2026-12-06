#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_system.h>
#include <atomic>
#include <new>
#include "Gateway.h"
#include "OrderedRx.h"

#ifndef QUEST_RADIO_CHANNEL
#define QUEST_RADIO_CHANNEL 1
#endif
static_assert(QUEST_RADIO_CHANNEL >= 1 && QUEST_RADIO_CHANNEL <= 11, "Invalid radio channel");
#ifndef QUEST_GATEWAY_BAUD
#define QUEST_GATEWAY_BAUD 921600
#endif
#ifndef QUEST_GATEWAY_FW
#define QUEST_GATEWAY_FW "gw-12.3.0"
#endif

namespace {
constexpr uint8_t Broadcast[6] = {255, 255, 255, 255, 255, 255};
// Heap-allocated in setup() before WiFi: ~17 KiB does not fit static DRAM alongside the output ring.
gateway::OrderedRx *incoming = nullptr;
portMUX_TYPE receiveMux = portMUX_INITIALIZER_UNLOCKED;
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
    incoming->push(source, reinterpret_cast<const char *>(bytes), length, millis());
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
    // Buffers must be sized before begin(); RX absorbs host bursts, TX smooths the output ring.
    Serial.setRxBufferSize(4096);
    Serial.setTxBufferSize(4096);
    Serial.begin(QUEST_GATEWAY_BAUD);
    bridge.firmware(QUEST_GATEWAY_FW);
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
    incoming = new (std::nothrow) gateway::OrderedRx();
    // Without ingress or output storage the radio stays off: GATEWAY_READY reports radio_ready=false.
    bridge.begin(incoming && bridge.outputReady() && beginRadio(), boot);
}
static uint32_t pumpIngress() {
    uint32_t peak = 0;
    gateway::OrderedRx::Packet packet;
    for (unsigned count = 0; count < 8 && bridge.canReceive(); ++count) {
        portENTER_CRITICAL(&receiveMux);
        const bool retained = incoming->pop(packet);
        portEXIT_CRITICAL(&receiveMux);
        if (!retained) { break; }
        if (packet.gap) { bridge.receiveGap(packet.rank, packet.invalid ? "INVALID" : "DROPPED"); }
        else { bridge.receive(packet.source, packet.bytes, packet.length, packet.ms, packet.rank); }
    }
    portENTER_CRITICAL(&receiveMux);
    incoming->observeTime(millis());
    const uint32_t high = incoming->high();
    const uint32_t rankedLost = incoming->lost();
    const uint32_t criticalLost = incoming->critical();
    const uint32_t telemetryLost = incoming->telemetry();
    peak = incoming->peak();
    const bool exhausted = incoming->fault();
    portEXIT_CRITICAL(&receiveMux);
    bridge.receiveHighWater(high);
    static bool exhaustionReported = false;
    if (exhausted && !exhaustionReported) {
        exhaustionReported = true; bridge.dropped(1, "RX_EPOCH_EXHAUSTED");
    }
    static uint32_t previousRanked = 0, previousCritical = 0, previousTelemetry = 0;
    // Unranked critical frames are race losses now; ranked ones count when their RX_GAP is emitted.
    bridge.dropped(criticalLost - previousCritical);
    bridge.dropped(rankedLost - previousRanked, "RX_QUEUE_FULL", false);
    bridge.telemetryDropped(telemetryLost - previousTelemetry);
    previousCritical = criticalLost; previousRanked = rankedLost; previousTelemetry = telemetryLost;
    bridge.dropped(invalid.exchange(0), "INVALID_RADIO");
    return peak;
}
void loop() {
    for (unsigned count = 0; count < 2048 && Serial.available(); ++count) {
        bridge.serialByte(static_cast<char>(Serial.read()), millis());
    }
    const uint32_t peak = incoming ? pumpIngress() : 0;
    bridge.health(ESP.getFreeHeap(), ESP.getMinFreeHeap(), peak);
    bridge.tick(millis(), esp_random());
    static char output[gateway::LineLimit + 2];
    static size_t length = 0;
    static size_t offset = 0;
    // Never block: only write what the UART TX buffer accepts, several lines per loop if possible.
    for (unsigned lines = 0; lines < 16; ++lines) {
        if (offset == length) {
            if (!bridge.output(output, length)) { break; }
            offset = 0;
        }
        const size_t available = static_cast<size_t>(Serial.availableForWrite());
        if (!available) { break; }
        const size_t remaining = length - offset;
        const size_t written = Serial.write(reinterpret_cast<const uint8_t *>(output + offset),
                                            remaining < available ? remaining : available);
        offset += written;
        if (offset < length || !written) { break; }
    }
}