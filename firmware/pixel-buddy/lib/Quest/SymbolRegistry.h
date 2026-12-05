#pragma once

#include <stdint.h>

namespace quest {

enum class PersonalSymbol : uint8_t {
    Circle = 1,
    Square = 2,
    Triangle = 3,
    Cross = 4,
    Line = 5,
    Heart = 6,
    Star = 7,
};

struct SymbolDefinition {
    uint8_t id;
    const char *name;
    uint8_t rows[8];
};

const SymbolDefinition *symbolDefinition(uint8_t id);

}
