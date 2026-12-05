import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fixtures from "../fixtures/control-center-final.cjs";
import quest from "../../backend/pocketbase/pb_hooks/quest_domain.js";
import {
  createFinalPresentation, finalGarlandLevel, finalMoment, finalProjection, finalVisualTarget,
} from "../../web/control-center/final-state.mjs";
import {
  createVisualProgress, finalBulbPositions, updateFinalProgress,
} from "../../web/control-center/final-scene.mjs";

const start = Date.UTC(2026, 10, 5, 12);
const scene = (options = {}) => fixtures.finalFixture({ serverNow: start, startedAt: start, ...options });

function fakeClock() {
  let time = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => time,
    schedule(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, due: time + delay });
      return id;
    },
    cancel: (id) => timers.delete(id),
    get size() { return timers.size; },
    advance(ms) {
      const target = time + ms;
      while (true) {
        const due = [...timers.entries()].filter(([, timer]) => timer.due <= target)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!due) break;
        time = due[1].due;
        timers.delete(due[0]);
        due[1].callback();
      }
      time = target;
    },
  };
}

test("70 fixed, distinct positions ascend by row without Buddy or team identities", () => {
  assert.equal(finalBulbPositions.length, 70);
  assert.equal(new Set(finalBulbPositions.map(({ x, y }) => `${x},${y}`)).size, 70);
  assert.deepEqual(new Set(finalBulbPositions.map(({ tone }) => tone)), new Set([0, 1, 2, 3, 4, 5]));
  for (let i = 0; i < finalBulbPositions.length; i += 1) {
    const point = finalBulbPositions[i];
    assert.deepEqual(Object.keys(point).sort(), ["tone", "x", "y"]);
    for (let j = 0; j < i; j += 1) {
      const other = finalBulbPositions[j];
      assert.ok(Math.hypot(point.x - other.x, point.y - other.y) > 13);
      assert.ok(point.y <= other.y + 13, "positions progress from the bottom toward the top");
    }
  }
});

test("official B alone drives every position for N=4, 5, 35, 50 and 70", () => {
  for (const expected of [4, 5, 35, 50, 70]) {
    let previous = -1;
    for (let validated = 0; validated <= expected; validated += 1) {
      const final = finalProjection(scene({ expected, validated }));
      assert.equal(final.bulbs, quest.finalBulbs(validated, expected));
      if (expected === 35) assert.equal(final.bulbs, validated * 2);
      assert.equal(finalVisualTarget(final), final.bulbs);
      assert.ok(final.bulbs >= previous && final.bulbs <= 70);
      previous = final.bulbs;
    }
    assert.equal(previous, 70);
  }
});

test("25/50/75 percent garlands use the official ratio and never lead the visual cascade", () => {
  for (const [validated, bulbs, level] of [[0, 0, 0], [1, 17, 1], [2, 35, 2], [3, 52, 3], [4, 70, 3]]) {
    const final = scene({ expected: 4, validated }).final;
    assert.equal(final.bulbs, bulbs);
    assert.equal(finalGarlandLevel(final, bulbs), level);
    if (level && validated < 4) assert.equal(finalGarlandLevel(final, bulbs - 1), level - 1);
  }
  assert.equal(finalGarlandLevel(scene({ expected: 70, validated: 17 }).final, 17), 0);
  assert.equal(finalGarlandLevel(scene({ expected: 70, validated: 18 }).final, 18), 1);
  const css = readFileSync(new URL("../../web/control-center/final.css", import.meta.url), "utf8");
  assert.match(css, /\[data-level="2"\].*final-bulb\.on:nth-child\(5n\).*final-bulb-halo/);
  assert.match(css, /animation: final-halo-twinkle 5\.8s/);
});

test("ambient fireworks reuse all 36 particles with a three-second cadence and respect reduced motion", () => {
  const html = readFileSync(new URL("../../web/control-center/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../../web/control-center/final.css", import.meta.url), "utf8");
  assert.equal((html.match(/class="final-firework /g) || []).length, 3);
  assert.doesNotMatch(css, /final-firework i:nth-child\(even\).*display: none/);
  assert.match(css, /final-firework-ambient 9s linear infinite/);
  assert.match(css, /animation-delay: 3s/);
  assert.match(css, /animation-delay: 6s/);
  assert.match(css, /animation-name: final-firework-double/);
  assert.match(css, /final-firework-position 27s steps\(1, end\) infinite/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.final-effects, \.final-atmosphere, \.final-section\[data-ambient="true"\] \.final-glitter \{ display: none; \}/);
});

test("the final title has a replay-only entrance, a delayed subtitle and gentle ongoing light", () => {
  const css = readFileSync(new URL("../../web/control-center/final.css", import.meta.url), "utf8");
  assert.match(css, /\[data-climax="true"\]\[data-effect="climax"\] #final-heading-one/);
  assert.match(css, /final-title-entrance 1\.2s ease-out var\(--final-effect-offset, 0ms\) both/);
  assert.match(css, /final-subtitle-in \.8s ease-out calc\(var\(--final-effect-offset, 0ms\) \+ \.65s\) both/);
  assert.match(css, /final-title-glow 7s ease-in-out infinite alternate/);
  assert.match(css, /final-title-sheen 6\.5s ease-in-out infinite/);
  assert.match(css, /final-title-spark 5\.5s ease-in-out infinite/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important/);
});

test("resolved participants allow a separate 70-light composition without changing V or B", () => {
  const value = scene({ stage: "COUNTDOWN", expected: 70, validated: 60, resolved: 10 });
  const final = finalProjection(value);
  assert.equal(final.validated, 60);
  assert.equal(final.bulbs, 60);
  assert.equal(final.resolved_count, 10);
  assert.equal(finalVisualTarget(final), 70);
  assert.equal(finalGarlandLevel(final, 70), 3);
  const interrupted = scene({ stage: "TREE", expected: 70, validated: 12, resolved: 2 }).final;
  assert.equal(finalVisualTarget(interrupted), 12);
});

test("the Buddy counter renders official V/N while the collective bar still includes resolutions", () => {
  const elements = new Map(["final-progress-fill", "final-progress-bar", "final-progress-message",
    "final-buddy-count", "final-buddy-total", "final-progress"].map((id) => [id, {
    textContent: "",
    hidden: true,
    style: { width: "" },
    attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
  }]));
  const $ = (id) => elements.get(id);
  const render = (options) => updateFinalProgress(finalProjection(scene(options)), $);
  const cases = [
    { expected: 65, validated: 0, resolved: 0, count: "0", total: "65", completion: 0 },
    { expected: 65, validated: 34, resolved: 0, count: "34", total: "65", completion: 34 / 65 * 100 },
    { expected: 65, validated: 34, resolved: 31, count: "34", total: "65", completion: 100 },
    { expected: 65, validated: 65, resolved: 0, count: "65", total: "65", completion: 100 },
    { expected: 0, validated: 0, resolved: 0, count: "0", total: "0", completion: 0 },
  ];

  for (const { count, total, completion, ...options } of cases) {
    render(options);
    assert.equal($("final-buddy-count").textContent, count);
    assert.equal($("final-buddy-total").textContent, total);
    const displayedCompletion = Number($("final-progress-bar").attributes.get("aria-valuenow"));
    assert.ok(Math.abs(displayedCompletion - completion) < 1e-10);
    assert.ok(Math.abs(parseFloat($("final-progress-fill").style.width) - completion) < 1e-10);
    assert.equal($("final-progress").hidden, false);
  }
});

test("reload and reconnect render the latest authoritative Buddy count immediately", () => {
  const elements = new Map(["final-progress-fill", "final-progress-bar", "final-progress-message",
    "final-buddy-count", "final-buddy-total", "final-progress"].map((id) => [id, {
    textContent: "",
    hidden: true,
    style: { width: "" },
    attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
  }]));
  const $ = (id) => elements.get(id);
  const snapshot = scene({ expected: 65, validated: 34, resolved: 0, serverNow: start + 100 });
  const freshLoad = createFinalPresentation().accept(snapshot, 200);
  updateFinalProgress(freshLoad.final, $);
  assert.equal($("final-buddy-count").textContent, "34");
  assert.equal($("final-buddy-total").textContent, "65");

  const reconnect = createFinalPresentation();
  reconnect.accept(scene({ expected: 65, validated: 33, serverNow: start }), 100);
  reconnect.breakContinuity();
  const restored = reconnect.accept(snapshot, 200);
  updateFinalProgress(restored.final, $);
  assert.equal($("final-buddy-count").textContent, "34");
  assert.equal($("final-buddy-total").textContent, "65");
});

test("a burst replaces its target, keeps one timer and converges within the original 1.6 s window", () => {
  const clock = fakeClock();
  const frames = [];
  const progress = createVisualProgress({ ...clock, onFrame: (value, animate) => frames.push({ value, animate }) });
  progress.setTarget(0, false);
  assert.equal(clock.size, 0);
  progress.setTarget(35, true);
  clock.advance(400);
  assert.ok(progress.value > 0 && progress.value < 35);
  progress.setTarget(60, true);
  clock.advance(500);
  progress.setTarget(70, true);
  assert.equal(clock.size, 1);
  clock.advance(700);
  assert.equal(progress.value, 70);
  assert.equal(clock.size, 0);
  assert.ok(frames.every(({ value }, index) => !index || value >= frames[index - 1].value));
  assert.ok(frames.every(({ value }) => value <= 70));
});

test("reload and interruption snap to the authoritative target with no historical queue", () => {
  const clock = fakeClock();
  const frames = [];
  const progress = createVisualProgress({ ...clock, onFrame: (value, animate) => frames.push([value, animate]) });
  progress.setTarget(52, false);
  assert.deepEqual(frames, [[52, false]]);
  assert.equal(clock.size, 0);
  progress.setTarget(70, true);
  clock.advance(200);
  progress.stop();
  assert.equal(progress.value, 70);
  assert.equal(clock.size, 0);
  assert.deepEqual(frames.at(-1), [70, false]);
});

test("stage messages and 3-2-1 use actual deadlines, not a hard-coded ten seconds", () => {
  const countdown = scene({ stage: "COUNTDOWN" }).final;
  const moment = (ms, final = countdown) => finalMoment(final, 100, 100 + ms);
  assert.equal(moment(0).message, 0);
  assert.equal(moment(3500).message, 1);
  assert.equal(moment(7000).countdown, 3);
  assert.equal(moment(8000).countdown, 2);
  assert.equal(moment(9000).countdown, 1);
  assert.equal(moment(10000).countdown, 0);
  const long = scene({ stage: "COUNTDOWN", duration: 20000 }).final;
  assert.equal(moment(10000, long).message, 1);
  assert.equal(moment(16999, long).countdown, null);
  assert.equal(moment(17000, long).countdown, 3);
  const short = scene({ stage: "COUNTDOWN", duration: 2000 }).final;
  assert.equal(moment(800, short).countdown, 3);
  assert.equal(moment(1200, short).countdown, 2);
  assert.equal(moment(1600, short).countdown, 1);
  assert.equal(moment(2000, short).countdown, 0);
});

test("REVEAL is positioned by the official elapsed time and identical clocks never restart", () => {
  const value = scene({ stage: "REVEAL", duration: 12000 });
  const presentation = createFinalPresentation();
  const first = presentation.accept(value, 100);
  assert.equal(first.clockAt, 100);
  const again = presentation.accept(value, 3000);
  assert.equal(again.clockAt, 100);
  assert.equal(finalMoment(again.final, again.clockAt, 6099).message, 0);
  assert.equal(finalMoment(again.final, again.clockAt, 6100).message, 1);
});

test("old final revisions, phase revisions, counts and replay revisions are rejected", () => {
  const baseline = scene({ expected: 70, validated: 20, replay: 2, serverNow: start + 100 });
  const presentation = createFinalPresentation();
  presentation.accept(baseline, 100);
  const cases = [
    (value) => { value.final.final_rev -= 1; },
    (value) => { value.session.phase_rev -= 1; },
    (value) => { value.final.stage = "REVEAL"; value.final.deadline_at = new Date(start + 10000).toISOString(); },
    (value) => { value.final.validated -= 1; value.final.bulbs -= 1; },
    (value) => { value.final.cc_replay_rev -= 1; },
    (value) => { value.final.server_now = new Date(start).toISOString(); },
    (value) => { value.final.expected = 69; },
    (value) => { value.final.stage_started_at = new Date(start + 1).toISOString(); },
  ];
  for (const mutate of cases) {
    const old = structuredClone(baseline);
    mutate(old);
    assert.throws(() => presentation.accept(old, 200), { name: "FinalSnapshotStale" });
  }
  const priorPhase = { ...baseline, session: { ...baseline.session, phase: "SEQUENCE" }, final: null };
  assert.throws(() => presentation.accept(priorPhase, 200), { name: "FinalSnapshotStale" });
});

test("invalid final projection fails explicitly rather than inventing a scene", () => {
  for (const mutate of [
    (value) => { value.final = null; },
    (value) => { value.final.expected = 71; },
    (value) => { value.final.bulbs = 71; },
    (value) => { value.final.stage = "UNKNOWN"; },
    (value) => { value.final.server_now = "invalid"; },
    (value) => { value.final.deadline_at = "invalid"; },
    (value) => { value.final.climax_started_at = "invalid"; },
    (value) => { value.final.climax_started_at = new Date(start).toISOString(); },
  ]) {
    const value = scene({ stage: "COUNTDOWN" });
    mutate(value);
    assert.throws(() => finalProjection(value), { name: "FinalSnapshotInvalid" });
  }
  assert.equal(finalProjection(scene({ expected: 0, validated: 0 })).expected, 0);
});

test("climax history is optional for old projections, stage-bound and immutable once recorded", () => {
  const legacy = scene({ stage: "PHOTO" });
  delete legacy.final.climax_started_at;
  assert.equal(finalProjection(legacy).stage, "PHOTO");
  assert.equal(finalProjection(scene({ stage: "TREE" })).climax_started_at, null);

  const photo = scene({ stage: "PHOTO", startedAt: start + 10000, serverNow: start + 10000 });
  const tree = scene({ stage: "TREE", startedAt: start + 10100, serverNow: start + 10100,
    climaxStartedAt: start + 10000 });
  const presentation = createFinalPresentation();
  presentation.accept(photo, 100);
  presentation.accept(tree, 200);
  const lost = structuredClone(tree);
  lost.final.climax_started_at = null;
  assert.throws(() => presentation.accept(lost, 300), { name: "FinalSnapshotStale" });
  const changed = structuredClone(tree);
  changed.final.climax_started_at = new Date(start + 9999).toISOString();
  assert.throws(() => presentation.accept(changed, 300), { name: "FinalSnapshotStale" });
});

test("PHOTO and CC replay fire only on observed, connected transitions", () => {
  const presentation = createFinalPresentation();
  const countdown = scene({ stage: "COUNTDOWN" });
  presentation.accept(countdown, 100);
  const photo = scene({ stage: "PHOTO", serverNow: start + 10000, startedAt: start + 10000 });
  assert.equal(presentation.accept(photo, 200).climax, true);
  const replay = structuredClone(photo);
  replay.final.cc_replay_rev = 1;
  replay.final.server_now = new Date(start + 10100).toISOString();
  const action = presentation.accept(replay, 300);
  assert.equal(action.replay, true);
  assert.equal(action.final.validated, photo.final.validated);
  assert.equal(action.final.bulbs, photo.final.bulbs);
  assert.equal(presentation.accept(replay, 400).replay, false);
  presentation.breakContinuity();
  replay.final.cc_replay_rev = 2;
  assert.equal(presentation.accept(replay, 500).replay, false);
  assert.equal(createFinalPresentation().accept(photo, 100).climax, false);
  const late = createFinalPresentation();
  late.accept(countdown, 100);
  const historical = scene({ stage: "PHOTO", startedAt: start + 10000, serverNow: start + 14000 });
  assert.equal(late.accept(historical, 200).climax, false);
});

test("a new session replaces the old final without replaying it", () => {
  const presentation = createFinalPresentation();
  presentation.accept(scene({ stage: "PHOTO" }), 100);
  const next = scene({ stage: "ORIENTATION", validated: 5, sessionId: "another-session" });
  const result = presentation.accept(next, 200);
  assert.equal(result.sessionChanged, true);
  assert.equal(result.healthy, false);
  assert.equal(result.climax, false);
  assert.equal(result.final.bulbs, 5);
});
