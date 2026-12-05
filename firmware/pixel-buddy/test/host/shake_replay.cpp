// Replays physical IMU captures through the production ShakeDetector (no second algorithm).
// Usage: shake-replay [--check] trace.csv...
// Accepted lines: "SC,t_ms,ax,ay,az,flags" (raw serial log) or "t_ms,ax,ay,az[,flags]".
// Expected SHAKE count comes from "# expect=N" or the file name prefix:
// tap/handling -> 0, shake/prolonged -> 1, double -> 2.
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>
#include "ShakeDetector.h"

namespace {
struct Sample {
    uint32_t ms;
    quest::Acceleration value;
    unsigned flags;
};

struct Event {
    uint32_t ms;
    quest::ShakeDetector::Diagnostic diagnostic;
};

struct Result {
    std::vector<Event> events;
    std::vector<uint32_t> recognizedMs;
    std::vector<size_t> recognizedIndex;
    std::vector<uint32_t> candidateLatencyMs;
    quest::ShakeDetector::StateSnapshot finalState;
};

// Gesture onset reference, computed from raw samples only (independent of the detector):
// the gesture is preceded by >= kOnsetQuietMs where ||a| - 1g| <= kOnsetQuietG, and starts at
// the first later sample where ||a| - 1g| > kOnsetMotionG.
constexpr float kOnsetQuietG = 0.10f;
constexpr float kOnsetMotionG = 0.15f;
constexpr uint32_t kOnsetQuietMs = 100;

float normDeviation(const quest::Acceleration &a) {
    return std::fabs(std::sqrt(a.x * a.x + a.y * a.y + a.z * a.z) - 1.0f);
}

// Returns true and sets onsetIndex when a quiet segment precedes the motion leading to
// recognition at index `end`; otherwise onset is unknown (motion already in progress).
bool findGestureOnset(const std::vector<Sample> &samples, size_t end, size_t floor,
                      size_t &onsetIndex) {
    bool haveMotion = false;
    size_t motion = end;
    size_t quietEnd = 0;
    bool inQuiet = false;
    for (size_t i = end + 1; i-- > floor;) {
        const float dev = normDeviation(samples[i].value);
        if (dev > kOnsetMotionG) {
            motion = i;
            haveMotion = true;
            inQuiet = false;
            continue;
        }
        if (!haveMotion || dev > kOnsetQuietG) { inQuiet = false; continue; }
        if (!inQuiet) { quietEnd = i; inQuiet = true; }
        if (samples[quietEnd].ms - samples[i].ms >= kOnsetQuietMs) {
            onsetIndex = motion;
            return true;
        }
    }
    return false;
}

const char *kindName(quest::ShakeDetector::DiagnosticKind kind) {
    using Kind = quest::ShakeDetector::DiagnosticKind;
    switch (kind) {
    case Kind::Variation: return "variation";
    case Kind::RejectedCalm: return "reject-calm";
    case Kind::RejectedWindow: return "reject-window";
    case Kind::RejectedGap: return "reject-gap";
    case Kind::RearmedCalm: return "rearmed-calm";
    case Kind::Gesture: return "recognized";
    default: return "none";
    }
}

int expectedFromName(const std::string &path) {
    const size_t slash = path.find_last_of("/\\");
    const std::string name = slash == std::string::npos ? path : path.substr(slash + 1);
    const struct { const char *prefix; int count; } labels[] = {
        {"tap", 0}, {"handling", 0}, {"shake", 1}, {"prolonged", 1}, {"double", 2}};
    for (const auto &label : labels) {
        if (name.compare(0, strlen(label.prefix), label.prefix) == 0) { return label.count; }
    }
    return -1;
}

bool load(const std::string &path, std::vector<Sample> &samples, int &expected) {
    std::ifstream input(path);
    if (!input) { return false; }
    expected = expectedFromName(path);
    std::string line;
    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') { line.pop_back(); }
        const size_t expect = line.find("# expect=");
        if (expect != std::string::npos) { expected = atoi(line.c_str() + expect + 9); continue; }
        const char *text = line.c_str();
        if (line.compare(0, 3, "SC,") == 0) { text += 3; }
        Sample sample = {};
        unsigned long ms = 0;
        const int fields = sscanf(text, "%lu,%f,%f,%f,%u", &ms, &sample.value.x, &sample.value.y,
                                  &sample.value.z, &sample.flags);
        if (fields < 4) { continue; }
        sample.ms = static_cast<uint32_t>(ms);
        samples.push_back(sample);
    }
    return !samples.empty();
}

Result replay(const std::vector<Sample> &samples) {
    Result result;
    quest::ShakeDetector detector;
    uint32_t candidateStartMs = 0;
    for (size_t index = 0; index < samples.size(); ++index) {
        const Sample &sample = samples[index];
        const bool recognized = detector.update(sample.ms, sample.value);
        quest::ShakeDetector::Diagnostic diagnostic;
        if (detector.takeDiagnostic(diagnostic)) {
            result.events.push_back({sample.ms, diagnostic});
            if (diagnostic.kind == quest::ShakeDetector::DiagnosticKind::Variation &&
                diagnostic.variations == 1) {
                candidateStartMs = sample.ms - diagnostic.spanMs;
            }
        }
        if (recognized) {
            result.recognizedMs.push_back(sample.ms);
            result.recognizedIndex.push_back(index);
            result.candidateLatencyMs.push_back(sample.ms - candidateStartMs);
        }
    }
    result.finalState = detector.snapshot();
    return result;
}

bool sameEvents(const Result &a, const Result &b) {
    if (a.events.size() != b.events.size() || a.recognizedMs != b.recognizedMs) { return false; }
    for (size_t i = 0; i < a.events.size(); ++i) {
        const auto &x = a.events[i];
        const auto &y = b.events[i];
        if (x.ms != y.ms || x.diagnostic.kind != y.diagnostic.kind ||
            x.diagnostic.variations != y.diagnostic.variations ||
            x.diagnostic.spanMs != y.diagnostic.spanMs ||
            memcmp(&x.diagnostic.peakG, &y.diagnostic.peakG, sizeof(float)) != 0) {
            return false;
        }
    }
    return true;
}
}

int main(int argc, char **argv) {
    bool check = false;
    int failures = 0;
    int traces = 0;
    for (int i = 1; i < argc; ++i) {
        if (!strcmp(argv[i], "--check")) { check = true; continue; }
        std::vector<Sample> samples;
        int expected = -1;
        if (!load(argv[i], samples, expected)) {
            printf("%s: unreadable or empty trace\n", argv[i]);
            ++failures;
            continue;
        }
        ++traces;
        uint32_t maxGap = 0;
        unsigned late = 0, resetGaps = 0, onboardRecognized = 0, raceSamples = 0;
        for (size_t s = 0; s < samples.size(); ++s) {
            if (samples[s].flags & 1u) { ++raceSamples; }
            if (samples[s].flags & 2u) { ++onboardRecognized; }
            if (!s) { continue; }
            const uint32_t gap = samples[s].ms - samples[s - 1].ms;
            if (gap > maxGap) { maxGap = gap; }
            if (gap > 12) { ++late; }
            if (gap > 100) { ++resetGaps; }
        }
        const uint32_t spanMs = samples.back().ms - samples.front().ms;
        printf("== %s\n", argv[i]);
        printf("samples=%u duration=%lums meanPeriod=%.2fms maxGap=%lums gaps>12ms=%u gaps>100ms=%u "
               "raceSamples=%u onboardShake=%u\n",
               unsigned(samples.size()), static_cast<unsigned long>(spanMs),
               samples.size() > 1 ? double(spanMs) / double(samples.size() - 1) : 0.0,
               static_cast<unsigned long>(maxGap), late, resetGaps, raceSamples, onboardRecognized);
        const Result result = replay(samples);
        unsigned rejects = 0;
        for (const Event &event : result.events) {
            const auto &d = event.diagnostic;
            if (d.kind == quest::ShakeDetector::DiagnosticKind::RejectedCalm ||
                d.kind == quest::ShakeDetector::DiagnosticKind::RejectedWindow ||
                d.kind == quest::ShakeDetector::DiagnosticKind::RejectedGap) { ++rejects; }
            printf("  t=%5lums %-13s variations=%u activity=%.2fg peak=%.2fg prominence=%.2fg strong=%.0fms span=%lums\n",
                   static_cast<unsigned long>(event.ms - samples.front().ms), kindName(d.kind),
                   unsigned(d.variations), d.activityG, d.peakG, d.variationG, d.strongMs,
                   static_cast<unsigned long>(d.spanMs));
        }
        printf("result: shakes=%u", unsigned(result.recognizedMs.size()));
        for (size_t r = 0; r < result.recognizedMs.size(); ++r) {
            printf(" [t=%lums", static_cast<unsigned long>(result.recognizedMs[r] - samples.front().ms));
            const size_t floor = r ? result.recognizedIndex[r - 1] + 1 : 0;
            size_t onset = 0;
            if (findGestureOnset(samples, result.recognizedIndex[r], floor, onset)) {
                printf(" gestureOnset=%lums gestureLatency=%lums",
                       static_cast<unsigned long>(samples[onset].ms - samples.front().ms),
                       static_cast<unsigned long>(result.recognizedMs[r] - samples[onset].ms));
            } else {
                printf(" gestureOnset=unknown(no-quiet-before)");
            }
            printf(" sinceFirstVariation=%lums]", static_cast<unsigned long>(result.candidateLatencyMs[r]));
        }
        printf(" rejects=%u final(armed=%u candidate=%u variations=%u)",
               rejects, unsigned(result.finalState.armed),
               unsigned(result.finalState.candidateActive), unsigned(result.finalState.variations));
        const bool deterministic = sameEvents(result, replay(samples));
        printf(" deterministic=%s", deterministic ? "yes" : "NO");
        if (!deterministic) { ++failures; }
        if (expected >= 0) {
            const bool match = int(result.recognizedMs.size()) == expected;
            printf(" expected=%d %s", expected, match ? "OK" : "MISMATCH");
            if (check && !match) { ++failures; }
        }
        printf("\n");
    }
    if (!traces) { printf("no trace replayed\n"); }
    return failures ? 1 : 0;
}
