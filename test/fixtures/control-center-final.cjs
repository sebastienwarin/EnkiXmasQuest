const quest = require("../../backend/pocketbase/pb_hooks/quest_domain.js");
const { raceSceneFixture } = require("./control-center-race.cjs");

const stages = ["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"];
const modes = { PODIUM: null, REVEAL: null, ORIENTATION: "ORIENT", COUNTDOWN: "ORIENT", PHOTO: "WHITE", TREE: "TREE" };

function finalFixture({ stage = "ORIENTATION", expected = 70, validated,
  resolved = 0, replay = 0, serverNow = Date.now(), startedAt = serverNow,
  duration = 10000, finalRev, phaseRev, sessionId = "00000000-0000-4000-8000-00000000c0de",
  climaxStartedAt = stage === "PHOTO" ? startedAt : null } = {}) {
  const index = stages.indexOf(stage);
  if (index < 0) throw new Error(`Unknown final stage: ${stage}`);
  const count = validated === undefined ? (index >= 3 ? expected - resolved : 0) : validated;
  const value = raceSceneFixture("final");
  value.session = { ...value.session, session_id: sessionId, phase: "FINAL",
    phase_rev: phaseRev === undefined ? 30 + index : phaseRev, assignment_rev: 1 };
  value.final = {
    stage, final_rev: finalRev === undefined ? index + 1 : finalRev,
    stage_started_at: new Date(startedAt).toISOString(),
    deadline_at: ["PODIUM", "REVEAL", "COUNTDOWN"].includes(stage)
      ? new Date(startedAt + duration).toISOString() : null,
    climax_started_at: climaxStartedAt === null ? null : new Date(climaxStartedAt).toISOString(),
    server_now: new Date(serverNow).toISOString(),
    validated: count, expected, bulbs: quest.finalBulbs(count, expected),
    resolved_count: resolved, buddy_mode: modes[stage], cc_replay_rev: replay,
  };
  return value;
}

module.exports = { finalFixture };
