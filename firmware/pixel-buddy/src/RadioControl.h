#pragma once

#include "Control.h"

namespace radio {

constexpr char ServiceUuid[] = "c40b0001-72a2-4b6e-a4c7-91eaa5e0c001";
constexpr char CommandUuid[] = "c40b0002-72a2-4b6e-a4c7-91eaa5e0c001";
constexpr char StatusUuid[] = "c40b0003-72a2-4b6e-a4c7-91eaa5e0c001";
constexpr char BulbUuid[] = "c40b0004-72a2-4b6e-a4c7-91eaa5e0c001";

bool begin(uint16_t deviceId);
void poll(uint32_t nowMs);
bool receive(quest::Order &order, bool &fromBle);
bool broadcast(const quest::Order &order, uint32_t nowMs);
void acknowledge(const quest::Order &order, uint8_t result);
void setBulbMode(bool bulbMode);
void publishBulbState(const uint8_t *bytes);
bool ready();
uint32_t dropped();

}