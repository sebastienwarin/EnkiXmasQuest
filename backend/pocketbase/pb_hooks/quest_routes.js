const quest = require(`${__hooks}/quest_domain.js`);

const ONLINE_WINDOW_MS = 15000;
const TEAM_CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000;
const WORD_ATTEMPT_WINDOW_MS = 60 * 1000;
const WORD_ATTEMPT_LIMIT = 5;

function randomUuid() {
  const hex = $security.sha256(`${$security.randomString(64)}:${Date.now()}`).slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = (8 | (parseInt(hex[16], 16) & 3)).toString(16);
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

function questError(status, code) {
  return new quest.QuestError(status, code);
}

function sendError(e, error) {
  if (error instanceof quest.QuestError) {
    return e.json(error.status, error.detail ? { error: error.code, detail: error.detail } : { error: error.code });
  }
  console.error("Unhandled quest route error:", error);
  throw error;
}

function run(e, handler) {
  try {
    return handler();
  } catch (error) {
    return sendError(e, error);
  }
}

function commandJson(e, value) {
  // Go JSON conversion can reorder frame keys and break byte-based transport deduplication.
  return e.blob(200, "application/json", toBytes(JSON.stringify(value)));
}

function body(e) {
  const raw = toString(e.request.body);
  if (!raw || raw.length > 4096) {
    throw questError(400, "BAD_REQUEST");
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw questError(400, "BAD_REQUEST");
    }
    throw error;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw questError(400, "BAD_REQUEST");
  }
  return value;
}

function actor(e, role) {
  if (!e.auth || e.auth.getString("role") !== role) {
    throw questError(e.auth ? 403 : 401, e.auth ? "FORBIDDEN" : "UNAUTHENTICATED");
  }
  return e.auth;
}

function idempotencyKey(e) {
  const value = e.request.header.get("Idempotency-Key");
  if (!quest.isUuid(value)) {
    throw questError(400, "BAD_REQUEST");
  }
  return value;
}

function teamCapability(e) {
  const authorization = e.request.header.get("Authorization");
  const match = typeof authorization === "string" && authorization.match(/^Bearer ([A-Za-z0-9]+)$/);
  if (!match) {
    throw questError(401, "UNAUTHENTICATED");
  }
  const capability = first($app, "quest_team_capabilities", "token_hash = {:hash}",
    { hash: $security.sha256(match[1]) });
  if (!capability || Date.parse(capability.getString("expires_at")) <= Date.now()) {
    throw questError(401, "UNAUTHENTICATED");
  }
  return capability;
}

function teamById(app, sessionUuid, teamId) {
  const team = first(app, "quest_teams",
    "session_uuid = {:session} && team_id = {:team}",
    { session: sessionUuid, team: teamId });
  if (!team) {
    throw questError(404, "NOT_FOUND");
  }
  return team;
}

function teamRanks(app, sessionUuid) {
  const teams = all(app, "quest_teams", "session_uuid = {:session}",
    { session: sessionUuid }, "+team_id", 10);
  return quest.rankTeams(teams.map((team) => ({
    team_id: team.getString("team_id"),
    word_validated: team.getString("state") === "WORD_VALIDATED",
    word_completed_at: team.getString("word_completed_at"),
  })));
}

function publicTeam(team, rank) {
  const teamId = team.getString("team_id");
  const color = team.getString("color");
  return {
    team_id: teamId,
    team_name: quest.colorName(color) ? `Équipe ${quest.colorName(color)}` : `Équipe ${teamId}`,
    team_shape: quest.teamShape(teamId),
    color,
    members: team.getInt("active_count"),
    progress: team.getInt("progress"),
    state: team.getString("state"),
    word_validated: team.getString("state") === "WORD_VALIDATED",
    rank: rank || null,
  };
}

function record(app, collectionName) {
  return new Record(app.findCollectionByNameOrId(collectionName));
}

function first(app, collection, filter, params) {
  const records = app.findRecordsByFilter(collection, filter, "", 1, 0, params || {});
  return records.length ? records[0] : null;
}

function all(app, collection, filter, params, sort, limit) {
  return app.findRecordsByFilter(collection, filter, sort || "", limit || 100, 0, params || {});
}

function sessionByUuid(app, uuid) {
  const session = first(app, "quest_sessions", "session_uuid = {:uuid}", { uuid });
  if (!session) {
    throw questError(404, "NOT_FOUND");
  }
  return session;
}

function activeSession(app) {
  return first(app, "quest_sessions", "active = true", {});
}

function lifecycle(session) {
  return JSON.parse(session.getString("lifecycle_json") || "{}");
}

function finishEnding() {
  let finished;
  $app.runInTransaction((tx) => {
    const session = activeSession(tx);
    if (!session || session.getString("phase") !== "ENDING") return null;
    const state = lifecycle(session);
    if (state.targets.some((id) => !state.acknowledged.includes(id)) &&
        Date.now() < Date.parse(state.deadline)) return null;
    state.completed_at = new Date().toISOString();
    state.missing = state.targets.filter((id) => !state.acknowledged.includes(id));
    if (!state.missing.length) markBusinessAck(tx, state.end_id);
    session.set("lifecycle_json", JSON.stringify(state));
    session.set("phase", "ARCHIVED");
    session.set("active", false);
    session.set("phase_rev", session.getInt("phase_rev") + 1);
    tx.save(session);
    finished = { session: session.getString("session_uuid"), revision: session.getInt("phase_rev") };
    return null;
  });
  if (finished) publishPublic(finished.session, finished.revision, "session-archived");
}

function bridgeSession(app) {
  const active = activeSession(app);
  if (active) return active;
  const rows = arrayOf(new Record);
  app.recordQuery("quest_sessions").orderBy("quest_sessions.rowid DESC").limit(1).all(rows);
  return rows[0];
}

function requestSessionEnd(app, session) {
  let state = lifecycle(session);
  if (!state.end_id) {
    state = { end_id: randomUuid(), targets: [], acknowledged: [], legacy: true };
    session.set("lifecycle_json", JSON.stringify(state));
    app.save(session);
  }
  const previous = first(app, "quest_command_outbox", "operation_id = {:id}", { id: state.end_id });
  // Coalesce recovery requests from an entire fleet into one bounded broadcast batch.
  if (previous && Date.now() - Date.parse(previous.getString("last_offered_at")) < 5000) return;
  const command = enqueueCommand(app, session.getString("session_uuid"), {
    v: 1, t: "SESSION_END", id: state.end_id, s: session.getString("session_uuid"), to: "*",
  }, "");
  const row = first(app, "quest_command_outbox", "usb_id = {:id}", { id: command.id });
  row.set("transport_status", "pending");
  row.set("offer_count", 0);
  row.set("transport_attempt", 0);
  row.set("last_error", "");
  row.set("delivery_requested", true);
  app.save(row);
}

function checkPhase(session, expected) {
  if (session.getInt("phase_rev") !== expected) {
    throw questError(409, "STALE_REVISION");
  }
}

function sessionConfig(session) {
  const config = JSON.parse(session.getString("config") || "null");
  // PocketBase leaves this optional JSON field null in historical records.
  if (config === null) return {};
  if (typeof config !== "object" || Array.isArray(config)) {
    throw questError(422, "INVALID_SESSION_CONFIG");
  }
  return config;
}

function startChapter(session) {
  const config = sessionConfig(session);
  if (Object.prototype.hasOwnProperty.call(config, "start_chapter")) {
    if (!["CHALLENGE_1", "CHALLENGE_2", "FINAL"].includes(config.start_chapter)) {
      throw questError(422, "INVALID_SESSION_CONFIG");
    }
    return config.start_chapter;
  }
  return session.getString("started_at") ? "CHALLENGE_1" : null;
}

function chooseStartChapter(session, chapter) {
  const config = sessionConfig(session);
  if (Object.prototype.hasOwnProperty.call(config, "start_chapter")) {
    throw questError(409, "START_CHAPTER_ALREADY_SET");
  }
  session.set("config", { ...config, start_chapter: chapter });
}

function directStartReady(app, session, rosterError) {
  const id = session.getString("session_uuid");
  if (!session.getBool("active") || session.getString("phase") !== "ASSIGNMENT" ||
      session.getBool("registration_open") || session.getString("started_at") ||
      session.getString("race_json") || session.getString("active_duel_id") ||
      session.getString("final_json") ||
      first(app, "quest_race_fixtures", "session_uuid = {:s}", { s: id }) ||
      first(app, "quest_duels", "session_uuid = {:s}", { s: id }) ||
      first(app, "quest_operations",
        "session_uuid = {:s} && (action = 'start_game' || action = 'force_start_game')", { s: id })) {
    throw questError(409, "INVALID_PHASE");
  }
  if (session.getInt("assignment_rev") < 1) throw questError(409, "ASSIGNMENTS_UNAVAILABLE");
  if (Object.prototype.hasOwnProperty.call(sessionConfig(session), "start_chapter")) {
    throw questError(409, "START_CHAPTER_ALREADY_SET");
  }
  const teams = all(app, "quest_teams", "session_uuid = {:s}", { s: id }, "+team_id", 11);
  if (!teams.length || teams.length > 10) throw questError(409, rosterError);
  if (teams.some((team) => team.getString("state") !== "ASSIGNED" || team.getString("word_completed_at"))) {
    throw questError(409, "INVALID_PHASE");
  }
  const retained = all(app, "quest_devices",
    "session_uuid = {:s} && enrolled = true && retained = true", { s: id }, "+hardware_id", 71);
  const retainedIds = JSON.parse(session.getString("retained_ids") || "[]");
  const assignments = all(app, "quest_assignments", "session_uuid = {:s} && active = true",
    { s: id }, "+hardware_id", 71);
  const ids = retained.map((device) => device.getString("hardware_id"));
  const assignedIds = assignments.map((assignment) => assignment.getString("hardware_id"));
  if (!Array.isArray(retainedIds) || ids.length < 4 || ids.length > 70 ||
      new Set(retainedIds).size !== retainedIds.length || retainedIds.length !== ids.length ||
      retainedIds.some((hardware) => !ids.includes(hardware)) ||
      assignments.length !== ids.length || new Set(assignedIds).size !== assignedIds.length ||
      assignments.some((assignment) => assignment.getInt("assignment_rev") !== session.getInt("assignment_rev") ||
        !ids.includes(assignment.getString("hardware_id")))) {
    throw questError(409, rosterError);
  }
  const acknowledged = retained.filter((device) =>
    device.getInt("assignment_ack_rev") === session.getInt("assignment_rev")).length;
  if (!quest.assignmentsReady(retained.length, acknowledged)) {
    throw questError(409, "ASSIGNMENT_ACKS_PENDING");
  }
  return { teams, assignments };
}

function newOperation(app, key, sessionUuid, actorId, action, requestHash) {
  const operation = record(app, "quest_operations");
  operation.set("idempotency_key", key);
  operation.set("session_uuid", sessionUuid);
  operation.set("actor_id", actorId);
  operation.set("action", action);
  operation.set("request_hash", requestHash);
  return operation;
}

function priorOperation(app, key, requestHash) {
  const previous = first(app, "quest_operations", "idempotency_key = {:key}", { key });
  if (!previous) {
    return null;
  }
  if (previous.getString("request_hash") !== requestHash) {
    throw questError(409, "IDEMPOTENCY_CONFLICT");
  }
  return JSON.parse(previous.getString("result_json"));
}

function addOutbox(app, sessionUuid, frame, hardwareId) {
  const outbox = record(app, "quest_command_outbox");
  const usbId = randomUuid();
  outbox.set("operation_id", frame.id || randomUuid());
  outbox.set("usb_id", usbId);
  outbox.set("session_uuid", sessionUuid);
  outbox.set("hardware_id", hardwareId || "");
  outbox.set("command_type", frame.t);
  outbox.set("frame_json", JSON.stringify(frame));
  outbox.set("transport_status", "pending");
  outbox.set("transport_attempt", 0);
  outbox.set("offer_count", 0);
  outbox.set("business_status", "pending");
  outbox.set("last_error", "");
  outbox.set("created_at", new Date().toISOString());
  app.save(outbox);
  return { v: frame.v, t: "HOST_RADIO_TX", id: usbId, frame };
}

function enqueueCommand(app, sessionUuid, frame, hardwareId) {
  const previous = frame.id
    ? first(app, "quest_command_outbox", "operation_id = {:id}", { id: frame.id })
    : first(app, "quest_command_outbox",
      "session_uuid = {:session} && command_type = 'EVENT_ACK' && frame_json = {:frame}",
      { session: sessionUuid, frame: JSON.stringify(frame) });
  if (previous) {
    if (previous.getString("frame_json") !== JSON.stringify(frame)) {
      throw questError(409, "COMMAND_CONFLICT");
    }
    // A duplicate event requests the same response, not a new USB operation.
    if (!["pending", "offered", "queued"].includes(previous.getString("transport_status"))) {
      previous.set("transport_status", "pending");
      previous.set("offer_count", 0);
      previous.set("transport_attempt", 0);
      previous.set("last_error", "");
      previous.set("delivery_requested", true);
      app.save(previous);
    }
    return { v: frame.v, t: "HOST_RADIO_TX", id: previous.getString("usb_id"), frame };
  }
  return addOutbox(app, sessionUuid, frame, hardwareId);
}

function publishPublic(sessionUuid, phaseRev, kind) {
  const message = {
    name: "update",
    data: JSON.stringify({ session_id: sessionUuid, phase_rev: phaseRev, kind }),
  };
  const clients = $app.subscriptionsBroker().clients();
  for (const clientId of Object.keys(clients)) {
    const client = clients[clientId];
    if (!client.isDiscarded() && client.hasSubscription("quest/public")) {
      client.send(message);
    }
  }
}

function createEvent(app, frame, result) {
  const event = record(app, "quest_device_events");
  event.set("event_key", quest.eventKey(frame));
  event.set("session_uuid", frame.s);
  event.set("hardware_id", frame.h);
  event.set("boot_id", frame.b);
  event.set("seq", frame.q);
  event.set("event_type", frame.t);
  event.set("payload", frame);
  event.set("result_json", JSON.stringify(result));
  event.set("payload_hash", $security.sha256(quest.stableStringify(frame)));
  app.save(event);
}

function eventReplay(app, frame) {
  const previous = first(app, "quest_device_events", "event_key = {:key}", { key: quest.eventKey(frame) });
  if (!previous) {
    return null;
  }
  const hash = $security.sha256(quest.stableStringify(frame));
  if (previous.getString("payload_hash") !== hash) {
    throw questError(409, "EVENT_CONFLICT");
  }
  return JSON.parse(previous.getString("result_json"));
}

function deviceFor(app, sessionUuid, hardwareId) {
  return first(app, "quest_devices",
    "session_uuid = {:session} && hardware_id = {:hardware}",
    { session: sessionUuid, hardware: hardwareId });
}

function assignmentFor(app, sessionUuid, hardwareId, revision) {
  return first(app, "quest_assignments",
    "session_uuid = {:session} && hardware_id = {:hardware} && assignment_rev = {:revision} && active = true",
    { session: sessionUuid, hardware: hardwareId, revision });
}

function markBusinessAck(app, operationId) {
  const rows = all(app, "quest_command_outbox", "operation_id = {:id}", { id: operationId }, "", 20);
  for (const row of rows) {
    row.set("business_status", "acknowledged");
    app.save(row);
  }
}

function makeAssignmentFromRecord(assignment, commandId) {
  return quest.makeAssignmentFrame(assignment.getString("session_uuid"),
    assignment.getInt("assignment_rev"), {
      hardware_id: assignment.getString("hardware_id"),
      team_id: assignment.getString("team_id"),
      position: assignment.getInt("position"),
      size: assignment.getInt("size"),
      color: assignment.getString("color"),
      letter: assignment.getString("letter"),
      symbol: assignment.getInt("symbol"),
      direction: assignment.getString("direction"),
    }, commandId);
}

function createSession(e) {
  const user = actor(e, "quest_admin");
  finishEnding();
  const input = body(e);
  const key = idempotencyKey(e);
  const keys = [...(input.channel === undefined ? [] : ["channel"]),
    ...(input.firmware_profile === undefined ? [] : ["firmware_profile"])];
  if (!quest.exactKeys(input, keys) ||
      (input.firmware_profile !== undefined &&
        !require(`${__hooks}/quest_firmware.js`).isProfile(input.firmware_profile))) {
    throw questError(400, "BAD_REQUEST");
  }
  const requestHash = $security.sha256(quest.stableStringify(input));
  if (input.channel !== undefined && (!Number.isInteger(input.channel) || input.channel < 1 || input.channel > 11)) {
    throw questError(400, "BAD_REQUEST");
  }
  const channel = input.channel === undefined ? 1 : input.channel;

  let result;
  $app.runInTransaction((tx) => {
    const previousResult = priorOperation(tx, key, requestHash);
    if (previousResult) {
      result = previousResult;
      return null;
    }
    if (activeSession(tx)) {
      throw questError(409, "ACTIVE_SESSION_EXISTS");
    }
    const sessionUuid = randomUuid();
    const session = record(tx, "quest_sessions");
    session.set("session_uuid", sessionUuid);
    session.set("phase", "REGISTRATION");
    session.set("phase_rev", 0);
    session.set("assignment_rev", 0);
    session.set("channel", channel);
    session.set("registration_open", true);
    session.set("active", true);
    session.set("retained_ids", []);
    session.set("config", { assignment_ack_required: true });
    session.set("created_by", user.id);
    tx.save(session);

    const response = {
      session_id: sessionUuid,
      phase: "REGISTRATION",
      phase_rev: 0,
      assignment_rev: 0,
      channel,
      registration_open: true,
    };
    if (input.firmware_profile !== undefined) {
      response.firmware_application = require(`${__hooks}/quest_firmware.js`)
        .applyAtCreation(tx, session, input.firmware_profile, user, key);
    }
    const operation = newOperation(tx, key, sessionUuid, user.id, "create_session", requestHash);
    operation.set("result_json", JSON.stringify(response));
    tx.save(operation);
    result = response;
    return null;
  });

  publishPublic(result.session_id, result.phase_rev, "session-created");
  return e.json(201, result);
}

function transition(e) {
  const user = actor(e, "quest_admin");
  const input = body(e);
  const key = idempotencyKey(e);
  if (!quest.isUuid(input.session_id) || !Number.isInteger(input.expected_phase_rev) ||
      input.expected_phase_rev < 0 || input.expected_phase_rev > 0x7fffffff ||
      typeof input.action !== "string") {
    throw questError(400, "BAD_REQUEST");
  }
  const allowed = input.action === "close_registration"
    ? ["session_id", "expected_phase_rev", "action", "retained_hardware_ids"]
    : input.action === "archive_session"
      ? ["session_id", "expected_phase_rev", "action", "reason"]
      : input.action === "force_start_game"
        ? ["session_id", "expected_phase_rev", "action", "reason", "confirmed"]
        : input.action === "set_qr_visibility"
          ? ["session_id", "expected_phase_rev", "action", "visible"]
          : ["session_id", "expected_phase_rev", "action"];
  const optionalRetainedIds = input.action === "close_registration" &&
    quest.exactKeys(input, ["session_id", "expected_phase_rev", "action"]);
  if (!quest.exactKeys(input, allowed) && !optionalRetainedIds) {
    throw questError(400, "BAD_REQUEST");
  }
  const requestHash = $security.sha256(quest.stableStringify(input));

  let result;
  $app.runInTransaction((tx) => {
    const previousResult = priorOperation(tx, key, requestHash);
    if (previousResult) {
      result = previousResult;
      return null;
    }
    const session = sessionByUuid(tx, input.session_id);
    checkPhase(session, input.expected_phase_rev);
    if (!session.getBool("active")) {
      throw questError(409, "INVALID_PHASE");
    }
    const phase = session.getString("phase");
    if (phase === "ENDING") throw questError(409, "INVALID_PHASE");
    const sessionUuid = session.getString("session_uuid");
    let commands = [];
    let incident;

    if (input.action === "close_registration") {
      if (phase !== "REGISTRATION" || !session.getBool("registration_open")) {
        throw questError(409, "INVALID_PHASE");
      }
      const devices = all(tx, "quest_devices",
        "session_uuid = {:session} && enrolled = true",
        { session: sessionUuid }, "+hardware_id", 70);
      let retainedIds = devices.map((item) => item.getString("hardware_id"));
      if (input.retained_hardware_ids !== undefined) {
        if (!Array.isArray(input.retained_hardware_ids) ||
            new Set(input.retained_hardware_ids).size !== input.retained_hardware_ids.length ||
            input.retained_hardware_ids.some((id) => typeof id !== "string" ||
              !devices.some((item) => item.getString("hardware_id") === id))) {
          throw questError(400, "BAD_REQUEST");
        }
        retainedIds = input.retained_hardware_ids.slice().sort();
      }
      quest.participantCount(retainedIds.length);
      const retained = new Set(retainedIds);
      for (const device of devices) {
        const keep = retained.has(device.getString("hardware_id"));
        device.set("retained", keep);
        tx.save(device);
      }
      session.set("retained_ids", retainedIds);
      session.set("registration_open", false);
      session.set("phase", "ASSIGNMENT");
      session.set("phase_rev", session.getInt("phase_rev") + 1);
      tx.save(session);
    } else if (input.action === "create_assignments") {
      if (phase !== "ASSIGNMENT" || session.getBool("registration_open")) {
        throw questError(409, "INVALID_PHASE");
      }
      if (all(tx, "quest_assignments", "session_uuid = {:session}",
        { session: sessionUuid }, "", 1).length > 0) {
        throw questError(409, "ASSIGNMENTS_FROZEN");
      }
      const retained = all(tx, "quest_devices",
        "session_uuid = {:session} && enrolled = true && retained = true",
        { session: sessionUuid }, "+hardware_id", 70);
      const plan = quest.makeAssignmentPlan(sessionUuid,
        retained.map((device) => device.getString("hardware_id")));
      const revision = session.getInt("assignment_rev") + 1;
      if (revision > 0x7fffffff) {
        throw questError(409, "REVISION_EXHAUSTED");
      }

      for (const team of plan.teams) {
        const teamRecord = record(tx, "quest_teams");
        teamRecord.set("session_uuid", sessionUuid);
        teamRecord.set("team_id", team.team_id);
        teamRecord.set("color", team.color);
        teamRecord.set("word", team.word);
        teamRecord.set("state", "ASSIGNED");
        teamRecord.set("active_count", team.size);
        teamRecord.set("progress", 0);
        tx.save(teamRecord);
      }
      for (const item of plan.assignments) {
        const commandId = randomUuid();
        const assignmentRecord = record(tx, "quest_assignments");
        assignmentRecord.set("session_uuid", sessionUuid);
        assignmentRecord.set("hardware_id", item.hardware_id);
        assignmentRecord.set("team_id", item.team_id);
        assignmentRecord.set("assignment_rev", revision);
        assignmentRecord.set("position", item.position);
        assignmentRecord.set("size", item.size);
        assignmentRecord.set("color", item.color);
        assignmentRecord.set("letter", item.letter);
        assignmentRecord.set("symbol", item.symbol);
        assignmentRecord.set("direction", item.direction);
        assignmentRecord.set("active", true);
        assignmentRecord.set("command_id", commandId);
        tx.save(assignmentRecord);

        const device = deviceFor(tx, sessionUuid, item.hardware_id);
        device.set("assignment_id", assignmentRecord.id);
        device.set("assignment_ack_rev", 0);
        device.set("state", "assigned");
        tx.save(device);
        const frame = quest.makeAssignmentFrame(sessionUuid, revision, item, commandId);
        commands.push(enqueueCommand(tx, sessionUuid, frame, item.hardware_id));
      }
      session.set("assignment_rev", revision);
      session.set("race_contract", 2);
      session.set("glyph_registry", 1);
      session.set("phase_rev", session.getInt("phase_rev") + 1);
      tx.save(session);
      const response = {
        session_id: sessionUuid,
        phase: phase,
        phase_rev: session.getInt("phase_rev"),
        assignment_rev: revision,
        team_count: plan.teams.length,
        participant_count: plan.assignments.length,
        assignment_acknowledged: 0,
        command_count: commands.length,
      };
      const operation = newOperation(tx, key, sessionUuid, user.id, input.action, requestHash);
      operation.set("result_json", JSON.stringify(response));
      tx.save(operation);
      result = response;
      return null;
    } else if (input.action === "start_game" || input.action === "force_start_game") {
      if (phase !== "ASSIGNMENT" || session.getInt("assignment_rev") < 1) {
        throw questError(409, "INVALID_PHASE");
      }
      const retained = all(tx, "quest_devices",
        "session_uuid = {:session} && retained = true && enrolled = true",
        { session: sessionUuid }, "+hardware_id", 70);
      const unacknowledged = retained.filter((device) =>
        device.getInt("assignment_ack_rev") !== session.getInt("assignment_rev"));
      const forced = input.action === "force_start_game";
      if (forced && (input.confirmed !== true || typeof input.reason !== "string" ||
          input.reason.trim().length < 8 || input.reason.length > 240)) {
        throw questError(400, "BAD_REQUEST");
      }
      if (!retained.length || (!forced &&
          !quest.assignmentsReady(retained.length, retained.length - unacknowledged.length))) {
        throw questError(409, "ASSIGNMENT_ACKS_PENDING");
      }
      if (forced) {
        incident = {
          reason: input.reason.trim(),
          confirmed: true,
          missing_assignment_ack_ids: unacknowledged.map((device) => device.getString("hardware_id")),
          actor_id: user.id,
          at: new Date().toISOString(),
        };
      }
      chooseStartChapter(session, "CHALLENGE_1");
      const startFrame = quest.makeGameStartFrame(sessionUuid,
        session.getInt("assignment_rev"), randomUuid());
      commands.push(enqueueCommand(tx, sessionUuid, startFrame, ""));
      session.set("phase", "WORD");
      session.set("phase_rev", session.getInt("phase_rev") + 1);
      session.set("started_at", new Date().toISOString());
      tx.save(session);
      for (const team of all(tx, "quest_teams", "session_uuid = {:session}",
        { session: sessionUuid }, "+team_id", 10)) {
        team.set("state", "WORD_OPEN");
        tx.save(team);
      }
    } else if (input.action === "open_word") {
      if (phase !== "STARTED") {
        throw questError(409, "INVALID_PHASE");
      }
      session.set("phase", "WORD");
      session.set("phase_rev", session.getInt("phase_rev") + 1);
      tx.save(session);
      const teams = all(tx, "quest_teams", "session_uuid = {:session}",
        { session: sessionUuid }, "+team_id", 10);
      for (const team of teams) {
        team.set("state", "WORD_OPEN");
        tx.save(team);
      }
    } else if (input.action === "set_qr_visibility") {
      if (typeof input.visible !== "boolean") {
        throw questError(400, "BAD_REQUEST");
      }
      session.set("qr_visible", input.visible);
      if (input.visible) { session.set("teams_revealed", true); }
      session.set("phase_rev", session.getInt("phase_rev") + 1);
      tx.save(session);
    } else if (input.action === "archive_session") {
      if (!session.getBool("active") || typeof input.reason !== "string" ||
          input.reason.trim().length < 8 || input.reason.length > 240) {
        throw questError(400, "BAD_REQUEST");
      }
      const targets = all(tx, "quest_devices", "session_uuid = {:session} && enrolled = true",
        { session: sessionUuid }, "+hardware_id", 70).map((device) => device.getString("hardware_id"));
      require(`${__hooks}/quest_race.js`).archive(tx, session);
      const state = { end_id: key, requested_at: new Date().toISOString(),
        deadline: new Date(Date.now() + 20000).toISOString(), targets, acknowledged: [],
        actor_id: user.id, reason: input.reason.trim() };
      session.set("lifecycle_json", JSON.stringify(state));
      session.set("phase", "ENDING");
      session.set("registration_open", false);
      session.set("qr_visible", false);
      session.set("phase_rev", session.getInt("phase_rev") + 1);
      tx.save(session);
      tx.db().newQuery("UPDATE quest_command_outbox SET transport_status = 'cancelled'," +
        " business_status = 'cancelled', delivery_requested = 0 WHERE session_uuid = {:session}")
        .bind({ session: sessionUuid }).execute();
      requestSessionEnd(tx, session);
      commands.push({ type: "SESSION_END", id: key });
    } else {
      throw questError(400, "BAD_REQUEST");
    }

    const response = {
      session_id: sessionUuid,
      phase: session.getString("phase"),
      phase_rev: session.getInt("phase_rev"),
      assignment_rev: session.getInt("assignment_rev"),
      command_count: commands.length,
      qr_visible: session.getBool("qr_visible"),
      teams_revealed: session.getBool("teams_revealed"),
      ...(input.action === "archive_session" ? { lifecycle: lifecycle(session) } : {}),
      ...(incident ? { incident } : {}),
    };
    const operation = newOperation(tx, key, sessionUuid, user.id, input.action, requestHash);
    operation.set("result_json", JSON.stringify(response));
    tx.save(operation);
    result = response;
    return null;
  });

  publishPublic(result.session_id, result.phase_rev, input.action);
  return e.json(200, result);
}

function processEvent(e) {
  const bridge = actor(e, "quest_bridge");
  const input = body(e);
  if (input.v === 2) {
    if (!quest.exactKeys(input, ["v", "t", "source", "duplicate", "gb", "frame"]) ||
        input.t !== "RADIO_RX" || !/^[0-9a-f]{12}$/.test(input.source) ||
        !/^[0-9a-f]{16}$/.test(input.gb) || typeof input.duplicate !== "boolean" ||
        !input.frame || input.frame.t !== "RACE_ACK") throw questError(422, "INVALID_EVENT");
    return e.json(200, require(`${__hooks}/quest_race.js`).acknowledgeActivation($app, input.frame,
      { gb: input.gb, owner: bridge.id }));
  }
  if (input.t === "RADIO_RX" &&
      (!quest.exactKeys(input, ["v", "t", "source", "duplicate", "frame"]) ||
       input.v !== 1 || !/^[0-9a-f]{12}$/.test(input.source) ||
       typeof input.duplicate !== "boolean")) {
    throw questError(422, "INVALID_EVENT");
  }
  if (input.t !== "RADIO_RX" && !input.frame && !input.t) {
    throw questError(422, "INVALID_EVENT");
  }
  const frame = quest.validateFrame(input.t === "RADIO_RX" ? input.frame : input);
  if (quest.stableStringify(frame).length > 250) {
    throw questError(422, "INVALID_EVENT");
  }

  let result;
  $app.runInTransaction((tx) => {
    const sourceSession = sessionByUuid(tx, frame.s);
    if (frame.t === "SESSION_END_ACK") {
      const state = lifecycle(sourceSession);
      const accepted = frame.id === state.end_id &&
        ["ENDING", "ARCHIVED"].includes(sourceSession.getString("phase"));
      const replay = eventReplay(tx, frame);
      if (accepted && state.targets.includes(frame.h) && !state.acknowledged.includes(frame.h)) {
        state.acknowledged.push(frame.h);
        sourceSession.set("lifecycle_json", JSON.stringify(state));
        tx.save(sourceSession);
      }
      result = { accepted, duplicate: !!replay, commands: [] };
      if (!replay) createEvent(tx, frame, result);
      return null;
    }
    if (!sourceSession.getBool("active") || sourceSession.getString("phase") === "ENDING") {
      if (["HELLO", "SYNC_REQUEST"].includes(frame.t)) requestSessionEnd(tx, sourceSession);
      result = { accepted: false, duplicate: false, commands: [], closing: true };
      return null;
    }
    if (frame.t === "PRESENCE") {
      const session = sessionByUuid(tx, frame.s);
      const device = deviceFor(tx, frame.s, frame.h);
      const accepted = !!(session.getString("phase") !== "ARCHIVED" && device &&
        device.getBool("enrolled") && device.getString("boot_id") === frame.b);
      const duplicate = accepted && frame.q <= device.getInt("presence_q");
      if (accepted && !duplicate) {
        device.set("presence_q", frame.q);
        device.set("online", true);
        device.set("last_seen_at", new Date().toISOString());
        tx.save(device);
      }
      result = { accepted, duplicate, commands: [] };
      return null;
    }
    const replay = eventReplay(tx, frame);
    if (replay) {
      const commands = (replay.commands || []).map((command) =>
        enqueueCommand(tx, frame.s, command, command.to === "*" ? "" : command.to));
      result = { ...replay, commands, duplicate: true };
      return null;
    }

    const session = sessionByUuid(tx, frame.s);
    const sessionUuid = session.getString("session_uuid");
    const phase = session.getString("phase");
    let commands = [];
    let accepted = false;

    if (frame.t === "HELLO") {
      let device = deviceFor(tx, sessionUuid, frame.h);
      accepted = quest.helloAccepted(phase, session.getBool("registration_open"),
        !!(device && device.getBool("enrolled")));
      if (accepted && !device) {
        device = record(tx, "quest_devices");
        device.set("session_uuid", sessionUuid);
        device.set("hardware_id", frame.h);
        device.set("enrolled", true);
        device.set("retained", true);
        device.set("assignment_ack_rev", 0);
        device.set("game_start_ack_rev", 0);
        device.set("state", "registered");
      }
      if (device && device.getBool("enrolled")) {
        require(`${__hooks}/quest_race.js`).participantBootChanged(tx, session, frame.h, frame.b);
        if (device.getString("boot_id") !== frame.b) { device.set("presence_q", 0); }
        device.set("boot_id", frame.b);
        device.set("firmware", frame.fw);
        device.set("online", true);
        device.set("last_seen_at", new Date().toISOString());
        if (device.getString("state") !== "assigned" &&
            device.getInt("assignment_ack_rev") < session.getInt("assignment_rev")) {
          device.set("state", phase === "REGISTRATION" ? "registered" : "assigned");
        }
        tx.save(device);
      }
      const ack = quest.makeHelloAck(frame, accepted, randomUuid());
      commands.push(enqueueCommand(tx, sessionUuid, ack, frame.h));
      createEvent(tx, frame, { accepted, commands: [ack] });
    } else if (frame.t === "ASSIGN_ACK") {
      const device = deviceFor(tx, sessionUuid, frame.h);
      const assignment = assignmentFor(tx, sessionUuid, frame.h, frame.rev);
      accepted = !!(device && device.getString("boot_id") === frame.b && quest.assignmentAckAccepted(frame, {
        enrolled: device.getBool("enrolled"),
        retained: device.getBool("retained"),
        hasAssignment: !!assignment,
        phase,
        assignmentRev: session.getInt("assignment_rev"),
      }));
      if (accepted) {
        device.set("assignment_ack_rev", frame.rev);
        device.set("state", "assigned");
        device.set("online", true);
        device.set("last_seen_at", new Date().toISOString());
        tx.save(device);
        markBusinessAck(tx, assignment.getString("command_id"));
      }
      const ack = quest.makeEventAck(frame, accepted);
      commands.push(enqueueCommand(tx, sessionUuid, ack, frame.h));
      createEvent(tx, frame, { accepted, commands: [ack] });
    } else if (frame.t === "CELEBRATE_ACK") {
      const device = deviceFor(tx, sessionUuid, frame.h);
      const assignment = assignmentFor(tx, sessionUuid, frame.h, frame.rev);
      const team = assignment && teamById(tx, sessionUuid, assignment.getString("team_id"));
      const celebration = first(tx, "quest_command_outbox",
        "session_uuid = {:session} && operation_id = {:id} && command_type = 'CELEBRATE'",
        { session: sessionUuid, id: frame.id });
      const celebrationFrame = celebration && JSON.parse(celebration.getString("frame_json"));
      accepted = !!(device && assignment && team && celebration &&
        device.getBool("enrolled") && device.getBool("retained") &&
        device.getString("boot_id") === frame.b &&
        device.getInt("assignment_ack_rev") === frame.rev &&
        assignment.getString("hardware_id") === frame.h &&
        celebration.getString("hardware_id") === frame.h &&
        celebrationFrame.to === frame.h && celebrationFrame.rev === frame.rev &&
        team.getString("state") === "WORD_VALIDATED");
      if (accepted) {
        device.set("online", true);
        device.set("last_seen_at", new Date().toISOString());
        tx.save(device);
        markBusinessAck(tx, frame.id);
      }
      const ack = quest.makeEventAck(frame, accepted);
      commands.push(enqueueCommand(tx, sessionUuid, ack, frame.h));
      createEvent(tx, frame, { accepted, commands: [ack] });
    } else if (frame.t === "GAME_START_ACK") {
      const device = deviceFor(tx, sessionUuid, frame.h);
      accepted = !!(device && device.getString("boot_id") === frame.b && quest.gameStartAckAccepted(frame, {
        enrolled: device.getBool("enrolled"),
        retained: device.getBool("retained"),
        phase,
        assignmentRev: session.getInt("assignment_rev"),
        assignmentAckRev: device.getInt("assignment_ack_rev"),
      }));
      if (accepted) {
        device.set("game_start_ack_rev", frame.rev);
        device.set("online", true);
        device.set("last_seen_at", new Date().toISOString());
        tx.save(device);
        const start = first(tx, "quest_command_outbox",
          "session_uuid = {:session} && command_type = {:type}",
          { session: sessionUuid, type: "GAME_START" });
        const retained = all(tx, "quest_devices",
          "session_uuid = {:session} && retained = true && enrolled = true",
          { session: sessionUuid }, "", 70);
        if (start && retained.every((item) => item.getInt("game_start_ack_rev") === frame.rev)) {
          markBusinessAck(tx, start.getString("operation_id"));
        }
      }
      const ack = quest.makeEventAck(frame, accepted);
      commands.push(enqueueCommand(tx, sessionUuid, ack, frame.h));
      createEvent(tx, frame, { accepted, commands: [ack] });
    } else if (frame.t === "ORIENTATION_LOCKED") {
      const final = require(`${__hooks}/quest_final.js`);
      accepted = final.acceptOrientation(tx, session, frame, module.exports.internal).accepted;
      const ack = quest.makeEventAck(frame, accepted);
      commands.push(enqueueCommand(tx, sessionUuid, ack, frame.h));
      createEvent(tx, frame, { accepted, commands: [ack] });
    } else if (frame.t === "SYNC_REQUEST") {
      const device = deviceFor(tx, sessionUuid, frame.h);
      accepted = !!(device && device.getString("boot_id") === frame.b &&
        phase !== "ARCHIVED" && device.getBool("enrolled") && device.getBool("retained"));
      if (accepted) {
        if (device.getString("boot_id") !== frame.b) { device.set("presence_q", 0); }
        device.set("boot_id", frame.b);
        device.set("online", true);
        device.set("last_seen_at", new Date().toISOString());
        tx.save(device);
        const assignment = assignmentFor(tx, sessionUuid, frame.h, session.getInt("assignment_rev"));
        if (assignment) {
          const assignFrame = makeAssignmentFromRecord(assignment, assignment.getString("command_id"));
          commands.push(enqueueCommand(tx, sessionUuid, assignFrame, frame.h));
        }
        const assignedTeam = assignment && teamById(tx, sessionUuid, assignment.getString("team_id"));
        if (phase === "FINAL") {
          const state = require(`${__hooks}/quest_final.js`).syncFrame(tx, session, device, frame, randomUuid());
          if (state) commands.push(enqueueCommand(tx, sessionUuid, state, frame.h));
        } else if (!require(`${__hooks}/quest_race.js`).hasParticipant(tx, session, frame.h)) {
          const state = quest.syncState({
            session_uuid: sessionUuid,
            assignment_rev: session.getInt("assignment_rev"),
            phase,
            word_validated: !!assignedTeam && assignedTeam.getString("state") === "WORD_VALIDATED",
          }, frame, randomUuid());
          const stateCommand = enqueueCommand(tx, sessionUuid, state, frame.h);
          if (assignment) {
            const stateRow = first(tx, "quest_command_outbox", "usb_id = {:id}", { id: stateCommand.id });
            stateRow.set("predecessor_usb_id", commands[0].id);
            tx.save(stateRow);
          }
          commands.push(stateCommand);
        }
      }
      createEvent(tx, frame, { accepted, commands: commands.map((item) => item.frame) });
    }

    result = { accepted, duplicate: false, commands };
    return null;
  });

  if (frame.t !== "PRESENCE" && !result.duplicate && result.accepted) {
    publishPublic(frame.s, sessionByUuid($app, frame.s).getInt("phase_rev"), frame.t.toLowerCase());
  }
  return commandJson(e, result);
}

function publicSnapshot() {
  require(`${__hooks}/quest_race.js`).expireDueDuels($app, Date.now());
  finishEnding();
  const session = activeSession($app);
  if (!session) {
    return { session: null };
  }
  const sessionUuid = session.getString("session_uuid");
  const devices = all($app, "quest_devices",
    "session_uuid = {:session} && enrolled = true",
    { session: sessionUuid }, "+hardware_id", 70);
  const teams = all($app, "quest_teams", "session_uuid = {:session}",
    { session: sessionUuid }, "+team_id", 10);
  const ranks = teamRanks($app, sessionUuid);
  const now = Date.now();
  const online = devices.filter((device) => {
    const seen = Date.parse(device.getString("last_seen_at"));
    return Number.isFinite(seen) && now - seen <= ONLINE_WINDOW_MS;
  }).length;
  return {
    session: {
      session_id: sessionUuid,
      phase: session.getString("phase"),
      phase_rev: session.getInt("phase_rev"),
      start_chapter: startChapter(session),
      assignment_rev: session.getInt("assignment_rev"),
      registration_open: session.getBool("registration_open"),
      qr_visible: session.getBool("qr_visible"),
      teams_revealed: session.getBool("teams_revealed"),
      ending: session.getString("phase") === "ENDING" ? {
        acknowledged: lifecycle(session).acknowledged.length,
        expected: lifecycle(session).targets.length, deadline: lifecycle(session).deadline,
      } : null,
    },
    counts: {
      registered: devices.length,
      online,
      assigned: devices.filter((device) => device.getInt("assignment_ack_rev") ===
        session.getInt("assignment_rev") && session.getInt("assignment_rev") > 0).length,
    },
    teams: teams.map((team) => publicTeam(team, ranks.get(team.getString("team_id")))),
    race: require(`${__hooks}/quest_race.js`).snapshot($app, session, false),
    final: session.getString("phase") === "FINAL" ?
      require(`${__hooks}/quest_final.js`).projection($app, session,
        require(`${__hooks}/quest_final.js`).parse(session), false) : null,
  };
}

function createTeamAccess(e) {
  const input = body(e);
  if (!quest.exactKeys(input, ["session_id", "color"]) ||
      !quest.isUuid(input.session_id) ||
      typeof input.color !== "string" || !/^[0-9A-F]{6}$/.test(input.color)) {
    throw questError(400, "BAD_REQUEST");
  }

  const session = sessionByUuid($app, input.session_id);
  const team = first($app, "quest_teams",
    "session_uuid = {:session} && color = {:color}",
    { session: input.session_id, color: input.color });
  if (!team) {
    throw questError(404, "NOT_FOUND");
  }
  if ((!session.getBool("active") ||
      !["WORD", "SEQUENCE"].includes(session.getString("phase"))) &&
      team.getString("state") !== "WORD_VALIDATED") {
    throw questError(409, "INVALID_PHASE");
  }

  const existing = all($app, "quest_team_capabilities", "session_uuid = {:session}",
    { session: input.session_id }, "", 500);
  if (existing.length >= 500) {
    throw questError(429, "RATE_LIMITED");
  }
  const token = $security.randomString(64);
  const capability = record($app, "quest_team_capabilities");
  capability.set("session_uuid", input.session_id);
  capability.set("team_id", team.getString("team_id"));
  capability.set("token_hash", $security.sha256(token));
  capability.set("expires_at", new Date(Date.now() + TEAM_CAPABILITY_TTL_MS).toISOString());
  $app.save(capability);
  return e.json(201, {
    token,
    expires_at: capability.getString("expires_at"),
  });
}

function teamSnapshot(e) {
  const capability = teamCapability(e);
  const session = sessionByUuid($app, capability.getString("session_uuid"));
  const team = teamById($app, capability.getString("session_uuid"),
    capability.getString("team_id"));
  if ((!session.getBool("active") ||
      !["WORD", "SEQUENCE"].includes(session.getString("phase"))) &&
      team.getString("state") !== "WORD_VALIDATED") {
    throw questError(409, "INVALID_PHASE");
  }
  const ranks = teamRanks($app, capability.getString("session_uuid"));
  return e.json(200, {
    session_id: session.getString("session_uuid"),
    phase: session.getString("phase"),
    phase_rev: session.getInt("phase_rev"),
    team: publicTeam(team, ranks.get(team.getString("team_id"))),
  });
}

function submitTeamWord(e) {
  const capability = teamCapability(e);
  const input = body(e);
  if (!quest.exactKeys(input, ["session_id", "expected_phase_rev", "word"]) ||
      !quest.isUuid(input.session_id) ||
      !Number.isInteger(input.expected_phase_rev) ||
      input.expected_phase_rev < 0 || input.expected_phase_rev > 0x7fffffff) {
    throw questError(400, "BAD_REQUEST");
  }
  if (input.session_id !== capability.getString("session_uuid")) {
    throw questError(403, "FORBIDDEN");
  }
  const key = idempotencyKey(e);
  const requestHash = $security.sha256(quest.stableStringify(input));
  const sessionUuid = capability.getString("session_uuid");
  const teamId = capability.getString("team_id");
  const normalizedWord = typeof input.word === "string" ? input.word.trim().toUpperCase() : "";
  let result;
  let status = 200;

  $app.runInTransaction((tx) => {
    const previous = priorOperation(tx, key, requestHash);
    if (previous) {
      result = { ...previous, duplicate: true };
      status = previous.error === "INVALID_WORD" ? 422 : 200;
      return null;
    }

    const session = sessionByUuid(tx, sessionUuid);
    if (!session.getBool("active") || session.getString("phase") !== "WORD") {
      throw questError(409, "INVALID_PHASE");
    }
    checkPhase(session, input.expected_phase_rev);
    const team = teamById(tx, sessionUuid, teamId);
    if (team.getString("state") === "WORD_VALIDATED") {
      throw questError(409, "ALREADY_VALIDATED");
    }

    const now = Date.now();
    let rateLimit = first(tx, "quest_team_rate_limits",
      "session_uuid = {:session} && team_id = {:team}",
      { session: sessionUuid, team: teamId });
    let windowStartedAt = rateLimit ? Date.parse(rateLimit.getString("window_started_at")) : now;
    let attemptCount = rateLimit ? rateLimit.getInt("attempt_count") : 0;
    if (!Number.isFinite(windowStartedAt) || now - windowStartedAt >= WORD_ATTEMPT_WINDOW_MS) {
      windowStartedAt = now;
      attemptCount = 0;
    }
    if (attemptCount >= WORD_ATTEMPT_LIMIT) {
      throw questError(429, "RATE_LIMITED");
    }

    const wellFormed = /^[A-Z]{1,7}$/.test(normalizedWord);
    const accepted = wellFormed && normalizedWord === team.getString("word");
    result = accepted
      ? { accepted: true, state: "WORD_VALIDATED", duplicate: false }
      : {
        accepted: false,
        error: "INVALID_WORD",
        attempts_remaining: Math.max(0, WORD_ATTEMPT_LIMIT - attemptCount - 1),
        duplicate: false,
      };
    status = accepted ? 200 : 422;

    const operation = newOperation(tx, key, sessionUuid, team.id, "submit_team_word", requestHash);
    operation.set("result_json", JSON.stringify(result));
    if (accepted) {
      const completedAt = new Date(now).toISOString();
      team.set("state", "WORD_VALIDATED");
      team.set("word_completed_at", completedAt);
      tx.save(team);
      const members = all(tx, "quest_assignments",
        "session_uuid = {:session} && assignment_rev = {:revision} && team_id = {:team} && active = true",
        { session: sessionUuid, revision: session.getInt("assignment_rev"), team: teamId },
        "+position", 7);
      if (members.length !== team.getInt("active_count")) {
        throw questError(409, "TEAM_MEMBERS_UNAVAILABLE");
      }
      for (const member of members) {
        const frame = quest.makeCelebrateFrame(sessionUuid, session.getInt("assignment_rev"),
          member.getString("hardware_id"), team.getString("color"), randomUuid());
        addOutbox(tx, sessionUuid, frame, member.getString("hardware_id"));
      }
    } else {
      if (!rateLimit) {
        rateLimit = record(tx, "quest_team_rate_limits");
        rateLimit.set("session_uuid", sessionUuid);
        rateLimit.set("team_id", teamId);
      }
      rateLimit.set("window_started_at", new Date(windowStartedAt).toISOString());
      rateLimit.set("attempt_count", attemptCount + 1);
      tx.save(rateLimit);
    }
    tx.save(operation);
    return null;
  });

  if (result.accepted && !result.duplicate) {
    const session = sessionByUuid($app, sessionUuid);
    publishPublic(sessionUuid, session.getInt("phase_rev"), "team-word-validated");
  }
  return e.json(status, result);
}

function adminSnapshot(e) {
  actor(e, "quest_admin");
  require(`${__hooks}/quest_race.js`).expireDueDuels($app, Date.now());
  const sessionUuid = e.request.url.query().get("session_id");
  if (!quest.isUuid(sessionUuid)) {
    throw questError(400, "BAD_REQUEST");
  }
  const session = sessionByUuid($app, sessionUuid);
  const devices = all($app, "quest_devices", "session_uuid = {:session}",
    { session: sessionUuid }, "+hardware_id", 70).map((device) => ({
      hardware_id: device.getString("hardware_id"),
      boot_id: device.getString("boot_id"),
      enrolled: device.getBool("enrolled"),
      retained: device.getBool("retained"),
      online: device.getBool("online") &&
        Date.now() - Date.parse(device.getString("last_seen_at")) <= ONLINE_WINDOW_MS,
      last_seen_at: device.getString("last_seen_at"),
      assignment_ack_rev: device.getInt("assignment_ack_rev"),
      game_start_ack_rev: device.getInt("game_start_ack_rev"),
      state: device.getString("state"),
    }));
  const assignments = all($app, "quest_assignments", "session_uuid = {:session}",
    { session: sessionUuid }, "+team_id,+position", 70).map((item) => ({
      hardware_id: item.getString("hardware_id"),
      team_id: item.getString("team_id"),
      revision: item.getInt("assignment_rev"),
      position: item.getInt("position"),
      size: item.getInt("size"),
      color: item.getString("color"),
      letter: item.getString("letter"),
      symbol: item.getInt("symbol"),
      direction: item.getString("direction"),
      active: item.getBool("active"),
    }));
  const adminTeams = all($app, "quest_teams", "session_uuid = {:session}",
    { session: sessionUuid }, "+team_id", 10);
  const ranks = teamRanks($app, sessionUuid);
  const teams = adminTeams.map((team) => ({
    ...publicTeam(team, ranks.get(team.getString("team_id"))),
    word: team.getString("word"),
  }));
  const closureOperation = first($app, "quest_operations",
    "session_uuid = {:session} && action = 'race_close_word'", { session: sessionUuid });
  const entryOperation = first($app, "quest_operations",
    "session_uuid = {:session} && action = 'race_enter_championship'", { session: sessionUuid });
  const forcedStart = first($app, "quest_operations",
    "session_uuid = {:session} && action = 'force_start_game'", { session: sessionUuid });
  const chapter = startChapter(session);
  const firmwareQualification = require(`${__hooks}/quest_race.js`).firmwareSnapshot($app, session);
  const rebootRows = arrayOf(new Record);
  $app.recordQuery("quest_command_outbox").andWhere($dbx.exp(
    "session_uuid = {:session} AND command_type = 'BUDDY_REBOOT'", { session: sessionUuid }
  )).orderBy("quest_command_outbox.rowid DESC").limit(1).all(rebootRows);
  let reboot = null;
  if (rebootRows.length) {
    const row = rebootRows[0];
    const operation = first($app, "quest_operations", "idempotency_key = {:key}",
      { key: row.getString("operation_id") });
    if (operation) {
      const saved = JSON.parse(operation.getString("result_json"));
      reboot = {
        operation_id: row.getString("operation_id"),
        transport_status: row.getString("transport_status"),
        targets: saved.targets.map(([hardware, boot]) => {
          const device = devices.find((item) => item.hardware_id === hardware);
          return { hardware_id: hardware, returned: !!device && device.boot_id !== boot &&
            Date.parse(device.last_seen_at) >= Date.parse(saved.requested_at), online: !!device?.online };
        }),
      };
    }
  }
  return {
    session_id: sessionUuid,
    phase: session.getString("phase"),
    phase_rev: session.getInt("phase_rev"),
    start_chapter: chapter,
    skipped_chapters: chapter === "FINAL" ? ["CHALLENGE_1", "CHALLENGE_2"] :
      chapter === "CHALLENGE_2" ? ["CHALLENGE_1"] : [],
    firmware_profile: firmwareQualification.profile,
    active: session.getBool("active"),
    registration_open: session.getBool("registration_open"),
    started_at: session.getString("started_at"),
    assignment_rev: session.getInt("assignment_rev"),
    qr_visible: session.getBool("qr_visible"),
    teams_revealed: session.getBool("teams_revealed"),
    forced_start: forcedStart ? JSON.parse(forcedStart.getString("result_json")).incident : null,
    reboot,
    lifecycle: lifecycle(session),
    word_closure: closureOperation ?
      JSON.parse(closureOperation.getString("result_json")).word_closure : null,
    championship_entry: entryOperation ?
      JSON.parse(entryOperation.getString("result_json")).championship_entry : null,
    teams,
    devices,
    assignments,
    firmware_qualification: firmwareQualification,
    race: require(`${__hooks}/quest_race.js`).snapshot($app, session, true),
    final: require(`${__hooks}/quest_final.js`).parse(session) ?
      require(`${__hooks}/quest_final.js`).projection($app, session,
        require(`${__hooks}/quest_final.js`).parse(session), true) : null,
  };
}

function assignmentPreview(e) {
  actor(e, "quest_admin");
  const sessionUuid = e.request.url.query().get("session_id");
  if (!quest.isUuid(sessionUuid)) {
    throw questError(400, "BAD_REQUEST");
  }
  const session = sessionByUuid($app, sessionUuid);
  if (session.getString("phase") !== "ASSIGNMENT") {
    throw questError(409, "INVALID_PHASE");
  }
  if (session.getInt("assignment_rev") > 0) {
    throw questError(409, "ASSIGNMENTS_FROZEN");
  }
  const retained = all($app, "quest_devices",
    "session_uuid = {:session} && enrolled = true && retained = true",
    { session: sessionUuid }, "hardware_id", 70);
  const plan = quest.makeAssignmentPlan(sessionUuid,
    retained.map((device) => device.getString("hardware_id")));
  return {
    ...plan,
    teams: plan.teams.map((team) => ({
      ...team,
      team_name: `Équipe ${quest.colorName(team.color) || team.team_id}`,
      team_shape: quest.teamShape(team.team_id),
    })),
  };
}

function bridgeSnapshot(e) {
  actor(e, "quest_bridge");
  finishEnding();
  const session = bridgeSession($app);
  if (!session) {
    return e.json(200, { session: null, host_sync: null });
  }
  const sessionUuid = session.getString("session_uuid");
  return e.json(200, {
    session: {
      session_id: sessionUuid,
      phase: session.getString("phase"),
      phase_rev: session.getInt("phase_rev"),
      assignment_rev: session.getInt("assignment_rev"),
      channel: session.getInt("channel"),
    },
    host_sync: {
      v: 1, t: "HOST_SYNC", id: randomUuid(),
      s: sessionUuid, channel: session.getInt("channel"),
    },
    diagnostics: outboxDiagnostics($app, sessionUuid),
  });
}

function outboxDiagnostics(app, sessionUuid) {
  const groups = arrayOf(new DynamicModel({
    command_type: "", transport_status: "", business_status: "",
    delivery_requested: 0, count: 0, offers: 0, reoffers: 0, attempts: 0, oldest: "",
  }));
  app.db().newQuery(
    "SELECT command_type, transport_status, business_status, delivery_requested, COUNT(*) AS count," +
    " SUM(offer_total) AS offers, SUM(MAX(offer_total - 1, 0)) AS reoffers," +
    " SUM(transport_attempt) AS attempts, COALESCE(MIN(NULLIF(created_at, '')), '') AS oldest" +
    " FROM quest_command_outbox WHERE session_uuid = {:session}" +
    " GROUP BY command_type, transport_status, business_status, delivery_requested"
  ).bind({ session: sessionUuid }).all(groups);
  const identities = new DynamicModel({ logical_unique_total: 0, legacy_rows: 0 });
  app.db().newQuery(
    "SELECT COUNT(DISTINCT command_type || ':' || CASE WHEN command_type = 'EVENT_ACK'" +
    " THEN frame_json ELSE operation_id END) AS logical_unique_total," +
    " COALESCE(SUM(CASE WHEN created_at = '' THEN 1 ELSE 0 END), 0) AS legacy_rows" +
    " FROM quest_command_outbox WHERE session_uuid = {:session}"
  ).bind({ session: sessionUuid }).one(identities);
  const waiting = groups.filter((group) => group.business_status !== "cancelled" &&
    group.transport_status !== "driver_accepted" &&
    (group.business_status !== "acknowledged" || group.delivery_requested > 0));
  const oldest = waiting.map((group) => group.oldest).filter(Boolean).sort()[0] || null;
  return {
    unique_total: groups.reduce((sum, group) => sum + group.count, 0),
    logical_unique_total: identities.logical_unique_total,
    legacy_rows: identities.legacy_rows,
    unique_waiting_transport: waiting.reduce((sum, group) => sum + group.count, 0),
    business_waiting: groups.filter((group) => ["ASSIGN", "GAME_START"].includes(group.command_type) &&
      !["acknowledged", "cancelled"].includes(group.business_status)).reduce((sum, group) => sum + group.count, 0),
    celebration_waiting: groups.filter((group) => group.command_type === "CELEBRATE" &&
      !["acknowledged", "cancelled"].includes(group.business_status)).reduce((sum, group) => sum + group.count, 0),
    offers_total: groups.reduce((sum, group) => sum + group.offers, 0),
    reoffers_total: groups.reduce((sum, group) => sum + group.reoffers, 0),
    oldest_pending_at: oldest,
    oldest_pending_age_ms: oldest ? Math.max(0, Date.now() - Date.parse(oldest)) : null,
    groups,
  };
}

function bridgeOutbox(e) {
  actor(e, "quest_bridge");
  finishEnding();
  const session = bridgeSession($app);
  if (!session) {
    return e.json(200, { commands: [] });
  }
  const replay = e.request.url.query().get("replay") === "1";
  const limitValue = e.request.url.query().get("limit");
  const limit = limitValue ? Number(limitValue) : 0;
  if (limitValue && (!Number.isInteger(limit) || limit < 1 || limit > 32)) {
    throw questError(400, "BAD_REQUEST");
  }
  const now = Date.now();
  const rows = [];
  $app.runInTransaction((tx) => {
    const candidates = arrayOf(new Record);
    const sessionFilter = "(session_uuid = {:session} OR command_type = 'SESSION_END')";
    const parameters = {
      session: session.getString("session_uuid"),
      cutoff: new Date(now - 10000).toISOString().replace("T", " "),
      endCutoff: new Date(now - 5000).toISOString().replace("T", " "),
    };
    if (replay) {
      const recovery = arrayOf(new Record);
      tx.recordQuery("quest_command_outbox").andWhere($dbx.exp(sessionFilter +
        " AND business_status != 'cancelled' AND (business_status != 'acknowledged' OR delivery_requested = true)" +
        " AND (transport_status != 'offered' OR last_offered_at <= {:cutoff})" +
        " AND command_type != 'RACE_SET'" +
        " AND (command_type IN ('ASSIGN', 'GAME_START') OR transport_status != 'driver_accepted')",
      parameters)).all(recovery);
      for (const item of recovery) {
        item.set("transport_status", "pending");
        item.set("offer_count", 0);
        item.set("transport_attempt", 0);
        tx.save(item);
      }
    }
    const eligible = sessionFilter + " AND business_status != 'cancelled'" +
      " AND (business_status != 'acknowledged' OR delivery_requested = true)" +
      " AND offer_count < 3 AND (transport_status != 'driver_accepted' OR command_type IN ('SESSION_END', 'RACE_SET')" +
      " OR (command_type = 'CELEBRATE' AND business_status = 'pending' AND" +
      " (last_offered_at = '' OR last_offered_at <= {:cutoff})))" +
      " AND (command_type != 'SESSION_END' OR last_offered_at = '' OR last_offered_at <= {:endCutoff})" +
      " AND (command_type != 'RACE_SET' OR last_offered_at = '' OR last_offered_at <= {:endCutoff})" +
      " AND (command_type != 'RACE_SET' OR EXISTS (SELECT 1 FROM quest_devices d" +
      " WHERE d.session_uuid = quest_command_outbox.session_uuid AND d.hardware_id = quest_command_outbox.hardware_id" +
      " AND d.assignment_ack_rev = json_extract(quest_command_outbox.frame_json, '$.rev')))" +
      " AND (transport_status NOT IN ('offered', 'queued') OR last_offered_at <= {:cutoff}" +
      " OR (command_type = 'RACE_SET' AND last_offered_at <= {:endCutoff}))" +
      " AND (predecessor_usb_id = '' OR EXISTS (SELECT 1 FROM quest_command_outbox p" +
      " WHERE p.usb_id = quest_command_outbox.predecessor_usb_id AND p.transport_status = 'driver_accepted'))";
    let query = tx.recordQuery("quest_command_outbox").andWhere($dbx.exp(eligible, parameters))
      .orderBy("CASE WHEN command_type IN ('SESSION_END', 'EVENT_ACK', 'SYNC_STATE') THEN 0 WHEN command_type = 'HELLO_ACK' THEN 1 ELSE 2 END ASC")
      .andOrderBy("quest_command_outbox.rowid ASC");
    if (limit) query = query.limit(limit);
    query.all(candidates);
    for (const item of candidates) {
      item.set("transport_status", "offered");
      item.set("offer_count", item.getInt("offer_count") + 1);
      item.set("offer_total", item.getInt("offer_total") + 1);
      item.set("last_offered_at", new Date(now).toISOString());
      tx.save(item);
      rows.push(item);
    }
    return null;
  });
  return commandJson(e, {
    commands: rows.map((item) => ({
      v: JSON.parse(item.getString("frame_json")).v,
      t: "HOST_RADIO_TX",
      id: item.getString("usb_id"),
      frame: JSON.parse(item.getString("frame_json")),
    })),
  });
}

function bridgeTransport(e) {
  actor(e, "quest_bridge");
  const input = body(e);
  const expectedFields = input.t === "RADIO_TX_RESULT"
    ? ["v", "t", "id", "result"]
    : ["v", "t", "id", "attempt", "result"];
  if (!quest.exactKeys(input, expectedFields) || input.v !== 1 || !quest.isUuid(input.id) ||
      !["RADIO_TX_RESULT", "RADIO_TX_STATUS"].includes(input.t)) {
    throw questError(400, "BAD_REQUEST");
  }
  let updated;
  $app.runInTransaction((tx) => {
    const row = first(tx, "quest_command_outbox", "usb_id = {:id}", { id: input.id });
    if (!row) {
      throw questError(404, "NOT_FOUND");
    }
    if (input.t === "RADIO_TX_RESULT") {
      if (!["QUEUED", "DRIVER_ERROR"].includes(input.result)) {
        throw questError(400, "BAD_REQUEST");
      }
      if (row.getInt("transport_attempt") === 0) {
        row.set("transport_status", input.result === "QUEUED" ? "queued" : "driver_error");
      }
    } else {
      if (!Number.isInteger(input.attempt) || input.attempt < 1 || input.attempt > 3 ||
          !["DRIVER_ACCEPTED", "DRIVER_ERROR"].includes(input.result)) {
        throw questError(400, "BAD_REQUEST");
      }
      if (input.attempt >= row.getInt("transport_attempt")) {
        row.set("transport_attempt", input.attempt);
        // One accepted repetition suffices for the transport, never for business.
        if (row.getString("transport_status") !== "driver_accepted") {
          row.set("transport_status", input.result === "DRIVER_ACCEPTED" ?
            "driver_accepted" : "driver_error");
        }
      }
    }
    row.set("last_error", input.result === "DRIVER_ERROR" ? "DRIVER_ERROR" : "");
    if (row.getString("transport_status") === "driver_accepted") row.set("delivery_requested", false);
    tx.save(row);
    updated = { acknowledged: true, transport_status: row.getString("transport_status") };
    return null;
  });
  return e.json(200, updated);
}

function adminCommand(e) {
  const user = actor(e, "quest_admin");
  const input = body(e);
  const key = idempotencyKey(e);
  const reboot = input.action === "reboot_buddies";
  if (!quest.isUuid(input.session_id) || (!reboot && input.action !== "resend_assignment") ||
      typeof input.hardware_id !== "string" ||
      !(/^[0-9a-f]{16}$/.test(input.hardware_id) || (reboot && input.hardware_id === "*")) ||
      !Number.isInteger(input.expected_phase_rev) || input.expected_phase_rev < 0 ||
      input.expected_phase_rev > 0x7fffffff ||
      (reboot && input.confirmed !== true) ||
      !quest.exactKeys(input, ["session_id", "action", "hardware_id", "expected_phase_rev"]
        .concat(reboot ? ["confirmed"] : []))) {
    throw questError(400, "BAD_REQUEST");
  }
  const requestHash = $security.sha256(quest.stableStringify(input));
  let result;
  $app.runInTransaction((tx) => {
    const previousResult = priorOperation(tx, key, requestHash);
    if (previousResult) {
      result = previousResult;
      return null;
    }
    const session = sessionByUuid(tx, input.session_id);
    checkPhase(session, input.expected_phase_rev);
    if (reboot) {
      if (!session.getBool("active") || ["ENDING", "ARCHIVED"].includes(session.getString("phase"))) {
        throw questError(409, "INVALID_PHASE");
      }
      const targets = all(tx, "quest_devices",
        "session_uuid = {:session} && enrolled = true" +
        (input.hardware_id === "*" ? "" : " && hardware_id = {:hardware}"),
        { session: input.session_id, hardware: input.hardware_id }, "+hardware_id", 70)
        .map((device) => [device.getString("hardware_id"), device.getString("boot_id")]);
      if (!targets.length) throw questError(404, "NOT_FOUND");
      const maximum = new DynamicModel({ n: 0 });
      tx.db().newQuery("SELECT COALESCE(MAX(json_extract(frame_json, '$.n')), 0) AS n" +
        " FROM quest_command_outbox WHERE session_uuid = {:session} AND command_type = 'BUDDY_REBOOT'")
        .bind({ session: input.session_id }).one(maximum);
      if (maximum.n >= 0x7fffffff) throw questError(409, "OPERATION_SEQUENCE_EXHAUSTED");
      const frame = { v: 1, t: "BUDDY_REBOOT", id: key, s: input.session_id,
        to: input.hardware_id, n: maximum.n + 1 };
      const command = enqueueCommand(tx, input.session_id, frame,
        input.hardware_id === "*" ? "" : input.hardware_id);
      const response = { session_id: input.session_id, operation_id: key, command,
        targets, requested_at: new Date().toISOString() };
      const operation = newOperation(tx, key, input.session_id, user.id, input.action, requestHash);
      operation.set("result_json", JSON.stringify(response));
      tx.save(operation);
      result = response;
      return null;
    }
    if (session.getString("phase") !== "ASSIGNMENT") {
      throw questError(409, "INVALID_PHASE");
    }
    const assignment = assignmentFor(tx, input.session_id, input.hardware_id,
      session.getInt("assignment_rev"));
    if (!assignment) {
      throw questError(404, "NOT_FOUND");
    }
    const frame = makeAssignmentFromRecord(assignment, assignment.getString("command_id"));
    const command = enqueueCommand(tx, input.session_id, frame, input.hardware_id);
    const response = { session_id: input.session_id, command };
    const operation = newOperation(tx, key, input.session_id, user.id, input.action, requestHash);
    operation.set("result_json", JSON.stringify(response));
    tx.save(operation);
    result = response;
    return null;
  });
  return commandJson(e, result);
}

module.exports = {
  internal: {
    record, first, all, sessionByUuid, deviceFor, assignmentFor, teamRanks, publishPublic,
    eventReplay, createEvent, randomUuid, run, actor, body, idempotencyKey,
    priorOperation, newOperation, checkPhase, enqueueCommand, markBusinessAck,
    sessionConfig, startChapter, chooseStartChapter, directStartReady,
  },
  createSession: (e) => run(e, () => createSession(e)),
  transition: (e) => run(e, () => transition(e)),
  finalCommand: (e) => run(e, () => require(`${__hooks}/quest_final.js`).command(e)),
  adminCommand: (e) => run(e, () => adminCommand(e)),
  adminSnapshot: (e) => run(e, () => e.json(200, adminSnapshot(e))),
  assignmentPreview: (e) => run(e, () => e.json(200, assignmentPreview(e))),
  publicSnapshot: (e) => e.json(200, publicSnapshot()),
  teamAccess: (e) => run(e, () => createTeamAccess(e)),
  teamSnapshot: (e) => run(e, () => teamSnapshot(e)),
  submitTeamWord: (e) => run(e, () => submitTeamWord(e)),
  bridgeSnapshot: (e) => run(e, () => bridgeSnapshot(e)),
  bridgeOutbox: (e) => run(e, () => bridgeOutbox(e)),
  bridgeTransport: (e) => run(e, () => bridgeTransport(e)),
  processEvent: (e) => run(e, () => processEvent(e)),
};
