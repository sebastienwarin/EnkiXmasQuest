#pragma once

#include "Quest.h"
#include "SymbolRegistry.h"
#include "TeamIdentity.h"

namespace quest {

struct Identity {
    uint32_t color;
    uint8_t digit;
    char letter;
    TeamShape shape;
    constexpr Identity(uint32_t teamColor, uint8_t position, char clueLetter,
                       TeamShape teamShape = TeamShape::Circle)
        : color(teamColor), digit(position), letter(clueLetter), shape(teamShape) {}
};

struct Frame {
    uint32_t pixels[64] = {};
};

void render(const Game &game, const Identity &identity, Frame &frame);
bool renderSymbol(uint8_t symbolId, uint32_t color, Frame &frame);

}