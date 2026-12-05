#include "Console.h"
#include <stdio.h>
#include <string.h>

namespace virtualhub {
namespace {
const char *symbolName(uint8_t symbol) {
    static const char *const names[] = {
        "?", "Rond", "Carr\xC3\xA9", "Triangle", "Croix", "Trait", "C\xC5\x93ur", "\xC3\x89toile"
    };
    return symbol < sizeof(names) / sizeof(names[0]) ? names[symbol] : "?";
}

bool validTeamId(const char *team) {
    if (!team || strlen(team) != 3 || team[0] != 'T' ||
        team[1] < '0' || team[1] > '9' || team[2] < '0' || team[2] > '9') { return false; }
    const unsigned number = unsigned(team[1] - '0') * 10 + unsigned(team[2] - '0');
    return number >= 1 && number <= 10;
}

bool currentAssignment(const Slot &slot) {
    const auto &assignment = slot.core.assignment();
    return slot.assigned && slot.core.registered() && *assignment.team &&
        *assignment.session && strcmp(assignment.session, slot.core.sessionId()) == 0;
}

bool activeInContext(const Slot &slot, const char *team, const char *duelId) {
    return currentAssignment(slot) && slot.core.raceActive() &&
        strcmp(slot.core.assignment().team, team) == 0 &&
        (!*duelId || strcmp(slot.raceDuelId, duelId) == 0);
}

void renderRace(Hub *hub, ConsoleOutput output) {
    bool anyActive = false;
    for (size_t i = 0; i < hub->count(); ++i) {
        if (currentAssignment(*hub->slot(i)) && hub->slot(i)->core.raceActive()) {
            anyActive = true;
            break;
        }
    }
    if (!anyActive) {
        output("NO_ACTIVE_RACE: no virtual Buddy currently activated");
        return;
    }

    char teamA[9], teamB[9], message[256];
    const bool mappingConfigured =
        hub->selectedDuelTeam('a', teamA) == DuelSelectionResult::Selected &&
        hub->selectedDuelTeam('b', teamB) == DuelSelectionResult::Selected;
    output("DUEL ACTIVE");
    if (mappingConfigured) {
        snprintf(message, sizeof(message), "A=%s B=%s (manual selection)", teamA, teamB);
    } else {
        snprintf(message, sizeof(message), "A/B unmapped; select locally: duel <team-A> <team-B>");
    }
    output(message);

    bool rendered[PrototypeLimit] = {};
    bool spectatorRendered[PrototypeLimit] = {};
    for (size_t i = 0; i < hub->count(); ++i) {
        const auto &first = *hub->slot(i);
        if (!currentAssignment(first) || !first.core.raceActive() || rendered[i]) { continue; }
        const auto &assignment = first.core.assignment();
        const char *team = assignment.team;
        const char *duelId = first.raceDuelId;
        size_t activeCount = 0;
        for (size_t j = i; j < hub->count(); ++j) {
            const auto &slot = *hub->slot(j);
            if (activeInContext(slot, team, duelId)) {
                ++activeCount;
                rendered[j] = true;
            }
        }
        if (*duelId) {
            snprintf(message, sizeof(message), "%s (#%06lX) — %u virtual Buddies (duel %.8s)",
                     team, static_cast<unsigned long>(assignment.color), unsigned(activeCount), duelId);
        } else {
            snprintf(message, sizeof(message), "%s (#%06lX) — %u virtual Buddies",
                     team, static_cast<unsigned long>(assignment.color), unsigned(activeCount));
        }
        output(message);
        for (size_t j = i; j < hub->count(); ++j) {
            const auto &slot = *hub->slot(j);
            if (!activeInContext(slot, team, duelId)) { continue; }
            const auto &buddy = slot.core.assignment();
            char shortcut[3] = "-";
            if (mappingConfigured && buddy.symbol >= 1 && buddy.symbol <= 7) {
                if (strcmp(team, teamA) == 0) {
                    snprintf(shortcut, sizeof(shortcut), "a%u", unsigned(buddy.symbol));
                } else if (strcmp(team, teamB) == 0) {
                    snprintf(shortcut, sizeof(shortcut), "b%u", unsigned(buddy.symbol));
                }
            }
            snprintf(message, sizeof(message), "%-2s  %-9s (#%02u) ACTIVE", shortcut,
                     symbolName(buddy.symbol), unsigned(j + 1));
            output(message);
        }
        size_t spectators = 0;
        for (size_t j = 0; j < hub->count(); ++j) {
            const auto &slot = *hub->slot(j);
            if (currentAssignment(slot) && !slot.core.raceActive() &&
                strcmp(slot.core.assignment().team, team) == 0 &&
                *duelId && strcmp(slot.raceDuelId, duelId) == 0) { ++spectators; }
        }
        if (spectators) {
            snprintf(message, sizeof(message), "%s — spectators (%u)", team, unsigned(spectators));
            output(message);
        }
    }

    for (size_t i = 0; i < hub->count(); ++i) {
        const auto &first = *hub->slot(i);
        if (!currentAssignment(first) || first.core.raceActive() ||
            !*first.raceDuelId || spectatorRendered[i]) { continue; }
        bool sameDuelActive = false, sameTeamActive = false;
        size_t spectators = 0;
        for (size_t j = 0; j < hub->count(); ++j) {
            const auto &slot = *hub->slot(j);
            if (!currentAssignment(slot) || strcmp(slot.raceDuelId, first.raceDuelId) != 0) { continue; }
            if (slot.core.raceActive()) {
                sameDuelActive = true;
                if (strcmp(slot.core.assignment().team, first.core.assignment().team) == 0) {
                    sameTeamActive = true;
                }
            } else if (strcmp(slot.core.assignment().team, first.core.assignment().team) == 0) {
                ++spectators;
                spectatorRendered[j] = true;
            }
        }
        if (!sameDuelActive || sameTeamActive || !spectators) { continue; }
        snprintf(message, sizeof(message), "%s (#%06lX) — spectators (%u) (duel %.8s)",
                 first.core.assignment().team,
                 static_cast<unsigned long>(first.core.assignment().color),
                 unsigned(spectators), first.raceDuelId);
        output(message);
    }

    output("Symbols: 1 Rond, 2 Carré, 3 Triangle, 4 Croix, 5 Trait, 6 Cœur, 7 Étoile");
}

void printSymbolShake(Hub *hub, const char *team, uint8_t symbol, uint32_t now,
                      bool radioAvailable, ConsoleOutput output, bool quick = false, char side = 0) {
    size_t index = 0;
    switch (hub->findTeamSymbol(team, symbol, index)) {
    case TeamSymbolResult::UnknownTeam:
        output(quick ? "ERROR NO_MATCH" : "ERROR UNKNOWN_TEAM");
        return;
    case TeamSymbolResult::NoMatch: output("ERROR NO_MATCH"); return;
    case TeamSymbolResult::AmbiguousMatch: output("ERROR AMBIGUOUS_MATCH"); return;
    case TeamSymbolResult::Found: break;
    }
    char message[128];
    switch (hub->requestShake(index, now, radioAvailable)) {
    case ShakeResult::Queued:
        if (quick) {
            snprintf(message, sizeof(message), "OK %c%u — %s %s (#%02u) queued",
                     side, unsigned(symbol), team, symbolName(symbol), unsigned(index + 1));
        } else {
            snprintf(message, sizeof(message), "OK: SHAKE queued for %s / %s / virtual #%u",
                     team, symbolName(symbol), unsigned(index + 1));
        }
        output(message);
        break;
    case ShakeResult::NotActive: output("ERROR NOT_ACTIVE"); break;
    case ShakeResult::Cooldown: output("ERROR COOLDOWN"); break;
    case ShakeResult::TxBusy: output("ERROR QUEUE_FULL"); break;
    case ShakeResult::RadioFailure: output("ERROR RADIO_UNAVAILABLE"); break;
    case ShakeResult::InvalidIndex: output("ERROR NO_MATCH"); break;
    }
}
}

void consoleHelp(ConsoleOutput output) {
    output("Commands: help | status | list [first last] | enable <1|4|10|20|35|50|65> | reboot <index> | shake <index> | final <count>");
    output("Race: race | shake-symbol <team_id> <rond|carre|triangle|croix|trait|coeur|etoile>");
    output("Quick duel: duel <team-A> <team-B> selects A/B locally; then a1..a7 or b1..b7.");
    output("list defaults to the first ten identities; inclusive ranges, maximum ten per page.");
    output("Indices are 1-based. enable count is RAM-only and locked until physical Hub reset.");
    output("Changing count: close test session, physically reset Hub, then enable in a new test session.");
    output("reboot is local only; server resynchronization must still be received. No hardware reboot.");
    output("A/B are not supplied by RACE_SET; use the Control Center to choose both teams. No autoplay.");
}

bool ConsoleLine::feed(char c) {
    if (complete_) { length_ = 0; text_[0] = 0; overflow_ = false; complete_ = false; }
    if (c == '\n' && afterCr_) { afterCr_ = false; return false; }
    afterCr_ = c == '\r';
    if (c == '\r' || c == '\n') { complete_ = true; return true; }
    if (overflow_) { return false; }
    if (c == '\b' || c == 127) {
        if (length_) { text_[--length_] = 0; }
    } else if (length_ + 1 < sizeof(text_)) {
        text_[length_++] = c;
        text_[length_] = 0;
    } else { overflow_ = true; }
    return false;
}

namespace {
void operationFailure(OperationError error, ConsoleOutput output) {
    switch (error) {
    case OperationError::StorageFailure:
        output("ERROR STORAGE_FAILURE: NVS capacity/load/restore/migration failed; operation not applied"); break;
    case OperationError::OutOfMemory:
        output("ERROR OUT_OF_MEMORY: RAM reserve/allocation failed; operation not applied"); break;
    case OperationError::BootExhausted:
        output("ERROR BOOT_EXHAUSTED: no unique boot available; operation not applied"); break;
    default:
        output("ERROR INVALID_ARGUMENT: operation refused; use help"); break;
    }
}
}

Command consoleExecute(const char *line, bool overflow, Hub *hub, bool radioAvailable,
                       ConsoleOutput output, uint32_t now, bool shakeRadioAvailable) {
    if (!line) { output("ERROR INVALID_ARGUMENT: null UART line"); return Command::InvalidArgument; }
    const char *nonblank = line;
    while (*nonblank == ' ' || *nonblank == '\t') { ++nonblank; }
    if (!*nonblank && !overflow) { return Command::Invalid; }
    char message[256];
    snprintf(message, sizeof(message), "> %s%s", line, overflow ? " [truncated]" : "");
    output(message);
    if (overflow) {
        output("ERROR INVALID_ARGUMENT: UART line too long (maximum 63 characters); command discarded");
        return Command::InvalidArgument;
    }
    const auto command = parseCommand(line);
    if (command.type == Command::Help) { consoleHelp(output); return command.type; }
    if (command.type == Command::Invalid || command.type == Command::InvalidArgument) {
        output(command.type == Command::Invalid ? "ERROR UNKNOWN_COMMAND: command not recognized" :
                                                 "ERROR INVALID_ARGUMENT: invalid command syntax");
        consoleHelp(output);
        return command.type;
    }
    if (!hub) {
        output("ERROR HUB_UNAVAILABLE: inspect startup diagnostics");
        return command.type;
    }
    switch (command.type) {
    case Command::Status:
        output("OK: local status (transport acceptance is not a server confirmation)");
        snprintf(message, sizeof(message), "FINAL EVENT_ACK confirmations observed: %u",
                 unsigned(hub->finalConfirmedCount()));
        output(message);
        break;
    case Command::List:
        if (command.argument && (command.last > hub->count() || command.last - command.argument >= 10)) {
            output("ERROR INVALID_ARGUMENT: list range exceeds active count or ten-entry page");
            break;
        }
        snprintf(message, sizeof(message), "OK: %u active virtual Buddies", unsigned(hub->count()));
        output(message);
        break;
    case Command::Enable:
        if (!supportedCount(command.argument)) {
            output("ERROR INVALID_ARGUMENT: enable accepts only 1, 4, 10, 20, 35, 50 or 65");
        } else if (hub->count() && hub->count() != command.argument) {
            snprintf(message, sizeof(message),
                     "ERROR INVALID_ARGUMENT: count locked at %u; physical Hub reset required to change count",
                     unsigned(hub->count()));
            output(message);
        } else if (!radioAvailable) {
            output("ERROR RADIO_FAILURE: radio unavailable or fault latched; enable refused; inspect status");
        } else if (!hub->enable(command.argument)) {
            operationFailure(hub->lastError(), output);
        } else {
            snprintf(message, sizeof(message), "OK: %u virtual Buddies enabled", unsigned(hub->count()));
            output(message);
            output("Registration and server synchronization pending; no server confirmation.");
        }
        break;
    case Command::Reboot:
        if (!command.argument || command.argument > hub->count()) {
            if (!hub->count()) { output("ERROR INVALID_ARGUMENT: no active Buddy; use enable first"); }
            else {
                snprintf(message, sizeof(message), "ERROR INVALID_ARGUMENT: valid reboot indices are 1..%u",
                         unsigned(hub->count()));
                output(message);
            }
        } else {
            char oldBoot[17];
            strcpy(oldBoot, hub->slot(command.argument - 1)->boot);
            if (!hub->reboot(command.argument - 1)) { operationFailure(hub->lastError(), output); break; }
            const auto &slot = *hub->slot(command.argument - 1);
            snprintf(message, sizeof(message), "OK: rebooting virtual Buddy #%u", unsigned(command.argument));
            output(message);
            snprintf(message, sizeof(message), "Local reboot complete: #%u h=%s old_boot=%s new_boot=%s",
                     unsigned(command.argument), slot.hardware, oldBoot, slot.boot);
            output(message);
            output(radioAvailable ?
                "Resync: DISCOVERING; waiting for BEACON, HELLO_ACK and server sync; no server confirmation." :
                "ERROR RADIO_FAILURE: local reboot complete but resync blocked by radio fault; no server confirmation.");
        }
        break;
    case Command::Shake:
        if (!command.argument || command.argument > hub->count()) {
            if (!hub->count()) { output("ERROR INVALID_INDEX: no virtual Buddies enabled"); }
            else {
                snprintf(message, sizeof(message), "ERROR INVALID_INDEX: valid range is 1..%u",
                         unsigned(hub->count()));
                output(message);
            }
        } else {
            const auto result = hub->requestShake(command.argument - 1, now,
                                                   radioAvailable && shakeRadioAvailable);
            switch (result) {
            case ShakeResult::Queued:
                snprintf(message, sizeof(message), "OK: SHAKE queued for virtual Buddy #%02u",
                         unsigned(command.argument));
                output(message);
                break;
            case ShakeResult::NotActive:
                snprintf(message, sizeof(message), "ERROR NOT_ACTIVE: virtual Buddy #%u has no valid active race",
                         unsigned(command.argument));
                output(message);
                break;
            case ShakeResult::Cooldown:
                snprintf(message, sizeof(message), "ERROR COOLDOWN: virtual Buddy #%u gesture not yet rearmed",
                         unsigned(command.argument));
                output(message);
                break;
            case ShakeResult::TxBusy:
                snprintf(message, sizeof(message), "ERROR TX_BUSY: radio scheduler cannot accept gesture");
                output(message);
                break;
            case ShakeResult::RadioFailure:
                output("ERROR RADIO_FAILURE: radio unavailable; SHAKE not queued");
                break;
            case ShakeResult::InvalidIndex:
                output("ERROR INVALID_INDEX: index is outside the enabled virtual Buddies");
                break;
            }
        }
        break;
    case Command::Race:
        renderRace(hub, output);
        break;
    case Command::Final: {
        if (!radioAvailable) {
            output("ERROR RADIO_UNAVAILABLE: final validation not queued");
            break;
        }
        size_t selected[PrototypeLimit], selectedCount = 0, available = 0;
        const auto result = hub->simulateFinal(command.argument, now, selected, selectedCount, available);
        if (result == FinalQueueResult::InvalidCount) {
            output("ERROR INVALID_ARGUMENT: final count must be 1..65");
        } else if (result == FinalQueueResult::Insufficient) {
            snprintf(message, sizeof(message), "ERROR FINAL_INSUFFICIENT: requested %u, eligible %u; no events queued",
                     unsigned(command.argument), unsigned(available));
            output(message);
        } else if (result != FinalQueueResult::Queued) {
            output("ERROR FINAL_NOT_READY: no events queued");
        } else {
            snprintf(message, sizeof(message), "OK: FINAL selected %u, queued %u; EVENT_ACK pending",
                     unsigned(selectedCount), unsigned(selectedCount));
            output(message);
            for (size_t first = 0; first < selectedCount; first += 8) {
                size_t used = size_t(snprintf(message, sizeof(message), "FINAL IDs:"));
                const size_t last = first + 8 < selectedCount ? first + 8 : selectedCount;
                for (size_t index = first; index < last && used < sizeof(message); ++index) {
                    used += size_t(snprintf(message + used, sizeof(message) - used, " %s",
                                            hub->slot(selected[index])->hardware));
                }
                output(message);
            }
        }
        break;
    }
    case Command::ShakeSymbol:
        if (!command.symbol) {
            output("ERROR UNKNOWN_SYMBOL");
        } else {
            printSymbolShake(hub, command.team, command.symbol, now,
                             radioAvailable && shakeRadioAvailable, output);
        }
        break;
    case Command::SelectDuel: {
        if (!validTeamId(command.team) || !validTeamId(command.secondTeam) ||
            strcmp(command.team, command.secondTeam) == 0) {
            output("ERROR INVALID_ARGUMENT: duel requires two distinct team IDs T01..T10");
            break;
        }
        char duelId[17];
        const auto result = hub->selectDuelTeams(command.team, command.secondTeam, duelId);
        if (result == DuelSelectionResult::NotActive) {
            output("ERROR NOT_ACTIVE");
        } else if (result == DuelSelectionResult::Ambiguous) {
            output("ERROR AMBIGUOUS_DUEL");
        } else if (result == DuelSelectionResult::Invalid) {
            output("ERROR INVALID_ARGUMENT: duel requires two distinct team IDs T01..T10");
        } else {
            snprintf(message, sizeof(message), "OK: manual duel mapping A=%s B=%s (duel %.8s)",
                     command.team, command.secondTeam, duelId);
            output(message);
        }
        break;
    }
    case Command::QuickShake: {
        char team[9];
        const auto selection = hub->selectedDuelTeam(command.side, team);
        if (selection == DuelSelectionResult::NotActive) {
            output("ERROR NOT_ACTIVE");
        } else if (selection == DuelSelectionResult::Ambiguous) {
            output("ERROR AMBIGUOUS_DUEL");
        } else if (selection == DuelSelectionResult::MappingRequired) {
            output("ERROR DUEL_MAPPING_REQUIRED: use duel <team-A> <team-B>");
        } else {
            printSymbolShake(hub, team, command.symbol, now,
                             radioAvailable && shakeRadioAvailable, output, true, command.side);
        }
        break;
    }
    default: break;
    }
    return command.type;
}
}
