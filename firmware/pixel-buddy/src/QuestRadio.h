#pragma once

#include "Session.h"

namespace production {
bool begin();
void poll(uint32_t now);
bool sendShake();
quest::Session &session();
const char *hardware();
bool ready();
}
