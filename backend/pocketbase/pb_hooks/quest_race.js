const domain = require(`${__hooks}/quest_race_domain.js`);
const quest = require(`${__hooks}/quest_domain.js`);
const base = require(`${__hooks}/quest_routes.js`).internal;
const { fail } = domain;
const parse = (row, field) => JSON.parse(row.getString(field || "data_json") || "{}");
const rows = (app, table, session, sort, limit) => base.all(app, table,
  "session_uuid = {:s}", { s: session }, sort, limit || 1000);
const find = (app, table, filter, params) => base.first(app, table, filter, params);
const hash = (value) => $security.sha256(quest.stableStringify(value));
const clockRow = (app) => app.findRecordById("quest_race_clock", "questclock00001");
const dataRow = (app, table, session, value) => {
  const row = base.record(app, table);
  row.set("session_uuid", session);
  row.set("data_json", JSON.stringify(value));
  return row;
};

function duelRow(app, session, id) {
  const row = find(app, "quest_duels", "session_uuid = {:s} && duel_id = {:d}", { s: session, d: id });
  if (!row) fail(404, "NOT_FOUND");
  return row;
}

function ingressRow(app, session, gb) {
  const row = find(app, "quest_race_ingress", "session_uuid = {:s} && gb = {:gb}", { s: session, gb });
  if (!row) fail(503, "RACE_NOT_READY");
  return row;
}

function currentDuel(app, session) {
  const id = session.getString("active_duel_id");
  return id ? duelRow(app, session.getString("session_uuid"), id) : null;
}

function bump(app, session) {
  const rev = session.getInt("championship_rev") + 1;
  if (rev > 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
  session.set("championship_rev", rev);
  app.save(session);
}

function notify(session) {
  base.publishPublic(session.getString("session_uuid"), session.getInt("phase_rev"), "race-invalidated");
}

function recalculate(app, session) {
  const id = session.getString("session_uuid");
  const championship = parse(session, "race_json");
  const duels = rows(app, "quest_duels", id).map((r) => parse(r));
  const standings = domain.standings(championship.bonuses, duels);
  for (const standing of standings) {
    let row = find(app, "quest_race_standings", "session_uuid = {:s} && team_id = {:t}",
      { s: id, t: standing.team_id });
    if (!row) row = dataRow(app, "quest_race_standings", id, standing);
    row.set("team_id", standing.team_id);
    row.set("data_json", JSON.stringify(standing));
    app.save(row);
  }
}

function saveDuel(app, session, row, duel) {
  duel.rev++;
  row.set("state", duel.state);
  row.set("valid", duel.valid);
  row.set("rev", duel.rev);
  row.set("data_json", JSON.stringify(duel));
  app.save(row);
  for (const lane of duel.lanes) {
    let laneRow = find(app, "quest_rounds",
      "session_uuid = {:s} && duel_id = {:d} && team_id = {:t}",
      { s: duel.session_id, d: duel.id, t: lane.team_id });
    if (!laneRow) {
      laneRow = base.record(app, "quest_rounds");
      laneRow.set("session_uuid", duel.session_id);
      laneRow.set("team_id", lane.team_id);
      laneRow.set("round_id", duel.id);
      laneRow.set("duel_id", duel.id);
      laneRow.set("duration_seconds", 90);
    }
    laneRow.set("sequence", lane.sequence);
    laneRow.set("current_index", lane.progress);
    laneRow.set("state", duel.state);
    laneRow.set("race_json", JSON.stringify(lane));
    if (duel.deadline_at !== null) laneRow.set("expires_at", new Date(duel.deadline_at).toISOString());
    app.save(laneRow);
  }
  if (duel.state === "FINISHED") {
    session.set("active_duel_id", "");
    for (const p of duel.participants) {
      const command = find(app, "quest_command_outbox", "operation_id = {:id}", { id: p.command_id });
      if (command) {
        command.set("business_status", "cancelled");
        command.set("transport_status", "cancelled");
        app.save(command);
      }
    }
    const n = session.getInt("race_activation_rev") + 1;
    if (n > 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
    session.set("race_activation_rev", n);
    duel.idle = duel.participants.map((p) => ({
      ...domain.activationFrame(duel, { ...p, command_id: base.randomUuid(), n }, false),
      acknowledged: false,
    }));
    row.set("data_json", JSON.stringify(duel));
    app.save(row);
    if (duel.valid) {
      const fixture = app.findRecordById("quest_race_fixtures", duel.fixture_id);
      fixture.set("result_duel_id", duel.id);
      app.save(fixture);
    }
    recalculate(app, session);
  }
  const intents = duel.state === "FINISHED" ? duel.idle :
    duel.participants.filter((p) => !p.acknowledged).map((p) => domain.activationFrame(duel, p, true));
  for (const intent of intents) {
    const { acknowledged, ...frame } = intent;
    if (!acknowledged && !find(app, "quest_command_outbox", "operation_id = {:id}", { id: frame.id })) {
      base.enqueueCommand(app, duel.session_id, frame, frame.to);
    }
  }
  bump(app, session);
}

function clockBounds(ingress, ms, now) {
  const c = ingress.calibration;
  if (!c || now < c.at || now - c.at > 5000) return { clock_valid: false };
  const drift = (now - c.at) * 0.0001;
  const lower = ms + c.lower - drift;
  const upper = ms + c.upper + drift;
  return { clock_valid: upper - lower <= 100, lower, upper };
}

function healthReason(app, ingress, now, activationOnly = false) {
  if (!ingress || !(ingress.compatible === true || (activationOnly && ingress.activation_compatible === true)) || ingress.lost !== 0 ||
      now < ingress.health_at || now - ingress.health_at > 3000 ||
      now >= ingress.lease_until) return "TRANSPORT_UNHEALTHY";
  if (ingress.high_r > ingress.last_r && now - ingress.gap_since >= 2000) return "RX_GAP";
  if (!clockBounds(ingress, ingress.last_ms, now).clock_valid) return "CLOCK_INVALID";
  const tick = clockRow(app).getFloat("last_tick");
  if (tick > now || now - tick > 2000) return "WATCHDOG_UNAVAILABLE";
  return null;
}

function expireInTransaction(app, session, now, recovering) {
  const row = currentDuel(app, session);
  if (!row) return false;
  const duel = parse(row);
  if (duel.state !== "RUNNING") return false;
  const ir = ingressRow(app, duel.session_id, duel.gb);
  const ingress = parse(ir);
  let next = duel;
  if (now < duel.started_at || now < ingress.health_at ||
      (ingress.calibration && now < ingress.calibration.at)) {
    saveDuel(app, session, row, domain.finish(duel, now, "SERVER_CLOCK_ANOMALY", false));
    return true;
  }
  // An observed transport failure predating the deadline takes precedence.
  const overdueRecovery = recovering && now >= duel.deadline_at;
  const failureAt = Math.min(overdueRecovery ? Infinity : ingress.health_at + 3000,
    overdueRecovery ? Infinity : ingress.lease_until,
    ingress.compatible ? Infinity : ingress.health_at,
    ingress.lost ? ingress.health_at : Infinity,
    ingress.high_r > ingress.last_r ? ingress.gap_since + 2000 : Infinity,
    overdueRecovery ? Infinity : ingress.calibration ? ingress.calibration.at + 5000 : 0);
  if (failureAt <= now && failureAt < duel.deadline_at) {
    next = domain.finish(duel, failureAt, "TRANSPORT_INCIDENT", false);
  } else next = domain.expire(duel, now);
  if (next === duel) return false;
  if (recovering) next.recovery = { at: now, prior_health_at: ingress.health_at, publication_delayed: overdueRecovery };
  saveDuel(app, session, row, next);
  return true;
}

function expireDueDuels(app, now, recovering) {
  const changed = [];
  app.runInTransaction((tx) => {
    now = Date.now();
    for (const session of base.all(tx, "quest_sessions", "active_duel_id != ''", {}, "", 100)) {
      if (expireInTransaction(tx, session, now, recovering)) changed.push(session);
    }
    return null;
  });
  for (const session of changed) notify(session);
  return changed.length;
}

function tick() {
  let now;
  const changed = [];
  $app.runInTransaction((tx) => {
    now = Date.now();
    const row = clockRow(tx);
    const previous = row.getFloat("last_tick");
    if (previous && (now < previous || now - previous > 2000)) {
      for (const session of base.all(tx, "quest_sessions", "active_duel_id != ''", {}, "", 100)) {
        const dr = currentDuel(tx, session), duel = parse(dr);
        if (duel.state !== "RUNNING") continue;
        if (now < previous) saveDuel(tx, session, dr, domain.finish(duel, now, "SERVER_CLOCK_ANOMALY", false));
        else {
          duel.watchdog_gaps = [...(duel.watchdog_gaps || []).slice(-15), { from: previous, to: now }];
          saveDuel(tx, session, dr, duel);
        }
        changed.push(session);
      }
    }
    row.set("last_tick", now);
    tx.save(row);
    return null;
  });
  for (const session of changed) notify(session);
  return { expired: expireDueDuels($app, now), server_now: new Date(now).toISOString() };
}

function checkSession(session) {
  if (!session.getBool("active") || session.getString("phase") !== "SEQUENCE") fail(409, "INVALID_PHASE");
}

// SEQUENCE no longer implies an open championship: an early Challenge 1 closure may
// precede it, and the transport epoch (gb) may already be stored in race_json.
// Only the frozen bonuses written by open() prove the championship was opened.
function championshipOpen(session) {
  return Array.isArray(parse(session, "race_json").bonuses);
}

function validateRoster(app, session, teams) {
  const id = session.getString("session_uuid");
  const assignments = rows(app, "quest_assignments", id, "+team_id,+position", 70)
    .filter((a) => a.getBool("active") &&
      a.getInt("assignment_rev") === session.getInt("assignment_rev"));
  if (assignments.length !== teams.reduce((count, team) => count + team.getInt("active_count"), 0)) {
    fail(422, "INVALID_TEAM_ROSTER");
  }
  const teamIds = new Set(teams.map((team) => team.getString("team_id")));
  for (const team of teams) {
    const members = assignments.filter((a) => a.getString("team_id") === team.getString("team_id"));
    if (members.length < 4 || members.length > 7 || members.length !== team.getInt("active_count") ||
        members.some((a) => a.getInt("assignment_rev") !== session.getInt("assignment_rev") ||
          a.getInt("symbol") < 1 || a.getInt("symbol") > 7) ||
        new Set(members.map((a) => a.getInt("symbol"))).size !== members.length) fail(422, "INVALID_TEAM_ROSTER");
  }
  if (assignments.some((assignment) => !teamIds.has(assignment.getString("team_id")))) {
    fail(422, "INVALID_TEAM_ROSTER");
  }
  return assignments;
}

function challengeOneSnapshot(teams) {
  const results = quest.challengeOneResults(teams.map((team) => ({
    team_id: team.getString("team_id"),
    word_validated: team.getString("state") === "WORD_VALIDATED",
    word_completed_at: team.getString("word_completed_at"),
  })));
  return results.map((result) => {
    const team = teams.find((item) => item.getString("team_id") === result.team_id);
    return {
      ...result,
      team_name: `Équipe ${quest.colorName(team.getString("color")) || result.team_id}`,
    };
  });
}

function cancelPhaseCommands(app, sessionUuid) {
  app.db().newQuery("UPDATE quest_command_outbox SET transport_status = 'cancelled'," +
    " business_status = 'cancelled', delivery_requested = 0 WHERE session_uuid = {:s}" +
    " AND command_type IN ('GAME_START','CELEBRATE','SYNC_STATE') AND business_status = 'pending'")
    .bind({ s: sessionUuid }).execute();
}

function queueSequenceSync(app, session, teams, assignments) {
  const teamById = new Map(teams.map((team) => [team.getString("team_id"), team]));
  for (const assignment of assignments) {
    const team = teamById.get(assignment.getString("team_id"));
    const hardwareId = assignment.getString("hardware_id");
    const frame = quest.syncState({
      session_uuid: session.getString("session_uuid"),
      assignment_rev: session.getInt("assignment_rev"),
      phase: "SEQUENCE",
      word_validated: team.getString("state") === "WORD_VALIDATED",
    }, { h: hardwareId }, base.randomUuid());
    base.enqueueCommand(app, session.getString("session_uuid"), frame, hardwareId);
  }
}

function closeWord(app, session, user, reason) {
  const id = session.getString("session_uuid");
  if (!session.getBool("active") || session.getString("phase") !== "WORD" ||
      session.getBool("registration_open") || session.getInt("assignment_rev") < 1 ||
      !session.getString("started_at") || session.getString("race_json") ||
      session.getString("active_duel_id") ||
      rows(app, "quest_race_fixtures", id).length) fail(409, "INVALID_PHASE");
  const teams = rows(app, "quest_teams", id, "+team_id", 10);
  if (!teams.length || teams.some((team) => !["WORD_OPEN", "WORD_VALIDATED"].includes(team.getString("state")))) {
    fail(409, "INVALID_PHASE");
  }
  const assignments = validateRoster(app, session, teams);
  const results = challengeOneSnapshot(teams);
  const closedAt = new Date().toISOString();
  for (const team of teams) {
    if (team.getString("state") !== "WORD_VALIDATED") {
      team.set("state", "WORD_NOT_COMPLETED");
      app.save(team);
    }
  }
  if (session.getInt("phase_rev") >= 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
  session.set("phase", "SEQUENCE");
  session.set("phase_rev", session.getInt("phase_rev") + 1);
  app.save(session);
  cancelPhaseCommands(app, id);
  queueSequenceSync(app, session, teams, assignments);
  return {
    at: closedAt,
    actor_id: user.id,
    reason,
    validated_count: results.filter((team) => team.word_validated).length,
    not_completed_count: results.filter((team) => !team.word_validated).length,
    sync_queued: assignments.length,
    teams: results.map((team) => ({
      ...team,
      state: team.word_validated ? "WORD_VALIDATED" : "WORD_NOT_COMPLETED",
    })),
  };
}

function enterChampionship(app, session, user, reason) {
  const { teams } = base.directStartReady(app, session, "INVALID_TEAM_ROSTER");
  if (session.getInt("race_contract") !== 2 || session.getInt("glyph_registry") !== 1) {
    fail(422, "INCOMPATIBLE_RACE_CONTRACT");
  }
  const assignments = validateRoster(app, session, teams);
  domain.schedule(teams.map((team) => team.getString("team_id")));
  if (session.getInt("phase_rev") >= 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
  const results = challengeOneSnapshot(teams);
  base.chooseStartChapter(session, "CHALLENGE_2");
  session.set("phase", "SEQUENCE");
  session.set("phase_rev", session.getInt("phase_rev") + 1);
  app.save(session);
  cancelPhaseCommands(app, session.getString("session_uuid"));
  queueSequenceSync(app, session, teams, assignments);
  return {
    at: new Date().toISOString(),
    actor_id: user.id,
    reason,
    skipped: ["CHALLENGE_1"],
    sync_queued: assignments.length,
    teams: results.map((team) => ({ ...team, state: "ASSIGNED" })),
  };
}

function open(app, session) {
  if (!session.getBool("active") || !["WORD", "SEQUENCE"].includes(session.getString("phase"))) {
    fail(409, "INVALID_PHASE");
  }
  if (session.getInt("race_contract") !== 2 || session.getInt("glyph_registry") !== 1) {
    fail(422, "INCOMPATIBLE_RACE_CONTRACT");
  }
  const id = session.getString("session_uuid");
  const phase = session.getString("phase");
  const closureOperation = phase === "SEQUENCE" ?
    find(app, "quest_operations", "session_uuid = {:s} && action = 'race_close_word'", { s: id }) : null;
  const entryOperation = phase === "SEQUENCE" ?
    find(app, "quest_operations", "session_uuid = {:s} && action = 'race_enter_championship'", { s: id }) : null;
  if (phase === "SEQUENCE" && ((!closureOperation && !entryOperation) ||
      (closureOperation && entryOperation))) fail(409, "INVALID_PHASE");
  if (phase === "WORD" && session.getString("race_json")) fail(409, "INVALID_PHASE");
  if (championshipOpen(session) || rows(app, "quest_race_fixtures", id).length) fail(409, "INVALID_PHASE");
  const teams = rows(app, "quest_teams", id, "+team_id", 10);
  const assignments = validateRoster(app, session, teams);
  const calendar = domain.schedule(teams.map((team) => team.getString("team_id")));
  const closure = closureOperation ? JSON.parse(closureOperation.getString("result_json")).word_closure : null;
  const entry = entryOperation ? JSON.parse(entryOperation.getString("result_json")).championship_entry : null;
  if (phase === "WORD" && teams.some((team) => team.getString("state") !== "WORD_VALIDATED")) {
    fail(409, "CHALLENGE_ONE_INCOMPLETE");
  }
  if (closureOperation && (!closure || !Array.isArray(closure.teams) ||
      closure.teams.length !== teams.length || closure.teams.some((result, index) =>
        result.team_id !== teams[index].getString("team_id") ||
        result.word_validated !== (teams[index].getString("state") === "WORD_VALIDATED")))) {
    fail(409, "CLOSURE_SNAPSHOT_MISMATCH");
  }
  if (entryOperation && (!entry || base.startChapter(session) !== "CHALLENGE_2" ||
      session.getString("started_at") || !Array.isArray(entry.teams) || entry.teams.length !== teams.length ||
      entry.teams.some((result, index) => result.team_id !== teams[index].getString("team_id") ||
        teams[index].getString("state") !== "ASSIGNED" || teams[index].getString("word_completed_at") ||
        result.state !== "ASSIGNED" || result.word_validated !== false ||
        result.rank !== null || result.bonus !== 0 || result.word_completed_at))) {
    fail(409, "CLOSURE_SNAPSHOT_MISMATCH");
  }
  const results = closure ? closure.teams : entry ? entry.teams : challengeOneSnapshot(teams);
  const bonuses = results.map(({ team_id, bonus }) => ({ team_id, bonus }));
  session.set("race_json", JSON.stringify({ ...parse(session, "race_json"), bonuses }));
  if (phase === "WORD") {
    if (session.getInt("phase_rev") >= 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
    session.set("phase", "SEQUENCE");
    session.set("phase_rev", session.getInt("phase_rev") + 1);
  }
  app.save(session);
  cancelPhaseCommands(app, id);
  queueSequenceSync(app, session, teams, assignments);
  for (const fixture of calendar) {
    const row = base.record(app, "quest_race_fixtures");
    row.set("session_uuid", id);
    for (const key of ["ordinal", "team_a", "team_b"]) row.set(key, fixture[key]);
    row.set("pair_key", [fixture.team_a, fixture.team_b].sort().join(":"));
    app.save(row);
  }
  bump(app, session);
  recalculate(app, session);
}

function prepare(app, session, fixtureId, now) {
  checkSession(session);
  if (session.getString("active_duel_id")) fail(409, "DUEL_ACTIVE");
  const id = session.getString("session_uuid");
  const fixture = app.findRecordById("quest_race_fixtures", fixtureId);
  if (fixture.getString("session_uuid") !== id || fixture.getString("result_duel_id")) fail(409, "INVALID_FIXTURE");
  const previous = rows(app, "quest_duels", id);
  if (previous.some((r) => (parse(r).idle || []).some((p) => !p.acknowledged))) fail(503, "IDLE_ACKS_PENDING");
  if (previous.length >= 100) fail(409, "ATTEMPT_LIMIT");
  const championship = parse(session, "race_json");
  if (!championship.gb) fail(503, "RACE_NOT_READY");
  const ingress = parse(ingressRow(app, id, championship.gb));
  if (healthReason(app, ingress, now, true) || ingress.high_r !== ingress.last_r) fail(503, "RACE_NOT_READY");
  const teams = [fixture.getString("team_a"), fixture.getString("team_b")];
  const assignments = rows(app, "quest_assignments", id, "+team_id,+position", 70)
    .filter((a) => a.getBool("active") && teams.includes(a.getString("team_id")));
  const n = session.getInt("race_activation_rev") + 1;
  if (n > 0x7fffffff) fail(409, "REVISION_EXHAUSTED");
  const d = $security.randomStringWithAlphabet(16, "0123456789abcdef");
  const duel = {
    id: d, session_id: id, fixture_id: fixtureId,
    attempt: previous.filter((r) => r.getString("fixture_id") === fixtureId).length + 1,
    state: "PREPARING", rev: 0, assignment_rev: session.getInt("assignment_rev"), gb: championship.gb,
    prepared_at: now, started_at: null, deadline_at: null, finished_at: null,
    valid: false, reason: null, winner: null, result_revision: 0, last_gesture: {},
    participants: assignments.map((a) => {
      const device = base.deviceFor(app, id, a.getString("hardware_id"));
      return {
        hardware_id: a.getString("hardware_id"), team_id: a.getString("team_id"),
        symbol: a.getInt("symbol"), boot_id: device.getString("boot_id"),
        n, command_id: base.randomUuid(), acknowledged: false,
        assignment_confirmed: device.getInt("assignment_ack_rev") === session.getInt("assignment_rev"),
      };
    }),
    lanes: teams.map((team_id) => ({
      team_id, sequence: domain.sequence(assignments.filter((a) => a.getString("team_id") === team_id)
        .map((a) => a.getInt("symbol")), () => {
        // 48 random bits are exactly representable; no modulo bias.
        return parseInt($security.randomStringWithAlphabet(12, "0123456789abcdef"), 16) / 281474976710656;
      }),
      progress: 0, next_eligible_ms: 0, freeze_until_ms: 0,
    })),
  };
  const row = dataRow(app, "quest_duels", id, duel);
  row.set("duel_id", d);
  row.set("fixture_id", fixtureId);
  session.set("active_duel_id", d);
  session.set("race_activation_rev", n);
  saveDuel(app, session, row, duel);
  return duel;
}

function validFirmwareAllowlist(value) {
  return Array.isArray(value) && value.length <= 70 &&
    value.every((fw) => typeof fw === "string" && fw.length >= 1 && fw.length <= 32 && !fw.includes("*")) &&
    new Set(value).size === value.length;
}

function firmwareSettings(session) {
  const config = parse(session, "config");
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { config, allowlist: null, valid: false };
  }
  const allowlist = config.race_firmware_allowlist === undefined ? [] : config.race_firmware_allowlist;
  const valid = validFirmwareAllowlist(allowlist);
  return { config, allowlist: valid ? allowlist : null, valid };
}

function observedFirmware(app, session) {
  const groups = new Map();
  for (const device of rows(app, "quest_devices", session.getString("session_uuid"), "+hardware_id", 70)) {
    if (!device.getBool("enrolled") || !device.getBool("retained")) continue;
    const fw = device.getString("firmware");
    if (!groups.has(fw)) groups.set(fw, []);
    groups.get(fw).push(device.getString("hardware_id"));
  }
  return [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([firmware, hardware_ids]) => ({ firmware, hardware_ids }));
}

function qualificationEditable(session, duel) {
  return session.getBool("active") && session.getInt("race_contract") === 2 &&
    session.getInt("glyph_registry") === 1 && ["WORD", "SEQUENCE"].includes(session.getString("phase")) &&
    (!duel || ["PREPARING", "READY"].includes(duel.state));
}

function firmwareSnapshot(app, session) {
  let result;
  app.runInTransaction((tx) => {
    const current = base.sessionByUuid(tx, session.getString("session_uuid"));
    const row = currentDuel(tx, current), duel = row ? parse(row) : null;
    const settings = firmwareSettings(current);
    result = { allowlist: settings.allowlist, config_valid: settings.valid,
      observed: observedFirmware(tx, current), championship_rev: current.getInt("championship_rev"),
      duel_id: duel ? duel.id : null, duel_rev: duel ? duel.rev : 0,
      editable: settings.valid && qualificationEditable(current, duel),
      ...require(`${__hooks}/quest_firmware.js`).sessionView(tx, current, settings, duel) };
    return null;
  });
  return result;
}

function readinessDetails(app, session, duel, now) {
  const ingress = parse(ingressRow(app, duel.session_id, duel.gb));
  const transportReason = healthReason(app, ingress, now) ||
    (ingress.high_r !== ingress.last_r ? "RX_PENDING" : null);
  const settings = firmwareSettings(session);
  const configurationBlockers = settings.valid ? [] : ["INVALID_FIRMWARE_ALLOWLIST"];
  const participants = duel.participants.map((p) => {
    const device = base.deviceFor(app, duel.session_id, p.hardware_id);
    const assignment = base.assignmentFor(app, duel.session_id, p.hardware_id, duel.assignment_rev);
    const otherAssignment = !assignment && base.first(app, "quest_assignments",
      "session_uuid = {:s} && hardware_id = {:h} && active = true", { s: duel.session_id, h: p.hardware_id });
    const blockers = [];
    if (!p.acknowledged) blockers.push("RACE_ACK_MISSING");
    if (!assignment) blockers.push(otherAssignment ? "ASSIGNMENT_REVISION_MISMATCH" : "ASSIGNMENT_MISSING");
    if (assignment && assignment.getString("team_id") !== p.team_id) blockers.push("TEAM_MISMATCH");
    if (assignment && assignment.getInt("symbol") !== p.symbol) blockers.push("SYMBOL_MISMATCH");
    const firmware = device ? device.getString("firmware") : null;
    const qualified = settings.valid && !!device && settings.allowlist.includes(firmware);
    if (!device) {
      blockers.push("DEVICE_MISSING");
    } else {
      if (device.getString("boot_id") !== p.boot_id) blockers.push("BOOT_MISMATCH");
      const ackRev = device.getInt("assignment_ack_rev");
      if (ackRev !== duel.assignment_rev) blockers.push(ackRev === 0 ?
        "ASSIGNMENT_ACK_MISSING" : "ASSIGNMENT_ACK_REVISION_MISMATCH");
      if (!qualified) blockers.push("FIRMWARE_NOT_QUALIFIED");
      const seen = Date.parse(device.getString("last_seen_at"));
      if (!Number.isFinite(seen)) blockers.push("PRESENCE_INVALID");
      else if (seen > now) blockers.push("PRESENCE_IN_FUTURE");
      else if (now - seen > 15000) blockers.push("PRESENCE_EXPIRED");
    }
    return { hardware_id: p.hardware_id, team_id: p.team_id, symbol: p.symbol,
      firmware, firmware_qualified: qualified, expected_boot_id: p.boot_id,
      boot_id: device ? device.getString("boot_id") : null, expected_assignment_rev: duel.assignment_rev,
      assignment_rev: assignment ? assignment.getInt("assignment_rev") :
        otherAssignment ? otherAssignment.getInt("assignment_rev") : null,
      assignment_ack_rev: device ? device.getInt("assignment_ack_rev") : null,
      // The duel flag is historical; only the current server ACK and matching boot/assignment are proof.
      assignment_confirmed: !!(device && assignment && device.getString("boot_id") === p.boot_id &&
        device.getInt("assignment_ack_rev") === duel.assignment_rev),
      activation_acknowledged: p.acknowledged,
      last_seen_at: device ? device.getString("last_seen_at") : null, blockers };
  });
  return { reason: transportReason ? "TRANSPORT_NOT_READY" :
    configurationBlockers.length || participants.some((p) => p.blockers.length) ? "PARTICIPANTS_NOT_READY" : null,
    transport_reason: transportReason, configuration_blockers: configurationBlockers, participants };
}

function readyReason(app, session, duel, now) {
  return readinessDetails(app, session, duel, now).reason;
}

function refreshReady(app, sessionId) {
  let changed;
  app.runInTransaction((tx) => {
    const session = base.sessionByUuid(tx, sessionId);
    const row = currentDuel(tx, session);
    if (row) {
      const duel = parse(row);
      if (duel.state === "PREPARING" && !readyReason(tx, session, duel, Date.now())) {
        duel.state = "READY"; saveDuel(tx, session, row, duel); changed = session;
      }
    }
    return null;
  });
  if (changed) notify(changed);
}

// Shared by the authenticated transport adapter and the disposable test harness.
function establishEpoch(app, input) {
  if (!quest.isUuid(input.session_id) || !domain.hex(input.gb) ||
      !quest.isUuid(input.instance_id) || !domain.uint(input.last_r, 0xffffffff) ||
      typeof input.owner !== "string" || !input.owner) fail(422, "INVALID_EPOCH");
  let result;
  app.runInTransaction((tx) => {
    const now = Date.now();
    const session = base.sessionByUuid(tx, input.session_id);
    checkSession(session);
    const championship = parse(session, "race_json");
    let row = find(tx, "quest_race_ingress", "session_uuid = {:s} && gb = {:gb}",
      { s: input.session_id, gb: input.gb });
    let ingress = row ? parse(row) : null;
    const otherLease = new DynamicModel({ valid: 0 });
    tx.db().newQuery("SELECT EXISTS(SELECT 1 FROM quest_race_ingress" +
      " WHERE session_uuid = {:s} AND gb != {:gb}" +
      " AND json_extract(data_json, '$.lease_until') > {:now}) AS valid")
      .bind({ s: input.session_id, gb: input.gb, now }).one(otherLease);
    const decision = domain.epochDecision({ existing: ingress,
      otherLeaseValid: otherLease.valid === 1,
      current: championship.gb ? parse(ingressRow(tx, input.session_id, championship.gb)) : null,
      currentGb: championship.gb || null, activeDuel: !!session.getString("active_duel_id"), input, now });
    if (decision === "resume") {
      result = ingress;
      return null;
    }
    if (decision === "rearm") {
      // Ownership only: transport and clock must be re-proven by fresh health and probe.
      ingress.rearm = { at: now, prior_lease_until: ingress.lease_until,
        count: ((ingress.rearm && ingress.rearm.count) || 0) + 1 };
      ingress.lease_until = now + domain.LEASE_TTL_MS;
      ingress.compatible = false; ingress.calibration = null; ingress.probe = null; ingress.health_at = 0;
      row.set("data_json", JSON.stringify(ingress)); tx.save(row);
      bump(tx, session);
      result = ingress;
      return null;
    }
    ingress = { gb: input.gb, owner: input.owner, instance_id: input.instance_id,
      last_r: input.last_r, high_r: input.last_r, last_ms: 0, health_at: 0,
      lease_until: now + domain.LEASE_TTL_MS, compatible: false, lost: 0, calibration: null, gap_since: null,
      activation_compatible: input.activation_compatible === true, ordered_rx: input.ordered_rx === true };
    row = dataRow(tx, "quest_race_ingress", input.session_id, ingress);
    row.set("gb", input.gb);
    tx.save(row);
    championship.gb = input.gb;
    session.set("race_json", JSON.stringify(championship));
    bump(tx, session);
    result = ingress;
    return null;
  });
  return result;
}

function owned(app, input, now) {
  if (!input || !quest.isUuid(input.session_id) || !domain.hex(input.gb) ||
      !quest.isUuid(input.instance_id) || typeof input.owner !== "string" || !input.owner) {
    fail(422, "INVALID_EPOCH");
  }
  const row = ingressRow(app, input.session_id, input.gb), data = parse(row);
  if (data.owner !== input.owner || data.instance_id !== input.instance_id || data.lease_until <= now) {
    fail(409, "BRIDGE_LEASE_CONFLICT");
  }
  return { row, data };
}

function beginProbe(app, input) {
  expireDueDuels(app, Date.now());
  let probe;
  app.runInTransaction((tx) => {
    const { row, data } = owned(tx, input, Date.now());
    probe = { id: base.randomUuid(), t0: Date.now() };
    data.probe = probe;
    row.set("data_json", JSON.stringify(data)); tx.save(row);
    return null;
  });
  return probe;
}

function acceptClock(app, input, reply) {
  if (!quest.exactKeys(reply, ["v", "t", "id", "gb", "ms"]) || reply.v !== 2 ||
      reply.t !== "CLOCK_REPLY" || reply.gb !== input.gb || !domain.uint(reply.ms, 0xffffffff)) fail(422, "INVALID_CLOCK");
  expireDueDuels(app, Date.now());
  app.runInTransaction((tx) => {
    const now = Date.now(), { row, data } = owned(tx, input, now);
    if (!data.probe || data.probe.id !== reply.id || now < data.probe.t0 ||
        reply.ms < data.last_ms || reply.ms < (data.status_ms || 0) ||
        now - data.probe.t0 > 100) fail(503, "CLOCK_UNQUALIFIED");
    data.calibration = { lower: data.probe.t0 - reply.ms, upper: now - reply.ms, at: now };
    data.probe = null;
    row.set("data_json", JSON.stringify(data)); tx.save(row);
    return null;
  });
  refreshReady(app, input.session_id);
}

function recordHealth(app, input, status) {
  if (!quest.exactKeys(status, ["v", "t", "gb", "last_r", "ms", "lost", "compatible"]) ||
      status.v !== 2 || status.t !== "RACE_RX_STATUS" || status.gb !== input.gb ||
      !domain.uint(status.last_r, 0xffffffff) || !domain.uint(status.ms, 0xffffffff) ||
      !domain.uint(status.lost, 0xffffffff) || typeof status.compatible !== "boolean") fail(422, "INVALID_HEALTH");
  expireDueDuels(app, Date.now());
  app.runInTransaction((tx) => {
    const now = Date.now(), { row, data } = owned(tx, input, now);
    if (status.last_r < data.high_r || status.ms < data.last_ms || status.ms < (data.status_ms || 0) ||
        status.lost < data.lost) fail(409, "NON_MONOTONE_HEALTH");
    if (status.last_r > data.last_r && data.gap_since === null) data.gap_since = now;
    if (status.last_r === data.last_r) data.gap_since = null;
    data.high_r = status.last_r; data.health_at = now; data.lease_until = now + domain.LEASE_TTL_MS;
    data.compatible = status.compatible; data.lost = status.lost;
    data.status_ms = status.ms;
    row.set("data_json", JSON.stringify(data)); tx.save(row);
    return null;
  });
  expireDueDuels(app, Date.now());
  refreshReady(app, input.session_id);
}

function acknowledgeActivation(app, frame, transport) {
  if (!quest.exactKeys(frame, ["v", "t", "s", "h", "b", "q", "id", "n"]) ||
      frame.v !== 2 || frame.t !== "RACE_ACK" || !quest.isUuid(frame.s) ||
      !quest.isUuid(frame.id) || !domain.hex(frame.h) || !domain.hex(frame.b) ||
      !domain.uint(frame.q, 0xffffffff) || !frame.q || !domain.uint(frame.n, 0x7fffffff) || !frame.n) fail(422, "INVALID_EVENT");
  expireDueDuels(app, Date.now());
  let result, changed;
  app.runInTransaction((tx) => {
    const replay = base.eventReplay(tx, frame);
    if (replay) {
      result = { ...replay, commands: replay.commands.map((command) =>
        base.enqueueCommand(tx, frame.s, command, frame.h)) };
      return null;
    }
    const session = base.sessionByUuid(tx, frame.s);
    checkSession(session);
    if (transport) {
      const ingress = parse(ingressRow(tx, frame.s, transport.gb));
      if (parse(session, "race_json").gb !== transport.gb || ingress.owner !== transport.owner ||
          ingress.lease_until <= Date.now()) fail(409, "BRIDGE_LEASE_CONFLICT");
    }
    let accepted = false;
    for (const row of rows(tx, "quest_duels", frame.s)) {
      const duel = parse(row);
      const device = base.deviceFor(tx, frame.s, frame.h);
      if (!device || device.getString("boot_id") !== frame.b) continue;
      if (["PREPARING", "READY"].includes(duel.state)) {
        const p = duel.participants.find((p) => p.hardware_id === frame.h &&
          p.boot_id === frame.b && p.command_id === frame.id && p.n === frame.n);
        if (p) {
          accepted = true;
          if (!p.acknowledged) {
            p.acknowledged = true;
            p.assignment_confirmed = device.getInt("assignment_ack_rev") === duel.assignment_rev;
            if (!readyReason(tx, session, duel, Date.now())) duel.state = "READY";
            saveDuel(tx, session, row, duel); changed = session;
          }
        }
      } else if (duel.state === "FINISHED") {
        const idle = (duel.idle || []).find((p) => p.to === frame.h && p.id === frame.id && p.n === frame.n);
        if (idle) {
          idle.acknowledged = true; accepted = true;
          row.set("data_json", JSON.stringify(duel)); tx.save(row);
        }
      }
    }
    if (accepted) base.markBusinessAck(tx, frame.id);
    result = { accepted, commands: [quest.makeEventAck(frame, accepted)] };
    base.createEvent(tx, frame, result);
    result = { ...result, commands: result.commands.map((command) =>
      base.enqueueCommand(tx, frame.s, command, frame.h)) };
    return null;
  });
  if (changed) notify(changed);
  return result;
}

function bridgeControl(e, action) {
  return base.run(e, () => {
    const user = base.actor(e, "quest_bridge"), input = base.body(e);
    const extra = action === "epoch" ? ["last_r", "caps"] : action === "clock" ? ["reply"] :
      action === "health" ? ["status"] : action === "events" ? ["lines"] :
      action === "gap" ? ["gap"] : [];
    if (!quest.exactKeys(input, ["session_id", "gb", "instance_id"].concat(extra))) fail(422, "INVALID_EPOCH");
    const connection = { session_id: input.session_id, gb: input.gb, instance_id: input.instance_id, owner: user.id };
    if (action === "cursor") {
      const { data } = owned($app, connection, Date.now());
      return e.json(200, { cursor: data.last_r });
    }
    if (action === "events") {
      try {
        return e.json(200, processOrdered($app, connection, input.lines));
      } catch (error) {
        if (["RX_CONFLICT", "RX_TIME_REVERSED", "EVENT_CONFLICT"].includes(error.code)) {
          recordTransportIncident($app, connection, error.code);
        }
        throw error;
      }
    }
    if (action === "gap") {
      const gap = input.gap;
      if (!quest.exactKeys(gap, ["v", "t", "gb", "r", "reason"]) || gap.v !== 2 ||
          gap.t !== "RX_GAP" || gap.gb !== input.gb || !domain.uint(gap.r, 0xffffffff) ||
          !gap.r || !["INVALID", "DROPPED"].includes(gap.reason)) fail(422, "INVALID_GAP");
      recordTransportIncident($app, connection, gap.reason, gap.r);
      return e.json(200, { incident: true });
    }
    if (action === "epoch") {
      const caps = input.caps;
      if (!quest.exactKeys(caps, ["v", "t", "b", "race", "ordered_rx"]) || caps.v !== 2 ||
          caps.t !== "GATEWAY_CAPS" || caps.b !== input.gb || caps.race !== 2 ||
          typeof caps.ordered_rx !== "boolean") fail(422, "INVALID_CAPABILITIES");
      const ingress = establishEpoch($app, { ...connection, last_r: input.last_r,
        activation_compatible: true, ordered_rx: caps.ordered_rx });
      if (ingress.ordered_rx !== caps.ordered_rx || !ingress.activation_compatible) fail(409, "CAPABILITIES_CHANGED");
      return e.json(200, { last_r: ingress.last_r });
    }
    if (action === "probe") return e.json(200, { id: beginProbe($app, connection).id });
    if (action === "clock") acceptClock($app, connection, input.reply);
    else {
      const status = input.status;
      if (!quest.exactKeys(status, ["v", "t", "gb", "last_r", "ms", "lost"])) fail(422, "INVALID_HEALTH");
      const { data } = owned($app, connection, Date.now());
      recordHealth($app, connection, { ...status, compatible: data.ordered_rx === true });
    }
    return e.json(200, {});
  });
}

function recordTransportIncident(app, connection, reason, rank) {
  app.runInTransaction((tx) => {
    const now = Date.now(), { row, data } = owned(tx, connection, now);
    data.lost = Math.max(1, data.lost);
    data.incident = { reason, r: rank || null, at: now };
    row.set("data_json", JSON.stringify(data)); tx.save(row);
    const session = base.sessionByUuid(tx, connection.session_id);
    const duelRow = currentDuel(tx, session);
    if (duelRow && parse(duelRow).state === "RUNNING") {
      saveDuel(tx, session, duelRow, domain.finish(parse(duelRow), now, "TRANSPORT_INCIDENT", false));
    }
    return null;
  });
  notify(base.sessionByUuid(app, connection.session_id));
}

function processOrdered(app, input, lines) {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 16) fail(422, "INVALID_BATCH");
  lines.forEach(domain.validateEnvelope);
  if (lines.some((l, i) => l.gb !== input.gb || l.frame.s !== input.session_id ||
      (i > 0 && l.r !== lines[i - 1].r + 1))) fail(409, "RX_GAP");
  const received = Date.now();
  // Persist the observation, not the missing gesture; the rejected batch stays atomic.
  app.runInTransaction((tx) => {
    const { row, data } = owned(tx, input, received);
    if (lines[0].r > data.last_r + 1) {
      data.high_r = Math.max(data.high_r, lines[lines.length - 1].r);
      if (data.gap_since === null) data.gap_since = received;
      row.set("data_json", JSON.stringify(data)); tx.save(row);
    }
    return null;
  });
  let result, changed;
  app.runInTransaction((tx) => {
    const session = base.sessionByUuid(tx, input.session_id);
    const { row: ir, data: ingress } = owned(tx, input, received);
    const output = [];
    for (const line of lines) {
      const prior = find(tx, "quest_race_receipts", "session_uuid = {:s} && gb = {:gb} && r = {:r}",
        { s: input.session_id, gb: input.gb, r: line.r });
      if (line.r <= ingress.last_r) {
        if (!prior || prior.getString("payload_hash") !== hash(line)) fail(409, "RX_CONFLICT");
        output.push(JSON.parse(prior.getString("result_json")));
        continue;
      }
      if (line.r !== ingress.last_r + 1) fail(409, "RX_GAP");
      if (line.ms < ingress.last_ms) fail(409, "RX_TIME_REVERSED");
      const frame = line.frame;
      const replay = base.eventReplay(tx, frame);
      let disposition;
      if (replay) disposition = replay;
      else {
        if (expireInTransaction(tx, session, received)) changed = session;
        const row = currentDuel(tx, session);
        if (!session.getBool("active") || session.getString("phase") !== "SEQUENCE" ||
            !row || parse(row).gb !== input.gb) disposition = { disposition: "OUTSIDE_DUEL", before: null, after: null };
        else {
          const duel = parse(row);
          const bounds = clockBounds(ingress, line.ms, received);
          const reason = healthReason(tx, ingress, received);
          const evaluated = domain.progress(duel, frame, {
            ...bounds, clock_valid: bounds.clock_valid && !reason,
            now: received, ms: line.ms,
          });
          disposition = { disposition: evaluated.disposition, before: evaluated.before, after: evaluated.after };
          if (evaluated.duel !== duel) {
            saveDuel(tx, session, row, evaluated.duel); changed = session;
          }
        }
        disposition.received_at = new Date(received).toISOString();
        base.createEvent(tx, frame, disposition);
      }
      const receipt = base.record(tx, "quest_race_receipts");
      receipt.set("session_uuid", input.session_id); receipt.set("gb", input.gb); receipt.set("r", line.r);
      receipt.set("payload_hash", hash(line)); receipt.set("event_key", quest.eventKey(frame));
      receipt.set("envelope_json", JSON.stringify(line));
      receipt.set("received_at", new Date(received).toISOString());
      receipt.set("result_json", JSON.stringify(disposition)); tx.save(receipt);
      ingress.last_r = line.r; ingress.last_ms = line.ms;
      ingress.high_r = Math.max(ingress.high_r, line.r);
      if (ingress.last_r === ingress.high_r) ingress.gap_since = null;
      output.push(disposition);
    }
    ir.set("data_json", JSON.stringify(ingress)); tx.save(ir);
    result = { cursor: ingress.last_r, results: output };
    return null;
  });
  if (changed) notify(changed);
  return result;
}

function snapshotInTransaction(app, session, privateView) {
  if (!championshipOpen(session)) return null;
  const id = session.getString("session_uuid"), now = Date.now();
  const allDuels = rows(app, "quest_duels", id).map((r) => parse(r));
  const active = allDuels.find((d) => d.id === session.getString("active_duel_id"));
  const selected = active || allDuels.slice().sort((a, b) => b.prepared_at - a.prepared_at || b.id.localeCompare(a.id))[0];
  const championship = parse(session, "race_json");
  const ingress = championship.gb ? parse(ingressRow(app, id, championship.gb)) : null;
  const gatewayMs = ingress && ingress.calibration ? now - ingress.calibration.upper : null;
  const table = rows(app, "quest_race_standings", id).map((r) => parse(r)).sort((a, b) => a.rank - b.rank);
  const fixtures = rows(app, "quest_race_fixtures", id, "+ordinal", 10);
  const finished = fixtures.length > 0 && table.length > 0 &&
    fixtures.every((r) => r.getString("result_duel_id")) && table.every((t) => t.played === 2);
  const result = {
    contract: 2, snapshot_revision: session.getInt("championship_rev"), server_now: new Date(now).toISOString(),
    championship_state: finished ? "FINISHED" : "IN_PROGRESS",
    calendar: fixtures.map((r) => ({
      fixture_id: r.id, ordinal: r.getInt("ordinal"), team_a: r.getString("team_a"),
      team_b: r.getString("team_b"), result_duel_id: r.getString("result_duel_id") || null,
      status: r.getString("result_duel_id") ? "FINISHED" : active && active.fixture_id === r.id ? active.state : "SCHEDULED",
    })),
    duel: domain.publicDuel(selected, now, gatewayMs), standings: table,
  };
  if (result.duel) {
    const teams = rows(app, "quest_teams", id, "+team_id", 10);
    for (const lane of result.duel.lanes) {
      const team = teams.find((t) => t.getString("team_id") === lane.team_id);
      lane.color = team.getString("color");
      lane.team_name = `Equipe ${quest.colorName(lane.color)}`;
      lane.team_shape = quest.teamShape(lane.team_id);
    }
  }
  if (privateView) {
    const details = active ? readinessDetails(app, session, active, now) : null;
    // Same transport precondition as prepare(), so the Admin explains a refusal before it happens.
    const prepareTransport = !ingress ? "NO_EPOCH" : now >= ingress.lease_until ? "LEASE_EXPIRED" :
      healthReason(app, ingress, now, true) || (ingress.high_r !== ingress.last_r ? "RX_PENDING" : null);
    result.private = { duels: allDuels, ingress,
      watchdog_last_tick: clockRow(app).getFloat("last_tick"),
      readiness: details ? details.reason : null, readiness_details: details,
      prepare_transport: prepareTransport,
      preparation_timed_out: !!active && active.state === "PREPARING" && now - active.prepared_at >= 30000 };
  }
  return result;
}

function snapshot(app, session, privateView) {
  let result;
  app.runInTransaction((tx) => {
    result = snapshotInTransaction(tx, base.sessionByUuid(tx, session.getString("session_uuid")), privateView);
    return null;
  });
  return result;
}

function qualifyFirmware(e) {
  return base.run(e, () => {
    const user = base.actor(e, "quest_admin"), input = base.body(e), key = base.idempotencyKey(e);
    if (!quest.exactKeys(input, ["session_id", "expected_phase_rev", "expected_championship_rev",
      "expected_duel_rev", "duel_id", "allowlist", "reason", "confirmed"]) ||
      !quest.isUuid(input.session_id) || !domain.uint(input.expected_phase_rev, 0x7fffffff) ||
      !domain.uint(input.expected_championship_rev, 0x7fffffff) ||
      !domain.uint(input.expected_duel_rev, 0x7fffffff) ||
      !(input.duel_id === null || domain.hex(input.duel_id)) || !validFirmwareAllowlist(input.allowlist) ||
      input.confirmed !== true || typeof input.reason !== "string" ||
      input.reason.trim().length < 8 || input.reason.trim().length > 240) fail(400, "BAD_REQUEST");
    let response, changed;
    $app.runInTransaction((tx) => {
      const requestHash = hash({ actor: user.id, ...input });
      const prior = base.priorOperation(tx, key, requestHash);
      if (prior) { response = prior; return null; }
      const session = base.sessionByUuid(tx, input.session_id);
      base.checkPhase(session, input.expected_phase_rev);
      const row = currentDuel(tx, session), duel = row ? parse(row) : null;
      if (session.getInt("championship_rev") !== input.expected_championship_rev ||
        (duel ? duel.id : null) !== input.duel_id || (duel ? duel.rev : 0) !== input.expected_duel_rev) {
        fail(409, "STALE_REVISION");
      }
      if (!qualificationEditable(session, duel)) fail(409, "QUALIFICATION_LOCKED");
      const settings = firmwareSettings(session);
      if (!settings.valid) fail(422, "INVALID_FIRMWARE_CONFIG");
      const observed = observedFirmware(tx, session);
      if (input.allowlist.some((fw) => !observed.some((group) => group.firmware === fw))) {
        fail(422, "FIRMWARE_NOT_OBSERVED");
      }
      require(`${__hooks}/quest_firmware.js`).assertProfileCompatible(tx, settings.config, input.allowlist);
      session.set("config", { ...settings.config, race_firmware_allowlist: input.allowlist });
      bump(tx, session);
      response = { session_id: input.session_id, phase: session.getString("phase"),
        phase_rev: session.getInt("phase_rev"), championship_rev: session.getInt("championship_rev"),
        duel_id: duel ? duel.id : null,
        qualification: { previous_allowlist: settings.allowlist, allowlist: input.allowlist,
          reason: input.reason.trim(), confirmed_at: new Date().toISOString(),
          observed: observed.filter((group) => input.allowlist.includes(group.firmware)) } };
      const op = base.newOperation(tx, key, input.session_id, user.id, "race_qualify_firmware", requestHash);
      op.set("result_json", JSON.stringify(response)); tx.save(op); changed = session;
      return null;
    });
    if (changed) notify(changed);
    return e.json(200, response);
  });
}

function adminMutation(e, championshipRoute) {
  return base.run(e, () => {
    const user = base.actor(e, "quest_admin"), input = base.body(e), key = base.idempotencyKey(e);
    const keys = championshipRoute ? ["session_id", "expected_phase_rev", "action",
      ...(["close_word", "enter_championship"].includes(input.action) ? ["reason", "confirmed"] : [])] :
      ["session_id", "expected_phase_rev", "expected_championship_rev", "expected_duel_rev", "action",
        ...(input.action === "prepare" || input.action === "replay" ? ["fixture_id"] : ["duel_id"]),
        ...(input.action === "cancel" ? ["reason", "confirmed"] : [])];
    if (!quest.exactKeys(input, keys) || !quest.isUuid(input.session_id) ||
        !domain.uint(input.expected_phase_rev, 0x7fffffff) ||
        (!championshipRoute && (!domain.uint(input.expected_championship_rev, 0x7fffffff) ||
          !domain.uint(input.expected_duel_rev, 0x7fffffff)))) fail(400, "BAD_REQUEST");
    expireDueDuels($app, Date.now());
    let response, changed;
    $app.runInTransaction((tx) => {
      const requestHash = hash({ actor: user.id, ...input });
      const prior = base.priorOperation(tx, key, requestHash);
      if (prior) { response = prior; return null; }
      const session = base.sessionByUuid(tx, input.session_id);
      base.checkPhase(session, input.expected_phase_rev);
      if (championshipRoute) {
        if (input.action === "close_word" || input.action === "enter_championship") {
          if (input.confirmed !== true || typeof input.reason !== "string" ||
              input.reason.trim().length < 8 || input.reason.length > 240) fail(400, "BAD_REQUEST");
          const details = input.action === "close_word" ?
            { word_closure: closeWord(tx, session, user, input.reason.trim()) } :
            { championship_entry: enterChampionship(tx, session, user, input.reason.trim()) };
          response = { session_id: input.session_id, phase: session.getString("phase"),
            phase_rev: session.getInt("phase_rev"), championship_rev: session.getInt("championship_rev"),
            duel_id: null, ...details };
        } else if (input.action === "open") {
          open(tx, session);
        } else fail(400, "BAD_REQUEST");
      } else {
        checkSession(session);
        if (!championshipOpen(session)) fail(409, "INVALID_PHASE");
        if (session.getInt("championship_rev") !== input.expected_championship_rev) fail(409, "STALE_REVISION");
        if (input.action === "prepare" || input.action === "replay") {
          if (input.expected_duel_rev !== 0) fail(409, "STALE_REVISION");
          const attempts = rows(tx, "quest_duels", input.session_id)
            .filter((r) => r.getString("fixture_id") === input.fixture_id);
          if ((input.action === "prepare" && attempts.length) ||
              (input.action === "replay" && !attempts.length)) fail(409, "INVALID_PHASE");
          prepare(tx, session, input.fixture_id, Date.now());
        } else {
          const row = duelRow(tx, input.session_id, input.duel_id), duel = parse(row);
          if (duel.rev !== input.expected_duel_rev) fail(409, "STALE_REVISION");
          if (duel.state === "FINISHED") fail(409, "RESULT_IMMUTABLE");
          if (input.action === "start") {
            if (duel.state !== "READY" || readyReason(tx, session, duel, Date.now())) fail(503, "RACE_NOT_READY");
            duel.state = "RUNNING"; duel.started_at = Date.now(); duel.deadline_at = duel.started_at + 90000;
            saveDuel(tx, session, row, duel);
          } else if (input.action === "cancel") {
            if (input.confirmed !== true || typeof input.reason !== "string" ||
                input.reason.trim().length < 8 || input.reason.length > 240) fail(400, "BAD_REQUEST");
            const cancelled = domain.finish(duel, Date.now(), "ADMIN_CANCELLED", false);
            cancelled.audit_reason = input.reason.trim();
            cancelled.cancelled_by = user.id;
            saveDuel(tx, session, row, cancelled);
          } else fail(400, "BAD_REQUEST");
        }
      }
      response = response || { session_id: input.session_id, phase: session.getString("phase"),
        phase_rev: session.getInt("phase_rev"), championship_rev: session.getInt("championship_rev"),
        duel_id: session.getString("active_duel_id") || null };
      const op = base.newOperation(tx, key, input.session_id, user.id, `race_${input.action}`, requestHash);
      op.set("result_json", JSON.stringify(response)); tx.save(op); changed = session;
      return null;
    });
    if (changed) notify(changed);
    return e.json(200, response);
  });
}

function archive(app, session) {
  const row = currentDuel(app, session);
  if (row) saveDuel(app, session, row, domain.finish(parse(row), Date.now(), "SESSION_END", false));
}

function participantBootChanged(app, session, hardwareId, bootId) {
  const row = currentDuel(app, session);
  if (!row) return false;
  const duel = parse(row);
  if (!duel.participants.some((p) => p.hardware_id === hardwareId && p.boot_id !== bootId)) return false;
  saveDuel(app, session, row, domain.finish(duel, Date.now(), "PARTICIPANT_REBOOT", false));
  return true;
}

function hasParticipant(app, session, hardwareId) {
  const row = currentDuel(app, session);
  return !!row && parse(row).participants.some((p) => p.hardware_id === hardwareId);
}

function pendingActivationIntents(app, sessionId) {
  let intents;
  app.runInTransaction((tx) => {
    intents = [];
    for (const row of rows(tx, "quest_duels", sessionId)) {
      const duel = parse(row);
      if (duel.state === "FINISHED") {
        for (const idle of duel.idle || []) {
          if (!idle.acknowledged) {
            const { acknowledged, ...frame } = idle;
            intents.push(frame);
          }
        }
      } else {
        for (const p of duel.participants) if (!p.acknowledged) intents.push(domain.activationFrame(duel, p, true));
      }
    }
    return null;
  });
  return intents;
}

module.exports = {
  snapshot, firmwareSnapshot, qualifyFirmware, adminMutation, tick, expireDueDuels, archive,
  participantBootChanged, hasParticipant, pendingActivationIntents,
  establishEpoch, beginProbe, acceptClock, recordHealth, acknowledgeActivation, processOrdered, bridgeControl,
  internal: { parse, currentDuel, bump, notify, validFirmwareAllowlist, firmwareSettings, cancelPhaseCommands },
};
