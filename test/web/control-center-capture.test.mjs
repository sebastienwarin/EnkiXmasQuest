import test from "node:test";
import assert from "node:assert/strict";
import fixtures from "../fixtures/control-center-capture.cjs";
import { createRacePresentation } from "../../web/control-center/race-view.mjs";
import { createFinalPresentation, finalMoment } from "../../web/control-center/final-state.mjs";

test("capture duel preserves official continuity, one-step movements, overtakes and result", () => {
  const capture = fixtures.createCaptureFixtures();
  const presentation = createRacePresentation();
  const base = 1800000000000;
  presentation.accept(capture.race("PREPARING", 0, base), base);
  presentation.accept(capture.race("READY", 0, base + 500), base + 500);
  let previous = [0, 0];
  let deadline;
  let startedAt;
  let revision = 2;
  const leads = new Set();
  fixtures.raceProgress.forEach((pair, step) => {
    const now = base + 1000 + step * 500;
    const value = capture.race("RUNNING", step, now);
    const update = presentation.accept(value, now);
    assert.equal(update.scene, "B");
    if (step === 0) {
      assert.equal(update.start, true);
      deadline = value.race.duel.deadline_at;
      startedAt = value.race.duel.started_at;
    } else {
      assert.ok(update.previousDuel, "Progress must use the existing interpolation path");
    }
    assert.equal(value.race.duel.deadline_at, deadline);
    assert.equal(value.race.duel.started_at, startedAt);
    assert.ok(value.race.snapshot_revision > revision);
    revision = value.race.snapshot_revision;
    pair.forEach((progress, lane) => assert.ok(progress >= previous[lane] && progress - previous[lane] <= 1));
    leads.add(Math.sign(pair[0] - pair[1]));
    previous = pair;
  });

  test("capture fixtures reject playback without its prerequisite stages", () => {
    const capture = fixtures.createCaptureFixtures();
    assert.throws(() => capture.race("RUNNING", 1), /Start the capture duel/);
    assert.throws(() => capture.race("RUNNING", 0.5), /Unknown capture race step/);
    assert.throws(() => capture.final("TREE"), /Capture PHOTO before TREE/);
  });
  assert.ok(leads.has(1) && leads.has(-1), "Both teams must lead at different times");
  const now = base + 9000;
  const value = capture.race("FINISHED", fixtures.raceProgress.length - 1, now);
  const update = presentation.accept(value, now);
  assert.equal(update.scene, "C");
  assert.ok(update.transition);
  assert.equal(value.race.duel.valid, true);
  assert.equal(value.race.duel.winner, "T01");
  assert.deepEqual(value.race.duel.lanes.map((lane) => lane.progress), [10, 9]);
  assert.equal(value.race.calendar[0].result_duel_id, value.race.duel.id);
});

test("capture finale uses the official ten-second countdown and live PHOTO climax", () => {
  const capture = fixtures.createCaptureFixtures();
  const presentation = createFinalPresentation();
  const now = 1800000000000;
  presentation.accept(capture.final("ORIENTATION", now), now);
  const countdown = capture.final("COUNTDOWN", now + 500);
  presentation.accept(countdown, now + 500);
  for (const [elapsed, expected] of [[7500, 3], [8500, 2], [9500, 1]]) {
    assert.equal(finalMoment(countdown.final, now + 500, now + 500 + elapsed).countdown, expected);
  }
  const photo = capture.final("PHOTO", now + 10500);
  assert.equal(presentation.accept(photo, now + 10500).climax, true);
  const tree = capture.final("TREE", now + 12500);
  assert.equal(tree.final.climax_started_at, photo.final.climax_started_at);
  assert.equal(presentation.accept(tree, now + 12500).healthy, true);
  assert.equal(tree.final.validated, 70);
});
