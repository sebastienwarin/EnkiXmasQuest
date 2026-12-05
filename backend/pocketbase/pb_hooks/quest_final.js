const quest = require(`${__hooks}/quest_domain.js`);
const base = require(`${__hooks}/quest_routes.js`).internal;

const STAGES = ["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"];
const DURATION_MS = { PODIUM: 10000, REVEAL: 10000, COUNTDOWN: 10000 };

function parse(session) {
  const value = session.getString("final_json");
  return value ? JSON.parse(value) : null;
}

function rows(app, collection, session, sort, limit) {
  return base.all(app, collection, "session_uuid = {:s}", { s: session }, sort, limit || 1000);
}

function fail(status, code) {
  throw new quest.QuestError(status, code);
}

function progression(state) {
  const validated = state.validated_ids.length;
  const resolved = state.resolved.map((item) => item.hardware_id);
  return { validated, expected: state.expected, resolved: resolved.length,
    bulbs: quest.finalBulbs(validated, state.expected), complete: validated + resolved.length >= state.expected };
}

function commandFrame(session, state, type, id) {
  return { v: 1, t: type, id, s: session.getString("session_uuid"), to: "*",
    rev: state.assignment_rev, final_rev: state.final_rev };
}

function enterStage(app, session, state, stage, now) {
  if (!STAGES.includes(stage) || (stage === "TREE" ? state.stage === "TREE" :
      STAGES.indexOf(stage) !== STAGES.indexOf(state.stage) + 1)) {
    fail(409, "INVALID_FINAL_TRANSITION");
  }
  if (state.final_rev >= 0x7fffffff || session.getInt("phase_rev") >= 0x7fffffff) {
    fail(409, "REVISION_EXHAUSTED");
  }
  state.final_rev += 1;
  state.stage = stage;
  state.stage_started_at = new Date(now).toISOString();
  state.deadline_at = DURATION_MS[stage] ? new Date(now + DURATION_MS[stage]).toISOString() : null;
  if (stage === "ORIENTATION") {
    state.buddy_mode = "ORIENT";
    state.orient_command_id = base.randomUuid();
    base.enqueueCommand(app, session.getString("session_uuid"),
      commandFrame(session, state, "FINAL_ORIENT", state.orient_command_id), "");
  } else if (stage === "COUNTDOWN") {
    state.buddy_mode = "ORIENT";
  } else if (stage === "PHOTO") {
    state.buddy_mode = "WHITE";
    state.climax_started_at = state.stage_started_at;
    state.go_command_id = base.randomUuid();
    base.enqueueCommand(app, session.getString("session_uuid"),
      commandFrame(session, state, "FINAL_GO", state.go_command_id), "");
  } else if (stage === "TREE") {
    state.buddy_mode = "TREE";
    state.tree_command_id = base.randomUuid();
    base.enqueueCommand(app, session.getString("session_uuid"),
      commandFrame(session, state, "FINAL_TREE", state.tree_command_id), "");
    app.db().newQuery("UPDATE quest_command_outbox SET transport_status = 'cancelled'," +
      " business_status = 'cancelled', delivery_requested = 0 WHERE session_uuid = {:s}" +
      " AND command_type IN ('FINAL_ORIENT','FINAL_GO')")
      .bind({ s: session.getString("session_uuid") }).execute();
  }
  session.set("final_json", JSON.stringify(state));
  session.set("phase", "FINAL");
  session.set("phase_rev", session.getInt("phase_rev") + 1);
  app.save(session);
}

function maybeBeginCountdown(app, session, state, now) {
  if (state.stage === "ORIENTATION" && progression(state).complete) {
    enterStage(app, session, state, "COUNTDOWN", now);
    return true;
  }
  return false;
}

function championshipFinished(app, session) {
  if (session.getString("phase") !== "SEQUENCE" || session.getString("active_duel_id")) return false;
  const id = session.getString("session_uuid");
  let race;
  try { race = JSON.parse(session.getString("race_json") || "{}"); } catch { return false; }
  if (!Array.isArray(race.bonuses)) return false;
  const fixtures = rows(app, "quest_race_fixtures", id, "+ordinal", 100);
  const standings = rows(app, "quest_race_standings", id, "+team_id", 10)
    .map((item) => JSON.parse(item.getString("data_json") || "{}"));
  return fixtures.length > 0 && fixtures.every((item) => !!item.getString("result_duel_id")) &&
    standings.length > 0 && standings.every((item) => item.played === 2);
}

function initialize(app, session, user, key, requestHash, direct) {
  const id = session.getString("session_uuid"), assignmentRev = session.getInt("assignment_rev");
  if (assignmentRev < 1) fail(409, "ASSIGNMENTS_UNAVAILABLE");
  if (session.getInt("phase_rev") >= 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
  const retained = new Set(rows(app, "quest_devices", id, "+hardware_id", 70)
    .filter((device) => device.getBool("enrolled") && device.getBool("retained"))
    .map((device) => device.getString("hardware_id")));
  const assignments = rows(app, "quest_assignments", id, "+hardware_id", 70).filter((item) =>
    item.getBool("active") && item.getInt("assignment_rev") === assignmentRev &&
    retained.has(item.getString("hardware_id")) &&
    (() => { const device = base.deviceFor(app, id, item.getString("hardware_id"));
      return !!device && device.getBool("enrolled") && device.getBool("retained"); })());
  const hardwareIds = assignments.map((item) => item.getString("hardware_id"));
  if (!hardwareIds.length || hardwareIds.length !== retained.size) fail(409, "FINAL_ROSTER_INVALID");
  if (direct) base.chooseStartChapter(session, "FINAL");
  const now = Date.now();
  const stage = direct ? "REVEAL" : "PODIUM";
  const state = { final_rev: 1, stage, stage_started_at: new Date(now).toISOString(),
    deadline_at: new Date(now + DURATION_MS[stage]).toISOString(), assignment_rev: assignmentRev,
    expected: hardwareIds.length, hardware_ids: hardwareIds, validated_ids: [], resolved: [],
    buddy_mode: null, climax_started_at: null, cc_replay_rev: 0,
    orient_command_id: "", go_command_id: "", tree_command_id: "" };
  if (direct) state.entry = "DIRECT";
  session.set("final_json", JSON.stringify(state));
  session.set("phase", "FINAL");
  session.set("phase_rev", session.getInt("phase_rev") + 1);
  app.save(session);
  if (direct) require(`${__hooks}/quest_race.js`).internal.cancelPhaseCommands(app, id);
  const result = { session_id: id, phase: "FINAL", phase_rev: session.getInt("phase_rev"),
    final: projection(app, session, state, true), audit: { at: new Date(now).toISOString() } };
  if (direct) result.audit.reason = direct.reason;
  const operation = base.newOperation(app, key, id, user.id, direct ? "final_begin_direct" : "final_begin", requestHash);
  operation.set("result_json", JSON.stringify(result));
  app.save(operation);
  return result;
}

function begin(app, session, user, key, requestHash) {
  if (!session.getBool("active") || !championshipFinished(app, session)) fail(409, "CHAMPIONSHIP_INCOMPLETE");
  return initialize(app, session, user, key, requestHash, null);
}

function beginDirect(app, session, user, key, requestHash, reason) {
  base.directStartReady(app, session, "FINAL_ROSTER_INVALID");
  return initialize(app, session, user, key, requestHash, { reason });
}

function operationSummary(item) {
  const result = JSON.parse(item.getString("result_json") || "{}");
  if (result.final && typeof result.final === "object") {
    delete result.final.operations;
    delete result.final.participants;
    delete result.final.validated_ids;
    delete result.final.resolved;
  }
  return result;
}

function projection(app, session, state, privateView) {
  const p = progression(state);
  const result = { stage: state.stage, final_rev: state.final_rev,
    stage_started_at: state.stage_started_at, deadline_at: state.deadline_at,
    climax_started_at: state.climax_started_at === undefined ? null : state.climax_started_at,
    server_now: new Date().toISOString(), validated: p.validated, expected: p.expected,
    bulbs: p.bulbs, resolved_count: p.resolved, buddy_mode: state.buddy_mode,
    cc_replay_rev: state.cc_replay_rev };
  if (privateView) {
    const validated = new Set(state.validated_ids), resolved = new Map(state.resolved.map((item) => [item.hardware_id, item]));
    result.assignment_rev = state.assignment_rev;
    if (state.entry === "DIRECT") result.entry = state.entry;
    result.complete = p.complete;
    result.validated_ids = state.validated_ids.slice();
    result.resolved = state.resolved.slice();
    result.participants = state.hardware_ids.map((hardware_id) => ({ hardware_id,
      status: validated.has(hardware_id) ? "VALIDATED" : resolved.has(hardware_id) ? "RESOLVED" : "MISSING",
      resolution: resolved.get(hardware_id) || null }));
    result.operations = rows(app, "quest_operations", session.getString("session_uuid"), "", 1000)
      .filter((item) => item.getString("action").startsWith("final_"))
      .map((item) => {
        const summary = operationSummary(item);
        return { action: item.getString("action"), actor_id: item.getString("actor_id"),
          at: summary.audit?.at || item.getString("created"), result: summary };
      })
      .sort((left, right) => (Date.parse(right.at) || 0) - (Date.parse(left.at) || 0)).slice(0, 25);
  }
  return result;
}

function syncFrame(app, session, device, request, id) {
  const state = parse(session);
  if (!state || !state.hardware_ids.includes(request.h)) return null;
  if (!["ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"].includes(state.stage)) {
    return quest.syncState({ session_uuid: session.getString("session_uuid"),
      assignment_rev: session.getInt("assignment_rev"), phase: "SEQUENCE", word_validated: false }, request, id);
  }
  let mode = state.buddy_mode || "ORIENT";
  if (mode !== "WHITE" && mode !== "TREE" &&
      (state.validated_ids.includes(request.h) || state.resolved.some((item) => item.hardware_id === request.h))) {
    mode = "VALIDATED";
  }
  return { v: 1, t: "SYNC_STATE", id, s: session.getString("session_uuid"), to: request.h,
    rev: state.assignment_rev, phase: "FINAL", mode, final_rev: state.final_rev };
}

function acceptOrientation(app, session, frame, routes) {
  const state = parse(session);
  const device = routes.deviceFor(app, frame.s, frame.h);
  const assignment = routes.assignmentFor(app, frame.s, frame.h, state?.assignment_rev || 0);
  const valid = !!(state && session.getBool("active") && session.getString("phase") === "FINAL" &&
    state.stage === "ORIENTATION" && frame.final_rev === state.final_rev &&
    frame.rev === state.assignment_rev && frame.rev === session.getInt("assignment_rev") &&
    state.hardware_ids.includes(frame.h) && device && device.getBool("enrolled") &&
    device.getBool("retained") && device.getString("boot_id") === frame.b &&
    device.getInt("assignment_ack_rev") === state.assignment_rev && assignment &&
    assignment.getBool("active") && !state.resolved.some((item) => item.hardware_id === frame.h));
  if (!valid) return { accepted: false, changed: false };
  device.set("online", true);
  device.set("last_seen_at", new Date().toISOString());
  device.set("state", "final");
  app.save(device);
  if (!state.validated_ids.includes(frame.h)) state.validated_ids.push(frame.h);
  const changed = maybeBeginCountdown(app, session, state, Date.now());
  if (!changed) session.set("final_json", JSON.stringify(state));
  app.save(session);
  return { accepted: true, changed: true };
}

function reemit(app, session, state, type, id) {
  if (!id) fail(409, "COMMAND_UNAVAILABLE");
  const frame = commandFrame(session, state, type, id);
  return base.enqueueCommand(app, session.getString("session_uuid"), frame, "");
}

function command(e) {
  const user = base.actor(e, "quest_admin"), input = base.body(e), key = base.idempotencyKey(e);
  const beginning = ["begin_final", "begin_final_direct"].includes(input.action);
  if (!quest.isUuid(input.session_id) || !Number.isInteger(input.expected_phase_rev) ||
      input.expected_phase_rev < 0 || !Number.isInteger(input.expected_final_rev) && !beginning ||
      typeof input.action !== "string") fail(400, "BAD_REQUEST");
  const schemas = {
    begin_final: ["session_id", "expected_phase_rev", "action"],
    begin_final_direct: ["session_id", "expected_phase_rev", "action", "reason", "confirmed"],
    advance_stage: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
    force_stage: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "stage", "reason", "confirmed"],
    resolve_missing: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "hardware_ids", "reason", "confirmed"],
    replay_cc_effect: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
    reemit_final_orient: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
    send_final_go: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "reason", "confirmed"],
    reemit_final_go: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
    final_tree: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "reason", "confirmed"],
  };
  if (!schemas[input.action] || !quest.exactKeys(input, schemas[input.action]) ||
    (!beginning && (!Number.isInteger(input.expected_final_rev) ||
      input.expected_final_rev < 1 || input.expected_final_rev > 0x7fffffff)) ||
      input.expected_phase_rev > 0x7fffffff) fail(400, "BAD_REQUEST");
  if (["begin_final_direct", "force_stage", "resolve_missing", "send_final_go", "final_tree"].includes(input.action) &&
      (input.confirmed !== true || typeof input.reason !== "string" ||
       input.reason.trim().length < 8 || input.reason.length > 240)) fail(400, "BAD_REQUEST");
  const requestHash = $security.sha256(quest.stableStringify(input));
  let result, changed = false;
  $app.runInTransaction((tx) => {
    const previous = base.priorOperation(tx, key, requestHash);
    if (previous) { result = previous; return null; }
    const session = base.sessionByUuid(tx, input.session_id);
    base.checkPhase(session, input.expected_phase_rev);
    if (input.action === "begin_final") {
      if (session.getString("phase") !== "SEQUENCE") fail(409, "INVALID_PHASE");
      result = begin(tx, session, user, key, requestHash);
      changed = true;
      return null;
    }
    if (input.action === "begin_final_direct") {
      result = beginDirect(tx, session, user, key, requestHash, input.reason.trim());
      changed = true;
      return null;
    }
    let state = parse(session);
    if (!session.getBool("active") || session.getString("phase") !== "FINAL" || !state) fail(409, "INVALID_PHASE");
    if (state.final_rev !== input.expected_final_rev) fail(409, "STALE_FINAL_REVISION");
    const id = session.getString("session_uuid"), now = Date.now();
    let commandResult = null;
    if (input.action === "resolve_missing") {
      if (state.stage !== "ORIENTATION" || !Array.isArray(input.hardware_ids) || !input.hardware_ids.length ||
          input.hardware_ids.length > state.expected || new Set(input.hardware_ids).size !== input.hardware_ids.length ||
          input.hardware_ids.some((item) => !state.hardware_ids.includes(item) ||
            state.validated_ids.includes(item) || state.resolved.some((entry) => entry.hardware_id === item))) {
        fail(409, "INVALID_RESOLUTION");
      }
      for (const hardware_id of input.hardware_ids) state.resolved.push({ hardware_id,
        reason: input.reason.trim(), actor_id: user.id, at: new Date(now).toISOString() });
      maybeBeginCountdown(tx, session, state, now);
      if (session.getString("phase") === "FINAL") session.set("final_json", JSON.stringify(state));
    } else if (input.action === "replay_cc_effect") {
      if (state.cc_replay_rev >= 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
      state.cc_replay_rev += 1;
      session.set("final_json", JSON.stringify(state));
      tx.save(session);
    } else if (input.action === "reemit_final_orient") {
      if (state.stage !== "ORIENTATION") fail(409, "INVALID_PHASE");
      commandResult = reemit(tx, session, state, "FINAL_ORIENT", state.orient_command_id);
    } else if (input.action === "reemit_final_go") {
      if (state.stage !== "PHOTO") fail(409, "INVALID_PHASE");
      commandResult = reemit(tx, session, state, "FINAL_GO", state.go_command_id);
    } else if (input.action === "send_final_go") {
      if (state.stage !== "COUNTDOWN" || !progression(state).complete) fail(409, "FINAL_PARTICIPANTS_PENDING");
      enterStage(tx, session, state, "PHOTO", now);
    } else if (input.action === "final_tree") {
      if (state.stage === "TREE") fail(409, "INVALID_PHASE");
      enterStage(tx, session, state, "TREE", now);
    } else if (input.action === "advance_stage" || input.action === "force_stage") {
      const target = input.action === "advance_stage" ? STAGES[STAGES.indexOf(state.stage) + 1] : input.stage;
      if (input.action === "force_stage" && (!STAGES.includes(target) ||
          target !== STAGES[STAGES.indexOf(state.stage) + 1])) fail(409, "INVALID_FINAL_TRANSITION");
      if (!target) fail(409, "INVALID_FINAL_TRANSITION");
      if (["COUNTDOWN", "PHOTO"].includes(target) && !progression(state).complete) {
        fail(409, "FINAL_PARTICIPANTS_PENDING");
      }
      enterStage(tx, session, state, target, now);
    }
    if (input.action === "resolve_missing" && session.getString("phase") === "FINAL") {
      tx.save(session);
    }
    const current = parse(session);
    result = { session_id: id, phase: session.getString("phase"), phase_rev: session.getInt("phase_rev"),
      final: projection(tx, session, current, true), command: commandResult,
      audit: { at: new Date(now).toISOString() } };
    if (typeof input.reason === "string") {
      result.audit.reason = input.reason.trim();
      if (input.stage) result.audit.stage = input.stage;
      if (input.hardware_ids) result.audit.hardware_ids = input.hardware_ids.slice();
    }
    const operation = base.newOperation(tx, key, id, user.id, `final_${input.action}`, requestHash);
    operation.set("result_json", JSON.stringify(result));
    tx.save(operation);
    changed = true;
    return null;
  });
  if (changed) base.publishPublic(result.session_id, result.phase_rev, `final-${input.action}`);
  return e.json(200, result);
}

function tick() {
  const changed = [];
  $app.runInTransaction((tx) => {
    const now = Date.now();
    for (const session of base.all(tx, "quest_sessions", "active = true && phase = 'FINAL'", {}, "", 100)) {
      const state = parse(session);
      if (!state?.deadline_at || Date.parse(state.deadline_at) > now) continue;
      if (state.stage === "PODIUM") enterStage(tx, session, state, "REVEAL", now);
      else if (state.stage === "REVEAL") enterStage(tx, session, state, "ORIENTATION", now);
      else if (state.stage === "COUNTDOWN" && progression(state).complete) enterStage(tx, session, state, "PHOTO", now);
      else continue;
      changed.push({ id: session.getString("session_uuid"), rev: session.getInt("phase_rev"), stage: state.stage });
    }
    return null;
  });
  for (const item of changed) base.publishPublic(item.id, item.rev, `final-${item.stage.toLowerCase()}`);
  return { advanced: changed.length, server_now: new Date().toISOString() };
}

module.exports = { command, tick, parse, projection, syncFrame, acceptOrientation, progression };