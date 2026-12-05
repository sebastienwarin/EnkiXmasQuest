#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_system.h>
#include <esp_partition.h>
#include <nvs.h>
#include <nvs_flash.h>
#include <atomic>
#include <ArduinoJson.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include "Hub.h"
#include "Console.h"

constexpr size_t HubLoopStackBytes = 16 * 1024;
// Session parsing plus synchronous durable NVS writes exceed Arduino's 8 KiB default.
SET_LOOP_TASK_STACK_SIZE(HubLoopStackBytes);

#ifndef QUEST_RADIO_CHANNEL
#define QUEST_RADIO_CHANNEL 1
#endif
static_assert(QUEST_RADIO_CHANNEL >= 1 && QUEST_RADIO_CHANNEL <= 11, "Radio channel must be 1..11");

namespace {
esp_err_t legacyInitResult = ESP_OK;
}
extern "C" esp_err_t __real_nvs_flash_init();
extern "C" esp_err_t __wrap_nvs_flash_init() {
    legacyInitResult = __real_nvs_flash_init();
    // Arduino otherwise erases the legacy migration source before setup().
    return legacyInitResult == ESP_ERR_NVS_NO_FREE_PAGES || legacyInitResult == ESP_ERR_NVS_NEW_VERSION_FOUND
        ? ESP_FAIL : legacyInitResult;
}

namespace {
using virtualhub::Stored;

struct WorkCost {
    uint32_t calls = 0, maximumUs = 0;
    uint64_t totalUs = 0;
    void record(uint32_t start) {
        const uint32_t elapsed = micros() - start;
        ++calls; totalUs += elapsed;
        if (elapsed > maximumUs) { maximumUs = elapsed; }
    }
};
struct MeasureWork {
    WorkCost &cost;
    uint32_t start;
    explicit MeasureWork(WorkCost &value) : cost(value), start(micros()) {}
    ~MeasureWork() { cost.record(start); }
};
WorkCost receiveCost, pollCost, nvsLoadCost, nvsSaveCost, loopCost;

class NvsStore final : public virtualhub::Store {
public:
    bool begin() {
        const auto legacy = nvs_flash_init_partition("hub_legacy");
        if (legacy != ESP_OK) {
            Serial.printf("ERROR NVS init hub_legacy: %s; retained, migration reads may fail\n",
                          esp_err_to_name(legacy));
        }
        const auto result = nvs_flash_init_partition("hub_nvs");
        ready_ = result == ESP_OK;
        if (!ready_) {
            Serial.printf("ERROR NVS init hub_nvs: %s; no erase, enable refused; see manual recovery\n",
                          esp_err_to_name(result));
        }
        return ready_;
    }

    virtualhub::OperationError prepare(size_t count) override {
        const size_t heapRequired = virtualhub::HeapReserveBytes +
            (count + 1) * (sizeof(virtualhub::Slot) + 16);
        if (!virtualhub::sufficientHeap(ESP.getFreeHeap(), ESP.getMaxAllocHeap(),
                                        count, sizeof(virtualhub::Slot))) {
            Serial.printf("ERROR heap budget free=%u required=%u largest=%u; operation refused\n",
                          unsigned(ESP.getFreeHeap()), unsigned(heapRequired), unsigned(ESP.getMaxAllocHeap()));
            return virtualhub::OperationError::OutOfMemory;
        }
        nvs_stats_t stats = {};
        if (!ready_ || nvs_get_stats("hub_nvs", &stats) != ESP_OK) {
            Serial.println("ERROR NVS capacity unavailable; operation refused");
            return virtualhub::OperationError::StorageFailure;
        }
        size_t missing = 0;
        for (size_t i = 0; i < count; ++i) {
            char name[16];
            snprintf(name, sizeof(name), "vbh-%02u", unsigned(i + 1));
            nvs_handle_t handle;
            const auto result = nvs_open_from_partition("hub_nvs", name, NVS_READONLY, &handle);
            if (result == ESP_ERR_NVS_NOT_FOUND) { ++missing; continue; }
            if (result != ESP_OK) {
                Serial.printf("ERROR NVS capacity index=%u: %s\n", unsigned(i + 1), esp_err_to_name(result));
                return virtualhub::OperationError::StorageFailure;
            }
            size_t bytes = 0;
            const auto blob = nvs_get_blob(handle, "state", nullptr, &bytes);
            nvs_close(handle);
            if (blob == ESP_ERR_NVS_NOT_FOUND) { ++missing; }
            else if (blob != ESP_OK) {
                Serial.printf("ERROR NVS capacity blob index=%u: %s\n", unsigned(i + 1), esp_err_to_name(blob));
                return virtualhub::OperationError::StorageFailure;
            }
        }
        const size_t required = virtualhub::nvsRequiredEntries(missing);
        Serial.printf("Budget heap_required=%u NVS_free=%u required=%u missing=%u\n",
                      unsigned(heapRequired), unsigned(stats.free_entries), unsigned(required), unsigned(missing));
        if (stats.free_entries < required) {
            Serial.println("ERROR NVS insufficient reserve; no erase, operation refused");
            return virtualhub::OperationError::StorageFailure;
        }
        return virtualhub::OperationError::None;
    }

    virtualhub::LoadResult load(size_t index, const char *hardware, virtualhub::Durable &value) override {
        MeasureWork measured(nvsLoadCost);
        if (!ready_) { return virtualhub::LoadResult::Error; }
        migration_[index] = false;
        auto result = read("hub_nvs", index, hardware, value);
        if (result != virtualhub::LoadResult::Empty) { return result; }
        result = read("hub_legacy", index, hardware, value);
        if (result == virtualhub::LoadResult::Empty) { result = read("nvs", index, hardware, value); }
        migration_[index] = result == virtualhub::LoadResult::Loaded;
        return result;
    }

    bool commitLoaded(size_t index, const char *hardware, const virtualhub::Durable &value) override {
        if (!migration_[index]) { return true; }
        if (!save(index, hardware, value)) { return false; }
        migration_[index] = false;
        Serial.printf("NVS migrated validated index=%u to hub_nvs; legacy retained, no erase\n", unsigned(index + 1));
        return true;
    }

    bool save(size_t index, const char *hardware, const virtualhub::Durable &value) override {
        MeasureWork measured(nvsSaveCost);
        char name[16];
        snprintf(name, sizeof(name), "vbh-%02u", unsigned(index + 1));
        nvs_handle_t handle;
        const auto opened = nvs_open_from_partition("hub_nvs", name, NVS_READWRITE, &handle);
        if (!ready_ || opened != ESP_OK) {
            Serial.printf("ERROR NVS open index=%u: %s\n", unsigned(index + 1), esp_err_to_name(opened));
            if (opened == ESP_OK) { nvs_close(handle); }
            return false;
        }
        Stored record;
        strcpy(record.hardware, hardware);
        record.value = value;
        auto result = nvs_set_blob(handle, "state", &record, sizeof(record));
        if (result == ESP_OK) { result = nvs_commit(handle); }
        nvs_close(handle);
        const bool saved = result == ESP_OK;
        if (!saved) { Serial.printf("ERROR NVS set/commit/GC: %s\n", esp_err_to_name(result)); }
        if (!saved) { Serial.printf("ERROR NVS write index=%u; no durable ACK\n", unsigned(index + 1)); }
        return saved;
    }

    void status() {
        nvs_stats_t stats = {};
        const auto *partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS, "hub_nvs");
        if (!ready_ || nvs_get_stats("hub_nvs", &stats) != ESP_OK || !partition) {
            Serial.println("ERROR NVS statistics unavailable");
            return;
        }
        Serial.printf("NVS hub_nvs partition=%u bytes used_entries=%u free_entries=%u total_entries=%u namespaces=%u record=%u bytes reserve=%u\n",
                      unsigned(partition->size), unsigned(stats.used_entries), unsigned(stats.free_entries),
                      unsigned(stats.total_entries), unsigned(stats.namespace_count), unsigned(sizeof(Stored)),
                      unsigned(virtualhub::NvsReserveEntries));
        Serial.printf("NVS activation65_required_empty=%u margin_above_reserve=%u\n",
                      unsigned(virtualhub::nvsRequiredEntries(65)),
                      unsigned(stats.free_entries > virtualhub::NvsReserveEntries ?
                               stats.free_entries - virtualhub::NvsReserveEntries : 0));
    }
    void list(size_t first, size_t last) {
        for (size_t i = first; i < last; ++i) {
            char name[16];
            snprintf(name, sizeof(name), "vbh-%02u", unsigned(i + 1));
            nvs_handle_t handle;
            const auto opened = nvs_open_from_partition("hub_nvs", name, NVS_READONLY, &handle);
            if (opened == ESP_ERR_NVS_NOT_FOUND) { continue; }
            if (opened != ESP_OK) { Serial.printf("ERROR NVS stats open index=%u\n", unsigned(i + 1)); continue; }
            size_t entries = 0, bytes = 0;
            const auto entriesResult = nvs_get_used_entry_count(handle, &entries);
            const auto bytesResult = nvs_get_blob(handle, "state", nullptr, &bytes);
            nvs_close(handle);
            if (entriesResult != ESP_OK || (bytesResult != ESP_OK && bytesResult != ESP_ERR_NVS_NOT_FOUND)) {
                Serial.printf("ERROR NVS stats index=%u\n", unsigned(i + 1));
                continue;
            }
            Serial.printf("NVS index=%u entries=%u payload=%u bytes\n", unsigned(i + 1), unsigned(entries), unsigned(bytes));
        }
    }
private:
    bool ready_ = false;
    bool migration_[virtualhub::PrototypeLimit] = {};

    virtualhub::LoadResult read(const char *partition, size_t index, const char *hardware,
                               virtualhub::Durable &value) {
        char name[16];
        snprintf(name, sizeof(name), "vbh-%02u", unsigned(index + 1));
        nvs_handle_t handle;
        const auto opened = nvs_open_from_partition(partition, name, NVS_READONLY, &handle);
        if (opened == ESP_ERR_NVS_NOT_FOUND) { return virtualhub::LoadResult::Empty; }
        if (opened != ESP_OK) {
            Serial.printf("ERROR NVS read %s index=%u: %s\n", partition, unsigned(index + 1), esp_err_to_name(opened));
            return virtualhub::LoadResult::Error;
        }
        Stored record;
        size_t length = sizeof(record);
        const auto result = nvs_get_blob(handle, "state", &record, &length);
        nvs_close(handle);
        if (result == ESP_ERR_NVS_NOT_FOUND) { return virtualhub::LoadResult::Empty; }
        if (result != ESP_OK || !virtualhub::validStored(record, length, hardware)) {
            Serial.printf("ERROR NVS %s identity/schema/length index=%u; activation refused\n",
                          partition, unsigned(index + 1));
            return virtualhub::LoadResult::Error;
        }
        value = record.value;
        return virtualhub::LoadResult::Loaded;
    }

};

NvsStore store;
std::unique_ptr<virtualhub::Hub> hub;
virtualhub::BoundedQueue<virtualhub::Datagram, virtualhub::RxCapacity> rx;
portMUX_TYPE rxMux = portMUX_INITIALIZER_UNLOCKED;
std::atomic<uint32_t> rxInvalid{0}, sentOk{0}, sentFailed{0};
std::atomic<bool> inFlight{false};
std::atomic<int> shakeFlightIndex{-1}, failedShakeIndex{-1};
bool radioReady = false, peerReady = false, radioFault = false;
uint32_t peerDue = 0, flightAt = 0, driverErrors = 0, submitted = 0, peerErrors = 0;
uint32_t rxHandled = 0, rxWaitMaxMs = 0;
uint8_t peerAttempts = 0;
size_t rxPeak = 0;
uint32_t rxDrops = 0, reportedDrops = 0, reportedStorage = 0, reportedSendFailures = 0, reportedReboots = 0;
virtualhub::ConsoleLine console;

const char *stateName(quest::SessionState state) {
    switch (state) {
    case quest::SessionState::Discovering: return "DISCOVERING";
    case quest::SessionState::Registering: return "REGISTERING";
    case quest::SessionState::Waiting: return "WAITING";
    case quest::SessionState::Assigned: return "ASSIGNED";
    case quest::SessionState::Ball: return "BALL";
    case quest::SessionState::Clues: return "CLUES";
    case quest::SessionState::Celebrating: return "CELEBRATING";
    case quest::SessionState::WaitingForNextChallenge: return "WAIT_NEXT_CHALLENGE";
    }
    return "UNKNOWN";
}

const char *shakeRefusalName(virtualhub::ShakeRefusal reason) {
    switch (reason) {
    case virtualhub::ShakeRefusal::NotActive: return "NOT_ACTIVE";
    case virtualhub::ShakeRefusal::Cooldown: return "COOLDOWN";
    case virtualhub::ShakeRefusal::TxBusy: return "TX_BUSY";
    case virtualhub::ShakeRefusal::RadioFailure: return "RADIO_FAILURE";
    default: return "NONE";
    }
}

void onReceive(const uint8_t *source, const uint8_t *bytes, int length) {
    if (!source || !bytes || length <= 0 || length > int(quest::RadioLimit)) { ++rxInvalid; return; }
    virtualhub::Datagram packet;
    memcpy(packet.source, source, 6);
    packet.length = uint16_t(length);
    memcpy(packet.bytes, bytes, size_t(length));
    packet.receivedAtMs = millis();
    portENTER_CRITICAL(&rxMux);
    rx.push(packet);
    portEXIT_CRITICAL(&rxMux);
}

void onSent(const uint8_t *, esp_now_send_status_t result) {
    if (result == ESP_NOW_SEND_SUCCESS) { ++sentOk; }
    else {
        ++sentFailed;
        const int index = shakeFlightIndex.load();
        if (index >= 0) { failedShakeIndex.store(index); }
    }
    shakeFlightIndex.store(-1);
    inFlight.store(false);
}

void activeDuel(size_t index, const virtualhub::Slot &slot, char output[17]) {
    strcpy(output, "-");
    if (!slot.core.raceActive()) { return; }
    virtualhub::Durable durable;
    StaticJsonDocument<512> race;
    if (store.load(index, slot.hardware, durable) != virtualhub::LoadResult::Loaded ||
        deserializeJson(race, durable.race.frame) || !race["d"].is<const char *>()) {
        strcpy(output, "READ_ERROR");
        Serial.printf("ERROR race diagnostics index=%u; no server state inferred\n", unsigned(index + 1));
        return;
    }
    snprintf(output, 17, "%s", race["d"].as<const char *>());
}

void list(size_t first, size_t last) {
    for (size_t i = first; i < last; ++i) {
        const auto &s = *hub->slot(i);
        const auto &c = s.counters;
        char duel[17];
        activeDuel(i, s, duel);
        Serial.printf("#%u h=%s b=%s state=%s registered=%u session=%s rev=%u race=%s d=%s n=%u failed=%u reboot_failed=%u\n",
                      unsigned(i + 1), s.hardware, s.boot, stateName(s.core.state()), s.core.registered(),
                      s.core.sessionId(), unsigned(s.core.assignment().revision),
                      s.core.raceActive() ? "ACTIVE" : "IDLE", duel, unsigned(s.core.raceRevision()),
                      s.core.eventFailed(), s.rebootFailed);
        Serial.printf("  tx HELLO=%u ACK=%u SYNC=%u PRESENCE=%u rx HELLO_ACK=%u EVENT_ACK=%u rejected=%u writes=%u\n",
                      unsigned(c.hello), unsigned(c.ack), unsigned(c.sync), unsigned(c.presence),
                      unsigned(c.helloAck), unsigned(c.eventAck), unsigned(c.rejected), unsigned(c.writes));
        Serial.printf("  local assigned_confirmed=%u presence_dequeued=%u storage_failed=%u registration_ms=%u ack_submit_max_ms=%u event_ack_max_ms=%u\n",
                      s.assigned, s.present, s.storageFailed, unsigned(c.registrationMs),
                      unsigned(c.ackSubmitMaxMs), unsigned(c.eventAckMaxMs));
        Serial.printf("  SHAKE requested=%u refused=%u radio_submitted=%u errors=%u canceled=%u last=%s\n",
                      unsigned(c.shakeRequested), unsigned(c.shakeRefused), unsigned(c.shakeSubmitted),
                      unsigned(c.shakeErrors), unsigned(c.shakeCanceled), shakeRefusalName(s.lastShakeRefusal));
        Serial.printf("  HELLO_first_ms=%u pending=%s q=%u age_ms=%u event_q=%u event_first_dequeued_at_ms=%u\n",
                      unsigned(c.helloFirstMs), s.length ? virtualhub::frameName(s.pendingKind) : "-",
                      unsigned(s.length ? s.pendingSequence : 0),
                      unsigned(s.length ? millis() - s.pendingAt : 0), unsigned(s.eventSequence), unsigned(s.eventSentAt));
    }
    store.list(first, last);
}

void latency(const char *name, const virtualhub::Latency &value) {
    Serial.printf("latency %s n=%u max_ms=%u hist_le_50_250_1000_3000_10000_30000_gt=%u,%u,%u,%u,%u,%u,%u\n",
                  name, unsigned(value.count), unsigned(value.maximumMs), unsigned(value.buckets[0]),
                  unsigned(value.buckets[1]), unsigned(value.buckets[2]), unsigned(value.buckets[3]),
                  unsigned(value.buckets[4]), unsigned(value.buckets[5]), unsigned(value.buckets[6]));
}

void work(const char *name, const WorkCost &value) {
    Serial.printf("work %s calls=%u total_us=%llu max_us=%u\n", name, unsigned(value.calls),
                  static_cast<unsigned long long>(value.totalUs), unsigned(value.maximumUs));
}

void status() {
    size_t rxSize;
    portENTER_CRITICAL(&rxMux);
    rxSize = rx.size();
    rxPeak = rx.peak();
    rxDrops = rx.dropped();
    portEXIT_CRITICAL(&rxMux);
    const auto &m = hub->metrics();
    size_t registered = 0, assigned = 0, present = 0, errors = 0, racing = 0;
    uint32_t hello = 0, ack = 0, eventAck = 0, registrationMax = 0, ackMax = 0, confirmationMax = 0;
    uint32_t shakeRequested = 0, shakeRefused = 0, shakeSubmitted = 0, shakeErrors = 0, shakeCanceled = 0;
    uint32_t shakeExpired = 0, presenceGap = 0;
    for (size_t i = 0; i < hub->count(); ++i) {
        const auto &s = *hub->slot(i);
        registered += s.core.registered();
        assigned += s.assigned;
        present += s.present && s.core.registered() && !s.core.linkLost(millis());
        errors += s.storageFailed || s.rebootFailed || s.core.eventFailed();
        racing += s.core.raceActive();
        shakeExpired += s.counters.shakeExpired;
        if (s.counters.presenceGapMaxMs > presenceGap) { presenceGap = s.counters.presenceGapMaxMs; }
        if (s.counters.presence && millis() - s.counters.presenceAt > presenceGap) {
            presenceGap = millis() - s.counters.presenceAt;
        }
        hello += s.counters.hello; ack += s.counters.ack; eventAck += s.counters.eventAck;
        shakeRequested += s.counters.shakeRequested; shakeRefused += s.counters.shakeRefused;
        shakeSubmitted += s.counters.shakeSubmitted; shakeErrors += s.counters.shakeErrors;
        shakeCanceled += s.counters.shakeCanceled;
        if (s.counters.registrationMs > registrationMax) { registrationMax = s.counters.registrationMs; }
        if (s.counters.ackSubmitMaxMs > ackMax) { ackMax = s.counters.ackSubmitMaxMs; }
        if (s.counters.eventAckMaxMs > confirmationMax) { confirmationMax = s.counters.eventAckMaxMs; }
    }
    Serial.printf("Virtual Buddy Hub configured=%u limit=65 channel=%u gateway=%u peer=%u radio=%u fault=%u\n",
                  unsigned(hub->count()), QUEST_RADIO_CHANNEL, hub->gatewayKnown(), peerReady, radioReady, radioFault);
    Serial.printf("local registered=%u assigned_confirmed=%u presence_dequeued_recent_link=%u errors=%u (server online must be checked in Admin)\n",
                  unsigned(registered), unsigned(assigned), unsigned(present), unsigned(errors));
    Serial.printf("local racing=%u presence_gap_max_ms=%u starvation_warning=%u SHAKE_expired=%u\n",
                  unsigned(racing), unsigned(presenceGap), presenceGap > 10000, unsigned(shakeExpired));
    Serial.printf("RX=%u/8 peak=%u dropped=%u invalid=%u foreign=%u TX=%u/10 peak=%u shakes_pending=%u/10 canceled=%u in_flight=%u\n",
                  unsigned(rxSize), unsigned(rxPeak), unsigned(rxDrops), unsigned(rxInvalid.load()),
                  unsigned(m.foreignSource), unsigned(m.txSize), unsigned(m.txPeak), unsigned(m.shakeSize),
                  unsigned(m.canceled), inFlight.load());
    Serial.printf("radio submitted=%u MAC_OK=%u MAC_FAIL=%u driver_errors=%u peer_errors=%u core_invalid=%u storage_errors=%u\n",
                  unsigned(submitted), unsigned(sentOk.load()), unsigned(sentFailed.load()), unsigned(driverErrors),
                  unsigned(peerErrors), unsigned(m.invalid), unsigned(m.storageErrors));
    Serial.printf("scheduler backpressure_polls=%u paced_calls=%u promotions=%u wait_max_ms=%u\n",
                  unsigned(m.backpressurePolls), unsigned(m.pacedCalls), unsigned(m.promoted), unsigned(m.waitMaxMs));
    Serial.printf("backpressure pending_slot=%u pool_full=%u responses_kept=%u RX_handled=%u RX_wait_max_ms=%u\n",
                  unsigned(m.pendingBlockedPolls), unsigned(m.poolBlockedPolls), unsigned(m.duplicateResponsesKept),
                  unsigned(rxHandled), unsigned(rxWaitMaxMs));
    Serial.printf("saturation TX=%u SHAKE=%u RX=%u TX_driver_avg_millihz=%u (since boot)\n",
                  m.txSize == virtualhub::TxCapacity, m.shakeSize == virtualhub::ShakeCapacity,
                  rxSize == virtualhub::RxCapacity, unsigned(uint64_t(submitted) * 1000000 / (millis() ? millis() : 1)));
    Serial.printf("SHAKE requested=%u refused=%u radio_submitted=%u errors=%u canceled=%u cooldown_ms=%u max_queue_ms=%u\n",
                  unsigned(shakeRequested), unsigned(shakeRefused), unsigned(shakeSubmitted),
                  unsigned(shakeErrors), unsigned(shakeCanceled), unsigned(virtualhub::ShakeCooldownMs),
                  unsigned(virtualhub::ShakeMaxWaitMs));
    Serial.printf("ACK dequeued=%u EVENT_ACK_received=%u HELLO=%u registration_max_ms=%u ack_submit_max_ms=%u confirmation_max_ms=%u\n",
                  unsigned(ack), unsigned(eventAck), unsigned(hello), unsigned(registrationMax), unsigned(ackMax), unsigned(confirmationMax));
    Serial.printf("heap free=%u minimum=%u largest=%u reserve=%u Session=%u Slot=%u Hub=%u RX_FIFO=%u bytes\n",
                  unsigned(ESP.getFreeHeap()), unsigned(ESP.getMinFreeHeap()), unsigned(ESP.getMaxAllocHeap()),
                  unsigned(virtualhub::HeapReserveBytes), unsigned(sizeof(quest::Session)), unsigned(sizeof(virtualhub::Slot)),
                  unsigned(sizeof(virtualhub::Hub)), unsigned(sizeof(rx)));
    const auto stackMinimumFree = uxTaskGetStackHighWaterMark(nullptr);
    Serial.printf("loop_stack bytes=%u minimum_free_bytes=%u low_margin_warning=%u\n",
                  unsigned(HubLoopStackBytes), unsigned(stackMinimumFree), stackMinimumFree < 2048);
    for (size_t i = 0; i < virtualhub::FrameKindCount; ++i) {
        const auto &traffic = m.traffic[i];
        if (!traffic.generated) { continue; }
        const char *name = virtualhub::frameName(virtualhub::FrameKind(i));
        Serial.printf("traffic %s generated=%u dequeued=%u driver_accepted=%u driver_rejected=%u canceled=%u bytes_accepted=%u\n",
                      name, unsigned(traffic.generated), unsigned(traffic.dequeued), unsigned(traffic.driverAccepted),
                      unsigned(traffic.driverRejected), unsigned(traffic.canceled), unsigned(traffic.bytesAccepted));
        latency(name, traffic.queueWait);
    }
    latency("BEACON_to_first_HELLO_dequeue", m.helloFirst);
    latency("first_HELLO_dequeue_to_HELLO_ACK", m.helloReturn);
    latency("event_dequeue_to_matching_EVENT_ACK", m.eventReturn);
    work("Hub_receive", receiveCost); work("Hub_poll", pollCost);
    work("NVS_load", nvsLoadCost); work("NVS_save", nvsSaveCost); work("loop_body", loopCost);
    store.status();
}

void consoleOutput(const char *line) { Serial.println(line); }

void serialPoll() {
    for (unsigned budget = 0; budget < 64 && Serial.available(); ++budget) {
        if (!console.feed(char(Serial.read()))) { continue; }
        const auto command = virtualhub::consoleExecute(console.text(), console.overflow(), hub.get(),
                                                       radioReady && !radioFault, consoleOutput, millis(),
                                                       peerReady && !radioFault);
        if (hub && command == virtualhub::Command::Status) { status(); }
        if (hub && command == virtualhub::Command::List) {
            const auto parsed = virtualhub::parseCommand(console.text());
            if ((!parsed.argument && !parsed.last) ||
                (parsed.argument && parsed.last <= hub->count() && parsed.last - parsed.argument < 10)) {
                list(parsed.argument ? parsed.argument - 1 : 0,
                     parsed.last ? parsed.last : (hub->count() < 10 ? hub->count() : 10));
            }
        }
        if (hub && command == virtualhub::Command::Enable) { status(); }
    }
}
}

void setup() {
    Serial.begin(115200);
    Serial.println("\nVirtual Buddy Hub - HARDWARE SIMULATION - ACCEPTANCE SESSION ONLY");
    Serial.println("No TX until UART enable <1|4|10|20|35|50|65>. Hardware qualification above 10 pending. No HTTP, BLE, LED or IMU.");
    if (legacyInitResult != ESP_OK) {
        Serial.printf("ERROR legacy NVS init: %s; retained, no Arduino auto-erase; migration may be blocked\n",
                      esp_err_to_name(legacyInitResult));
    }
    store.begin();
    virtualhub::consoleHelp(consoleOutput);
    uint8_t mac[6];
    if (esp_efuse_mac_get_default(mac) != ESP_OK) { Serial.println("ERROR factory MAC; stopped"); return; }
    const bool wifiReady = WiFi.mode(WIFI_STA);
    const uint64_t seed = (uint64_t(esp_random()) << 32) | esp_random();
    hub.reset(new (std::nothrow) virtualhub::Hub(mac, seed, QUEST_RADIO_CHANNEL, store));
    if (!hub) { Serial.println("ERROR OUT_OF_MEMORY: Hub allocation; stopped"); return; }
    radioReady = wifiReady &&
        esp_wifi_set_ps(WIFI_PS_NONE) == ESP_OK &&
        esp_wifi_set_channel(QUEST_RADIO_CHANNEL, WIFI_SECOND_CHAN_NONE) == ESP_OK &&
        esp_now_init() == ESP_OK &&
        esp_now_register_recv_cb(onReceive) == ESP_OK &&
        esp_now_register_send_cb(onSent) == ESP_OK;
    if (!radioReady) { Serial.println("ERROR RADIO_FAILURE: ESP-NOW initialization; TX disabled"); }
    status();
}

void loop() {
    if (!hub) { delay(10); return; }
    const uint32_t loopStarted = micros();
    serialPoll();
    const uint32_t now = millis();
    virtualhub::Datagram packet;
    for (unsigned budget = 0; budget < 4; ++budget) {
        portENTER_CRITICAL(&rxMux);
        const bool available = rx.pop(packet);
        rxDrops = rx.dropped();
        portEXIT_CRITICAL(&rxMux);
        if (!available) { break; }
        ++rxHandled;
        const uint32_t wait = millis() - packet.receivedAtMs;
        if (wait > rxWaitMaxMs) { rxWaitMaxMs = wait; }
        if (radioReady) {
            MeasureWork measured(receiveCost);
            hub->receive(packet, now, esp_random());
        }
    }
    if (radioReady && hub->gatewayKnown() && !peerReady && !radioFault && int32_t(now - peerDue) >= 0) {
        esp_now_peer_info_t peer = {};
        memcpy(peer.peer_addr, hub->gateway(), 6);
        peer.channel = QUEST_RADIO_CHANNEL;
        peer.ifidx = WIFI_IF_STA;
        if (esp_now_add_peer(&peer) == ESP_OK) { peerReady = true; }
        else {
            ++peerErrors;
            radioFault = ++peerAttempts >= 3;
            peerDue = now + 100 + esp_random() % 101;
            Serial.printf("ERROR RADIO_FAILURE: gateway peer registration attempt=%u; fault=%u\n", peerAttempts, radioFault);
        }
    }
    if (inFlight.load() && now - flightAt > 2000 && !radioFault) {
        radioFault = true;
        ++driverErrors;
        const int shakeIndex = shakeFlightIndex.exchange(-1);
        if (shakeIndex >= 0) {
            hub->radioCompletionFailure(size_t(shakeIndex));
            Serial.printf("ERROR SHAKE_TX_TIMEOUT: #%u; radio TX disabled, no retry\n",
                          unsigned(shakeIndex + 1));
        } else {
            Serial.println("ERROR RADIO_FAILURE: ESP-NOW completion timeout; TX latched OFF until Hub reset");
        }
    }
    if (peerReady && !radioFault) {
        const int failedShake = failedShakeIndex.exchange(-1);
        if (failedShake >= 0) {
            hub->radioCompletionFailure(size_t(failedShake));
            Serial.printf("ERROR SHAKE_MAC_FAILURE: virtual Buddy #%u; no retry\n",
                          unsigned(failedShake + 1));
        }
        {
            MeasureWork measured(pollCost);
            hub->poll(now, esp_random());
        }
        char bytes[quest::RadioLimit + 1];
        size_t length;
        if (!inFlight.load() && hub->take(now, esp_random(), bytes, length)) {
            const size_t shakeIndex = hub->lastTakenShakeIndex();
            if (shakeIndex < hub->count()) { shakeFlightIndex.store(int(shakeIndex)); }
            flightAt = now;
            inFlight.store(true);
            if (esp_now_send(hub->gateway(), reinterpret_cast<const uint8_t *>(bytes), length) != ESP_OK) {
                hub->driverSubmission(false);
                inFlight.store(false);
                shakeFlightIndex.store(-1);
                ++driverErrors;
                if (shakeIndex < hub->count()) {
                    hub->radioSubmission(shakeIndex, false);
                    Serial.printf("ERROR SHAKE_TX_FAILURE: #%u; no retry\n",
                                  unsigned(shakeIndex + 1));
                } else {
                    Serial.println("ERROR RADIO_FAILURE: ESP-NOW driver rejected frame; Session retry policy retained");
                }
            } else {
                hub->driverSubmission(true);
                ++submitted;
                if (shakeIndex < hub->count()) {
                    hub->radioSubmission(shakeIndex, true);
                }
            }
        }
    }
    if (rxDrops != reportedDrops || hub->metrics().storageErrors != reportedStorage ||
        sentFailed.load() != reportedSendFailures || hub->metrics().rebootErrors != reportedReboots) {
        reportedDrops = rxDrops;
        reportedStorage = hub->metrics().storageErrors;
        reportedSendFailures = sentFailed.load();
        reportedReboots = hub->metrics().rebootErrors;
        Serial.printf("ERROR totals RX_drop=%u storage=%u MAC_FAIL=%u logical_reboot=%u; inspect status/list and RAM/NVS diagnostics\n",
                      unsigned(reportedDrops), unsigned(reportedStorage), unsigned(reportedSendFailures), unsigned(reportedReboots));
    }
    loopCost.record(loopStarted);
    delay(1);
}
