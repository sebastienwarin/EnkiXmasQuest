#include "RadioControl.h"

#include <Arduino.h>
#include <NimBLEDevice.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <atomic>
#include <string.h>

#ifndef QUEST_RADIO_CHANNEL
#define QUEST_RADIO_CHANNEL 1
#endif
static_assert(QUEST_RADIO_CHANNEL >= 1 && QUEST_RADIO_CHANNEL <= 11, "Radio channel must be 1..11");

namespace radio {
namespace {
struct Received {
    uint8_t bytes[quest::PacketSize];
    bool fromBle;
};

QueueHandle_t incoming = nullptr;
NimBLECharacteristic *statusCharacteristic = nullptr;
NimBLECharacteristic *bulbCharacteristic = nullptr;
std::atomic<uint32_t> droppedCount{0};
std::atomic<uint32_t> radioCount{0};
bool radioReady = false;
bool bulbModeActive = false;
uint16_t identity = 0;
const uint8_t BroadcastAddress[6] = {255, 255, 255, 255, 255, 255};
uint8_t pendingBytes[quest::PacketSize] = {};
unsigned repeatsRemaining = 0;
uint32_t lastSendMs = 0;

void enqueue(const uint8_t *bytes, size_t length, bool fromBle) {
    quest::Order order;
    if (!quest::decodeOrder(bytes, length, order)) {
        ++droppedCount;
        return;
    }
    Received received;
    memcpy(received.bytes, bytes, quest::PacketSize);
    received.fromBle = fromBle;
    if (xQueueSend(incoming, &received, 0) != pdTRUE) { ++droppedCount; }
}

void onRadioReceive(const uint8_t *, const uint8_t *bytes, int length) {
    if (length < 0) { return; }
    ++radioCount;
    enqueue(bytes, static_cast<size_t>(length), false);
}

class CommandCallbacks : public NimBLECharacteristicCallbacks {
    void onWrite(NimBLECharacteristic *characteristic) override {
        const std::string value = characteristic->getValue();
        enqueue(reinterpret_cast<const uint8_t *>(value.data()), value.size(), true);
    }
};

class ServerCallbacks : public NimBLEServerCallbacks {
    void onDisconnect(NimBLEServer *) override {
        NimBLEDevice::startAdvertising();
    }
};

CommandCallbacks commandCallbacks;
ServerCallbacks serverCallbacks;
}

bool begin(uint16_t deviceId) {
    identity = deviceId;
    incoming = xQueueCreate(8, sizeof(Received));
    if (!incoming) { return false; }
    if (WiFi.mode(WIFI_STA) &&
        esp_wifi_set_channel(QUEST_RADIO_CHANNEL, WIFI_SECOND_CHAN_NONE) == ESP_OK &&
        esp_now_init() == ESP_OK) {
        esp_now_peer_info_t peer = {};
        memcpy(peer.peer_addr, BroadcastAddress, sizeof(BroadcastAddress));
        peer.channel = QUEST_RADIO_CHANNEL;
        peer.ifidx = WIFI_IF_STA;
        peer.encrypt = false;
        radioReady = esp_now_add_peer(&peer) == ESP_OK &&
                     esp_now_register_recv_cb(onRadioReceive) == ESP_OK;
    }
    char name[24];
    snprintf(name, sizeof(name), "EnkiQuest-%03u", unsigned(deviceId));
    NimBLEDevice::init(name);
    NimBLEServer *server = NimBLEDevice::createServer();
    server->setCallbacks(&serverCallbacks, false);
    NimBLEService *service = server->createService(ServiceUuid);
    NimBLECharacteristic *command = service->createCharacteristic(CommandUuid, NIMBLE_PROPERTY::WRITE, quest::PacketSize);
    command->setCallbacks(&commandCallbacks);
    statusCharacteristic = service->createCharacteristic(StatusUuid, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY, 20);
    bulbCharacteristic = service->createCharacteristic(BulbUuid, NIMBLE_PROPERTY::READ, quest::PacketSize);
    acknowledge(quest::Order{}, 0);
    service->start();
    NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
    advertising->addServiceUUID(ServiceUuid);
    advertising->setScanResponse(true);
    advertising->start();
    Serial.printf("BLE %s; ESP-NOW %s on channel %u\n", name, radioReady ? "OK" : "ERROR", QUEST_RADIO_CHANNEL);
    return radioReady;
}

void poll(uint32_t nowMs) {
    if (radioReady && repeatsRemaining && nowMs - lastSendMs >= 50) {
        lastSendMs = nowMs;
        --repeatsRemaining;
        if (esp_now_send(BroadcastAddress, pendingBytes, quest::PacketSize) != ESP_OK) {
            ++droppedCount;
        }
    }
}

bool receive(quest::Order &order, bool &fromBle) {
    Received received;
    if (!incoming || xQueueReceive(incoming, &received, 0) != pdTRUE) { return false; }
    fromBle = received.fromBle;
    return quest::decodeOrder(received.bytes, quest::PacketSize, order);
}

bool broadcast(const quest::Order &order, uint32_t nowMs) {
    if (!radioReady) { return false; }
    quest::encodeOrder(order, pendingBytes);
    lastSendMs = nowMs;
    repeatsRemaining = 2;
    const bool sent = esp_now_send(BroadcastAddress, pendingBytes, quest::PacketSize) == ESP_OK;
    if (!sent) { ++droppedCount; }
    return sent;
}

void acknowledge(const quest::Order &order, uint8_t result) {
    if (!statusCharacteristic) { return; }
    uint8_t bytes[quest::PacketSize];
    quest::encodeOrder(order, bytes);
    bytes[1] = 'S';
    bytes[3] = (radioReady ? 1 : 0) | (bulbModeActive ? 2 : 0);
    bytes[12] = uint8_t(order.command);
    bytes[13] = result;
    bytes[14] = identity & 255;
    bytes[15] = identity >> 8;
    const uint32_t count = radioCount.load();
    for (unsigned index = 0; index < 4; ++index) { bytes[16 + index] = count >> (8 * index); }
    statusCharacteristic->setValue(bytes, sizeof(bytes));
    statusCharacteristic->notify();
}

void setBulbMode(bool bulbMode) { bulbModeActive = bulbMode; }

void publishBulbState(const uint8_t *bytes) {
    if (bulbCharacteristic) { bulbCharacteristic->setValue(bytes, quest::PacketSize); }
}

bool ready() { return radioReady; }
uint32_t dropped() { return droppedCount.load(); }

}