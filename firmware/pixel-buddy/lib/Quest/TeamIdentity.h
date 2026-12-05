#pragma once

#include <stdint.h>
#include <string.h>

namespace quest {

enum class TeamShape : uint8_t { Circle, Square, Diamond };

inline TeamShape teamShape(const char *team) {
    if (!team || strlen(team) != 3 || team[0] != 'T') { return TeamShape::Circle; }
    if (team[1] == '1' && team[2] == '0') { return TeamShape::Circle; }
    if (team[1] != '0' || team[2] < '1' || team[2] > '9') { return TeamShape::Circle; }
    return static_cast<TeamShape>((team[2] - '1') % 3);
}

inline void renderTeamIdentity(TeamShape shape, uint32_t color, uint32_t pixels[64]) {
    static const uint8_t silhouettes[3][8] = {
        {0, 60, 126, 126, 126, 126, 60, 0},
        {0, 0, 60, 60, 60, 60, 0, 0},
        {0, 24, 60, 126, 126, 60, 24, 0},
    };
    const unsigned index = static_cast<unsigned>(shape);
    const uint8_t *rows = silhouettes[index < 3 ? index : 0];
    for (unsigned row = 0; row < 8; ++row) {
        for (unsigned column = 0; column < 8; ++column) {
            pixels[row * 8 + column] = rows[row] & (0x80 >> column) ? color : 0;
        }
    }
}

}