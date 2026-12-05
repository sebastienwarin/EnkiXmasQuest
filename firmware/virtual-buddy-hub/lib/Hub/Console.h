#pragma once

#include "Hub.h"

namespace virtualhub {
using ConsoleOutput = void (*)(const char *);
void consoleHelp(ConsoleOutput output);

// Returns Status/List to let the platform adapter print its own statistics.
Command consoleExecute(const char *line, bool overflow, Hub *hub, bool radioAvailable,
                       ConsoleOutput output, uint32_t now = 0, bool shakeRadioAvailable = true);

class ConsoleLine {
public:
    bool feed(char c);
    const char *text() const { return text_; }
    bool overflow() const { return overflow_; }
private:
    char text_[64] = {};
    size_t length_ = 0;
    bool overflow_ = false, complete_ = false, afterCr_ = false;
};
}
