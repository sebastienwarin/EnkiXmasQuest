const { raceFixture } = require("./control-center-race.cjs");
const { finalFixture } = require("./control-center-final.cjs");

const raceProgress = [
  [0, 0], [1, 0], [2, 1], [2, 2], [3, 3], [3, 4], [4, 5],
  [5, 5], [6, 6], [7, 6], [8, 7], [8, 8], [9, 8], [9, 9], [10, 9],
];

function createCaptureFixtures() {
  let raceStartedAt;
  let climaxStartedAt;
  return {
    race(phase, step = 0, now = Date.now()) {
      if (!Number.isInteger(step) || step < 0 || step >= raceProgress.length) {
        throw new Error("Unknown capture race step");
      }
      if (phase === "PREPARING") raceStartedAt = null;
      if (phase === "RUNNING" && step === 0) raceStartedAt = now;
      if (["RUNNING", "FINISHED"].includes(phase) && !Number.isFinite(raceStartedAt)) {
        throw new Error("Start the capture duel before advancing it");
      }
      const [progress, otherProgress] = raceProgress[step];
      const revision = phase === "PREPARING" ? 1 : phase === "READY" ? 2 :
        phase === "FINISHED" ? raceProgress.length + 3 : step + 3;
      const value = raceFixture({
        phase, progress, otherProgress, revision,
        duelId: "publication-capture-duel",
        remaining: Number.isFinite(raceStartedAt) ? 90000 - (now - raceStartedAt) : 90000,
      });
      value.race.server_now = new Date(now).toISOString();
      if (["RUNNING", "FINISHED"].includes(phase)) {
        value.race.duel.started_at = new Date(raceStartedAt).toISOString();
        value.race.duel.deadline_at = new Date(raceStartedAt + 90000).toISOString();
      }
      return value;
    },
    final(stage, now = Date.now()) {
      if (stage === "ORIENTATION") climaxStartedAt = null;
      if (stage === "PHOTO") climaxStartedAt = now;
      if (stage === "TREE" && !Number.isFinite(climaxStartedAt)) {
        throw new Error("Capture PHOTO before TREE");
      }
      return finalFixture({
        stage, validated: stage === "ORIENTATION" ? 69 : 70,
        serverNow: now, startedAt: now, climaxStartedAt: climaxStartedAt ?? null,
      });
    },
  };
}

module.exports = { createCaptureFixtures, raceProgress };
