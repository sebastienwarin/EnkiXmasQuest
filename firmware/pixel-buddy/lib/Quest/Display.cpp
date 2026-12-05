#include "Display.h"

namespace quest {
namespace {
const uint8_t Glyphs[36][7] = {
    {14, 17, 19, 21, 25, 17, 14},
    {4, 12, 4, 4, 4, 4, 14},
    {14, 17, 1, 2, 4, 8, 31},
    {30, 1, 1, 14, 1, 1, 30},
    {2, 6, 10, 18, 31, 2, 2},
    {31, 16, 16, 30, 1, 1, 30},
    {14, 16, 16, 30, 17, 17, 14},
    {31, 1, 2, 4, 8, 8, 8},
    {14, 17, 17, 14, 17, 17, 14},
    {14, 17, 17, 15, 1, 1, 14},
    {14, 17, 17, 31, 17, 17, 17},
    {30, 17, 17, 30, 17, 17, 30},
    {14, 17, 16, 16, 16, 17, 14},
    {30, 17, 17, 17, 17, 17, 30},
    {31, 16, 16, 30, 16, 16, 31},
    {31, 16, 16, 30, 16, 16, 16},
    {14, 17, 16, 23, 17, 17, 15},
    {17, 17, 17, 31, 17, 17, 17},
    {14, 4, 4, 4, 4, 4, 14},
    {7, 2, 2, 2, 2, 18, 12},
    {17, 18, 20, 24, 20, 18, 17},
    {16, 16, 16, 16, 16, 16, 31},
    {17, 27, 21, 21, 17, 17, 17},
    {17, 25, 21, 19, 17, 17, 17},
    {14, 17, 17, 17, 17, 17, 14},
    {30, 17, 17, 30, 16, 16, 16},
    {14, 17, 17, 17, 21, 18, 13},
    {30, 17, 17, 30, 20, 18, 17},
    {15, 16, 16, 14, 1, 1, 30},
    {31, 4, 4, 4, 4, 4, 4},
    {17, 17, 17, 17, 17, 17, 14},
    {17, 17, 17, 17, 17, 10, 4},
    {17, 17, 17, 21, 21, 21, 10},
    {17, 17, 10, 4, 10, 17, 17},
    {17, 17, 10, 4, 4, 4, 4},
    {31, 1, 2, 4, 8, 16, 31}
};
}

void render(const Game &game, const Identity &identity, Frame &frame) {
    frame = Frame{};
    if (game.transitioning()) { return; }
    if (game.state() == State::Locked) {
        frame.pixels[Game::TargetY * 8 + Game::TargetX] = 0xFF5000;
        const bool onTarget = game.pixelX() == Game::TargetX && game.pixelY() == Game::TargetY;
        frame.pixels[game.pixelY() * 8 + game.pixelX()] = onTarget ? 0xFFFFFF : 0x0088FF;
        const unsigned progressPixels = static_cast<unsigned>(game.progress() * 8);
        for (unsigned column = 0; column < progressPixels && column < 8; ++column) {
            frame.pixels[56 + column] = 0x00FF40;
        }
        return;
    }
    if (game.state() == State::Color) {
        renderTeamIdentity(identity.shape, identity.color, frame.pixels);
        return;
    }
    const int glyphIndex = game.state() == State::Digit ? identity.digit : 10 + identity.letter - 'A';
    if (glyphIndex < 0 || glyphIndex >= 36) {
        return;
    }
    for (unsigned row = 0; row < 7; ++row) {
        for (unsigned column = 0; column < 5; ++column) {
            if (Glyphs[glyphIndex][row] & (1U << (4 - column))) {
                frame.pixels[row * 8 + column + 1] = identity.color;
            }
        }
    }
}

bool renderSymbol(uint8_t symbolId, uint32_t color, Frame &frame) {
    frame = Frame{};
    const SymbolDefinition *symbol = symbolDefinition(symbolId);
    if (!symbol) { return false; }
    for (unsigned row = 0; row < 8; ++row) {
        for (unsigned column = 0; column < 8; ++column) {
            if (symbol->rows[row] & (0x80 >> column)) {
                frame.pixels[row * 8 + column] = color;
            }
        }
    }
    return true;
}

}