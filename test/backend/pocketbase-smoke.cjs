// Always uses disposable data. Never accepts a production URL or data directory.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");

const root = path.resolve(__dirname, "../../backend/pocketbase");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function command(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 120000, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // Do not include arguments: bootstrap commands contain disposable passwords.
    throw new Error(`${path.basename(file)} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function request(base, route, { status = 200, token, body, headers = {}, method } = {}) {
  const response = await fetch(`${base}${route}`, {
    method: method || (body ? "POST" : "GET"),
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: token } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const value = await response.json();
  assert.match(response.headers.get("content-type"), /^application\/json\b/);
  assert.equal(response.status, status, `${route}: ${JSON.stringify(value)}`);
  return value;
}

async function exercise(base, password, restarted) {
  await request(base, "/api/health");
  const superuser = await request(base, "/api/collections/_superusers/auth-with-password", {
    body: { identity: "smoke@example.invalid", password },
  });
  const token = superuser.token;
  if (!restarted) {
    assert.deepEqual(await request(base, "/api/quest/public/snapshot"), { session: null });
    const collections = await request(base, "/api/collections?perPage=100", { token });
    for (const name of ["quest_users", "quest_sessions", "quest_devices", "quest_teams",
      "quest_assignments", "quest_rounds", "quest_device_events", "quest_operations",
      "quest_command_outbox", "quest_team_capabilities", "quest_team_rate_limits"]) {
      const collection = collections.items.find((item) => item.name === name);
      assert.ok(collection, `Missing migration collection ${name}`);
      for (const rule of ["listRule", "viewRule", "createRule", "updateRule", "deleteRule"]) {
        assert.equal(collection[rule], null, `${name}.${rule} must stay locked`);
      }
    }
    const rateLimitCollection = await request(base, "/api/collections/quest_team_rate_limits", { token });
    assert.ok(rateLimitCollection.indexes.some((index) =>
      index.includes("idx_quest_team_rate_limits_session_team")));
    const teamsCollection = await request(base, "/api/collections/quest_teams", { token });
    assert.ok(teamsCollection.fields.some((field) => field.name === "word_completed_at"));
    const sessionsCollection = await request(base, "/api/collections/quest_sessions", { token });
    assert.ok(sessionsCollection.fields.some((field) => field.name === "teams_revealed" && field.type === "bool"));
    for (const role of ["quest_admin", "quest_bridge"]) {
      await request(base, "/api/collections/quest_users/records", {
        token, body: { email: `${role}@example.invalid`, password, passwordConfirm: password, role },
      });
    }
    await request(base, "/api/settings", {
      token, method: "PATCH", body: { meta: { appName: "Quest smoke encrypted settings" } },
    });
  }
  const settings = await request(base, "/api/settings", { token });
  assert.equal(settings.meta.appName, "Quest smoke encrypted settings");
  const authenticate = async (role) => (await request(base,
    "/api/collections/quest_users/auth-with-password", {
      body: { identity: `${role}@example.invalid`, password },
    })).token;
  const admin = await authenticate("quest_admin");
  const bridge = await authenticate("quest_bridge");
  await request(base, "/api/quest/bridge/snapshot", { status: 401 });
  await request(base, "/api/quest/bridge/snapshot", { token: admin, status: 403 });
  await request(base, "/api/quest/admin/session", {
    token: bridge, body: {}, status: 403,
  });
  if (!restarted) {
    const headers = { "Idempotency-Key": randomUUID() };
    const session = await request(base, "/api/quest/admin/session", {
      token: admin, body: { channel: 1 }, headers, status: 201,
    });
    assert.equal(session.phase, "REGISTRATION");
    assert.equal(session.phase_rev, 0);
    assert.deepEqual(await request(base, "/api/quest/admin/session", {
      token: admin, body: { channel: 1 }, headers, status: 201,
    }), session);
  }
  const snapshot = await request(base, "/api/quest/public/snapshot");
  assert.equal(snapshot.session.phase, "REGISTRATION");
  assert.equal(snapshot.counts.registered, restarted ? 70 : 0);
  assert.equal(snapshot.session.qr_visible, false);
  assert.equal(snapshot.session.teams_revealed, restarted);
  const bridgeSnapshot = await request(base, "/api/quest/bridge/snapshot", { token: bridge });
  assert.equal(bridgeSnapshot.session.session_id, snapshot.session.session_id);
  await request(base, "/api/quest/admin/snapshot?session_id=" + snapshot.session.session_id, { token: admin });
  await exerciseOutbox(base, { token, bridge, admin, session: snapshot.session.session_id, restarted });
  const current = await request(base, "/api/quest/public/snapshot");
  if (!restarted) {
    const shown = await request(base, "/api/quest/admin/transition", {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: snapshot.session.session_id, expected_phase_rev: current.session.phase_rev,
        action: "set_qr_visibility", visible: true },
    });
    assert.equal(shown.teams_revealed, true);
    const hidden = await request(base, "/api/quest/admin/transition", {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: snapshot.session.session_id, expected_phase_rev: shown.phase_rev,
        action: "set_qr_visibility", visible: false },
    });
    assert.equal(hidden.qr_visible, false);
    assert.equal(hidden.teams_revealed, true);
  } else {
    const reshown = await request(base, "/api/quest/admin/transition", {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: snapshot.session.session_id, expected_phase_rev: current.session.phase_rev,
        action: "set_qr_visibility", visible: true },
    });
    assert.equal(reshown.teams_revealed, true);
    await exerciseOperations(base, { token, admin, bridge });
  }
}

async function exerciseOutbox(base, { token, bridge, admin, session, restarted }) {
  const records = "/api/collections/quest_command_outbox/records";
  const create = (body) => request(base, records, { token, body });
  const patch = (id, body) => request(base, `${records}/${id}`, { token, body, method: "PATCH" });
  const outbox = (replay = false) => request(base,
    `/api/quest/bridge/outbox${replay ? "?replay=1" : ""}`, { token: bridge });
  const collection = await request(base, "/api/collections/quest_command_outbox", { token });
  assert.ok(collection.indexes.some((sql) => sql.includes("idx_quest_outbox_eligible")));
  assert.ok(collection.indexes.some((sql) => sql.includes("idx_quest_outbox_replay")));
  await request(base, "/api/quest/bridge/outbox", { status: 401 });
  await request(base, "/api/quest/bridge/outbox", { token: admin, status: 403 });

  if (!restarted) {
    // All 500 older rows precede the real HELLO responses in SQLite insertion order.
    for (let index = 0; index < 500; index++) {
      const frame = {
        v: 1, t: "HELLO_ACK", id: randomUUID(), s: session,
        to: "0000000000000000", b: "0000000000000001", q: index + 1, accepted: true,
      };
      const state = "driver_accepted";
      await create({
        operation_id: frame.id, usb_id: randomUUID(), session_uuid: index === 0 ? randomUUID() : session,
        command_type: frame.t, frame_json: JSON.stringify(frame), transport_status: state,
        offer_count: index % 5 >= 3 ? 3 : 0,
        business_status: index !== 0 && index % 5 === 0 ? "acknowledged" : "pending",
      });
    }
    for (let index = 0; index < 210; index++) {
      const frame = {
        v: 1, t: "HELLO", s: session, h: (index % 70).toString(16).padStart(16, "0"),
        b: "0000000000000001", q: Math.floor(index / 70) + 1, fw: "smoke",
      };
      const envelope = { v: 1, t: "RADIO_RX", source: "001122334455", duplicate: false, frame };
      const result = await request(base, "/api/quest/ingest/event", { token: bridge, body: envelope });
      assert.equal(result.accepted, true);
      assert.equal(result.duplicate, false);
      if (index === 0) {
        const duplicate = await request(base, "/api/quest/ingest/event", { token: bridge, body: envelope });
        assert.equal(duplicate.duplicate, true);
        assert.equal(duplicate.commands[0].id, result.commands[0].id);
        assert.equal(duplicate.commands[0].frame.id, result.commands[0].frame.id);
        assert.equal(JSON.stringify(duplicate.commands[0].frame), JSON.stringify(result.commands[0].frame));
      }
    }
  }

  const list = await request(base, `${records}?perPage=500&sort=+id`, { token });
  const next = await request(base, `${records}?perPage=500&page=2&sort=+id`, { token });
  const all = [...list.items, ...next.items];
  assert.equal(all.length, 710, "duplicates reuse the original outbox row");
  const replies = all.filter((row) => row.hardware_id);
  assert.equal(replies.length, 210);
  const expectedIds = new Set(replies.map((row) => row.usb_id));

  if (restarted) {
    const expired = replies.find((row) => row.offer_count === 1 &&
      Date.parse(row.last_offered_at) < Date.now());
    const leased = replies.find((row) => row.offer_count === 1 &&
      Date.parse(row.last_offered_at) > Date.now());
    assert.ok(expired);
    assert.ok(leased);
    const resumed = (await outbox()).commands;
    assert.deepEqual(resumed.map((item) => item.id), [expired.usb_id],
      "restart preserves live leases and retry exhaustion, and resumes an expired lease");
    assert.deepEqual(resumed[0].frame, JSON.parse(expired.frame_json));
    assert.deepEqual((await outbox()).commands, []);
    assert.deepEqual((await outbox(true)).commands, [], "replay never steals live leases or repeats accepted one-shot ACKs");
    for (const row of replies) await patch(row.id, { transport_status: "driver_accepted" });
    await exerciseAssignmentResend(base, { token, admin, bridge, session });
    return;
  }

  await patch(replies[0].id, { transport_status: "driver_error" });
  await patch(replies[1].id, { transport_status: "offered", last_offered_at: "" });
  await patch(replies[2].id, {
    transport_status: "offered", last_offered_at: new Date(Date.now() - 11000).toISOString(),
  });
  // Two overlapping polls must not both acquire the same automatic lease.
  const polls = await Promise.all([outbox(), outbox()]);
  const offered = polls.flatMap((result) => result.commands);
  assert.equal(offered.length, 210, "eligible commands beyond the historical window must all be offered");
  assert.deepEqual(new Set(offered.map((item) => item.id)), expectedIds);
  assert.equal(new Set(offered.map((item) => item.id)).size, offered.length);
  for (const item of offered) {
    const row = replies.find((entry) => entry.usb_id === item.id);
    assert.deepEqual(item.frame, JSON.parse(row.frame_json));
    assert.equal(JSON.stringify(item.frame), row.frame_json);
  }
  assert.deepEqual((await outbox()).commands, [], "active leases block automatic re-offers");
  const expired = new Date(Date.now() - 11000).toISOString();
  for (const row of replies) await patch(row.id, { last_offered_at: expired });
  assert.deepEqual((await outbox()).commands, offered, "retry preserves insertion order and USB/radio IDs");
  for (const row of replies) await patch(row.id, { last_offered_at: expired });
  assert.deepEqual((await outbox()).commands, offered, "third automatic offer remains eligible");
  for (const row of replies) await patch(row.id, { last_offered_at: expired });
  assert.deepEqual((await outbox()).commands, [], "automatic retries stop at three");
  const replay = (await outbox(true)).commands;
  assert.equal(replay.length, 210, "accepted one-shot responses are not replayed");
  assert.deepEqual(replay.filter((item) => expectedIds.has(item.id)), offered);
  const persisted = await request(base, `${records}/${replies[0].id}`, { token });
  assert.equal(persisted.offer_count, 1, "explicit recovery starts a new bounded delivery cycle");
  await patch(replies[0].id, { transport_status: "queued",
    last_offered_at: new Date(Date.now() - 11000).toISOString() });
  await patch(replies[1].id, { transport_status: "queued", last_offered_at: new Date().toISOString() });
  assert.deepEqual((await outbox()).commands.map((command) => command.id), [replies[0].usb_id],
    "missing final USB status expires after the existing lease, but live QUEUED is not replayed");
  const transportBody = { v: 1, t: "RADIO_TX_STATUS", id: replies[2].usb_id,
    attempt: 1, result: "DRIVER_ACCEPTED" };
  await request(base, "/api/quest/bridge/transport", { token: bridge, body: transportBody });
  const lateQueued = await request(base, "/api/quest/bridge/transport", { token: bridge,
    body: { v: 1, t: "RADIO_TX_RESULT", id: replies[2].usb_id, result: "QUEUED" } });
  assert.equal(lateQueued.transport_status, "driver_accepted");
  const lateError = await request(base, "/api/quest/bridge/transport", { token: bridge,
    body: { ...transportBody, result: "DRIVER_ERROR" } });
  assert.equal(lateError.transport_status, "driver_accepted");
  for (const row of replies) await patch(row.id, { transport_status: "driver_accepted" });
  await patch(replies[0].id, {
    transport_status: "offered", offer_count: 1, last_offered_at: new Date(Date.now() + 300000).toISOString(),
  });
  await patch(replies[1].id, {
    transport_status: "offered", offer_count: 1, last_offered_at: new Date(Date.now() - 11000).toISOString(),
  });
}

async function exerciseAssignmentResend(base, { token, admin, bridge, session }) {
  const transition = (action, expected_phase_rev) => request(base, "/api/quest/admin/transition", {
    token: admin, headers: { "Idempotency-Key": randomUUID() },
    body: { session_id: session, action, expected_phase_rev },
  });
  const current = await request(base, "/api/quest/public/snapshot");
  const closed = await transition("close_registration", current.session.phase_rev);
  const assigned = await transition("create_assignments", closed.phase_rev);
  assert.equal(assigned.participant_count, 70);
  assert.equal(assigned.command_count, 70);
  await request(base, "/api/quest/admin/transition", {
    token: admin, headers: { "Idempotency-Key": randomUUID() }, status: 409,
    body: { session_id: session, action: "start_game", expected_phase_rev: assigned.phase_rev },
  });
  const options = {
    token: admin, headers: { "Idempotency-Key": randomUUID() },
    body: { session_id: session, action: "resend_assignment",
      hardware_id: "0000000000000000", expected_phase_rev: assigned.phase_rev },
  };
  const resent = await request(base, "/api/quest/admin/command", options);
  assert.deepEqual(await request(base, "/api/quest/admin/command", options), resent);
  const filter = encodeURIComponent(`operation_id = '${resent.command.frame.id}'`);
  const rows = await request(base, `/api/collections/quest_command_outbox/records?filter=${filter}`, { token });
  assert.equal(rows.items.length, 1, "admin resend reuses the same USB and radio intention");
  for (const row of rows.items) {
    assert.equal(JSON.stringify(resent.command.frame), row.frame_json);
  }
  assert.equal(new Set(rows.items.map((row) => row.usb_id)).size, 1);
  const commands = (await request(base, "/api/quest/bridge/outbox", { token: bridge })).commands;
  assert.equal(commands.length, 70, "70 unique assignments, including the idempotent admin resend");
  assert.equal(JSON.stringify(commands.find((item) => item.id === resent.command.id).frame),
    JSON.stringify(resent.command.frame));

  const privateSnapshot = await request(base,
    `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
  assert.deepEqual(privateSnapshot.teams.map((team) => team.team_shape),
    ["circle", "square", "diamond", "circle", "square", "diamond", "circle", "square", "diamond", "circle"]);
  for (const assignment of privateSnapshot.assignments) {
    const device = privateSnapshot.devices.find((item) => item.hardware_id === assignment.hardware_id);
    const frame = {
      v: 1, t: "ASSIGN_ACK", s: session, h: assignment.hardware_id,
      b: device.boot_id, q: 20, rev: assignment.revision,
    };
    const result = await request(base, "/api/quest/ingest/event", {
      token: bridge, body: {
        v: 1, t: "RADIO_RX", source: "001122334455", duplicate: false, frame,
      },
    });
    assert.equal(result.accepted, true);
    if (assignment.hardware_id === "0000000000000000") {
      for (let retry = 0; retry < 6; retry++) {
        const duplicate = await request(base, "/api/quest/ingest/event", { token: bridge, body: frame });
        assert.equal(duplicate.duplicate, true);
        assert.equal(duplicate.commands[0].id, result.commands[0].id);
        assert.deepEqual(duplicate.commands[0].frame, result.commands[0].frame);
      }
      await request(base, "/api/quest/bridge/transport", { token: bridge, body: {
        v: 1, t: "RADIO_TX_STATUS", id: result.commands[0].id, attempt: 1, result: "DRIVER_ACCEPTED",
      } });
      const rearmed = await request(base, "/api/quest/ingest/event", { token: bridge, body: frame });
      assert.equal(rearmed.commands[0].id, result.commands[0].id);
      const ackRows = await request(base, `/api/collections/quest_command_outbox/records?filter=${
        encodeURIComponent(`usb_id = '${result.commands[0].id}'`)}`, { token });
      assert.equal(ackRows.items.length, 1);
      assert.equal(ackRows.items[0].transport_status, "pending");
    }
  }
  const started = await transition("start_game", assigned.phase_rev);
  const opened = started;
  assert.equal(opened.phase, "WORD");
  const publicSnapshot = await request(base, "/api/quest/public/snapshot");
  assert.equal(publicSnapshot.teams.length, 10);
  assert.deepEqual(publicSnapshot.teams.map(({ team_id, color, team_name, team_shape }) =>
    ({ team_id, color, team_name, team_shape })),
  privateSnapshot.teams.map(({ team_id, color, team_name, team_shape }) =>
    ({ team_id, color, team_name, team_shape })));
  assert.equal(publicSnapshot.session.qr_visible, false, "opening WORD does not reveal the hidden QR");
  assert.equal(publicSnapshot.session.teams_revealed, true, "opening WORD preserves the first reveal");
  assert.deepEqual(publicSnapshot.teams.map((team) => team.members), Array(10).fill(7));
  assert.doesNotMatch(JSON.stringify(publicSnapshot), /"word"\s*:|"hardware_id"\s*:|"token"\s*:/i);

  const access = async (color) => request(base, "/api/quest/team/access", {
    body: { session_id: session, color }, status: 201,
  });
  const firstAccess = await access(publicSnapshot.teams[0].color);
  const secondAccess = await access(publicSnapshot.teams[0].color);
  assert.notEqual(firstAccess.token, secondAccess.token);
  await request(base, "/api/quest/team/snapshot", { status: 401 });
  const teamRead = await request(base, "/api/quest/team/snapshot", {
    headers: { Authorization: `Bearer ${firstAccess.token}` },
  });
  assert.equal(teamRead.team.team_id, "T01");
  assert.equal(teamRead.team.team_shape, "circle");
  assert.doesNotMatch(JSON.stringify(teamRead), /"word"\s*:|"hardware_id"\s*:|"token"\s*:/i);

  const teamRecords = await request(base,
    `/api/collections/quest_teams/records?filter=${encodeURIComponent(`session_uuid = '${session}' && team_id = 'T01'`)}`,
    { token });
  const expectedWord = teamRecords.items[0].word;
  assert.match(expectedWord, /^[A-Z]{7}$/);
  const competitor = await access(publicSnapshot.teams[1].color);
  const submit = (tokenValue, word, key, status = 200) => request(base, "/api/quest/team/word", {
    status,
    headers: {
      Authorization: `Bearer ${tokenValue}`,
      "Idempotency-Key": key,
    },
    body: { session_id: session, expected_phase_rev: opened.phase_rev, word },
  });
  await request(base, "/api/quest/team/word", {
    status: 409,
    headers: {
      Authorization: `Bearer ${firstAccess.token}`,
      "Idempotency-Key": randomUUID(),
    },
    body: { session_id: session, expected_phase_rev: opened.phase_rev - 1, word: "X" },
  });
  const wrongKey = randomUUID();
  const wrong = await submit(competitor.token, "X", wrongKey, 422);
  assert.equal(wrong.error, "INVALID_WORD");
  assert.equal(wrong.attempts_remaining, 4);
  const wrongReplay = await submit(competitor.token, "X", wrongKey, 422);
  assert.equal(wrongReplay.duplicate, true);
  assert.equal(wrongReplay.attempts_remaining, 4);
  for (let attempt = 0; attempt < 4; attempt++) {
    await request(base, "/api/quest/team/word", {
      status: 422,
      headers: {
        Authorization: `Bearer ${competitor.token}`,
        "Idempotency-Key": randomUUID(),
      },
      body: { session_id: session, expected_phase_rev: opened.phase_rev, word: "X" },
    });
  }
  await request(base, "/api/quest/team/word", {
    token: undefined,
    status: 429,
    headers: {
      Authorization: `Bearer ${competitor.token}`,
      "Idempotency-Key": randomUUID(),
    },
    body: { session_id: session, expected_phase_rev: opened.phase_rev, word: "X" },
  });

  const competingKeys = [randomUUID(), randomUUID()];
  const competing = await Promise.allSettled(competingKeys.map((key, index) =>
    submit(index === 0 ? firstAccess.token : secondAccess.token, expectedWord, key)));
  assert.equal(competing.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(competing.filter((item) => item.status === "rejected").length, 1);
  const rejected = competing.find((item) => item.status === "rejected");
  assert.match(String(rejected.reason), /ALREADY_VALIDATED/);
  const afterValidation = await request(base, "/api/quest/public/snapshot");
  assert.equal(afterValidation.teams.filter((team) => team.word_validated).length, 1);
  assert.equal(afterValidation.teams.find((team) => team.team_id === "T01").state, "WORD_VALIDATED");
}

async function exerciseOperations(base, { token, admin, bridge }) {
  const privateRoute = (session) => `/api/quest/admin/snapshot?session_id=${session}`;
  const presenceVector = (process.env.SMOKE_CONTRACT_V1 ||
    fs.readFileSync(path.resolve(root, "../../test/fixtures/contract-v1.jsonl"), "utf8"))
    .trim().split(/\r?\n/).map(JSON.parse).find((frame) => frame.t === "PRESENCE");
  const presence = async (session, q) => {
    const snapshot = await request(base, privateRoute(session), { token: admin });
    const totals = async () => Promise.all(["quest_device_events", "quest_command_outbox"].map(async (name) =>
      (await request(base, `/api/collections/${name}/records?perPage=1`, { token })).totalItems));
    const before = await totals();
    for (const device of snapshot.devices) {
      const records = await request(base,
        `/api/collections/quest_devices/records?filter=${encodeURIComponent(`session_uuid = '${session}' && hardware_id = '${device.hardware_id}'`)}`,
        { token });
      const url = `/api/collections/quest_devices/records/${records.items[0].id}`;
      const frame = { ...presenceVector, s: session, h: device.hardware_id, b: device.boot_id, q };
      const ingest = (body) => request(base, "/api/quest/ingest/event", { token: bridge, body });
      assert.deepEqual(await ingest(frame), { accepted: true, duplicate: false, commands: [] });
      await request(base, url, { token, method: "PATCH", body: { last_seen_at: "2020-01-01T00:00:00Z" } });
      assert.deepEqual(await ingest(frame), { accepted: true, duplicate: true, commands: [] });
      assert.equal((await request(base, privateRoute(session), { token: admin })).devices
        .find((item) => item.hardware_id === device.hardware_id).online, false);
      assert.equal((await ingest({ ...frame, b: "ffffffffffffffff", q: q + 1 })).accepted, false);
      assert.equal((await ingest({ ...frame, q: q - 1 })).duplicate, true);
      assert.equal((await ingest({ ...frame, q: q + 1 })).accepted, true);
    }
    const after = await request(base, privateRoute(session), { token: admin });
    assert.ok(after.devices.every((device) => device.online));
    assert.deepEqual(after.assignments, snapshot.assignments);
    assert.deepEqual(await totals(), before, "Presence creates neither business events nor ACK/outbox rows");
  };
  const transition = (session, rev, action, extra = {}, status = 200, auth = admin, key = randomUUID()) =>
    request(base, "/api/quest/admin/transition", {
      token: auth, status, headers: { "Idempotency-Key": key },
      body: { session_id: session, expected_phase_rev: rev, action, ...extra },
    });
  for (const [scenario, count] of [4, 4, 5, 65].entries()) {
    const previous = (await request(base, "/api/quest/public/snapshot")).session;
    const ending = await transition(previous.session_id, previous.phase_rev, "archive_session", { reason: "Next disposable scenario" });
    assert.equal(ending.phase, "ENDING");
    assert.equal(ending.lifecycle.reason, "Next disposable scenario");
    assert.ok(ending.lifecycle.actor_id);
    const endingPublic = await request(base, "/api/quest/public/snapshot");
    assert.equal(endingPublic.session.ending.expected, ending.lifecycle.targets.length);
    assert.doesNotMatch(JSON.stringify(endingPublic), /hardware_id|actor_id|targets|acknowledged":\[/);
    await transition(previous.session_id, ending.phase_rev, "set_qr_visibility", { visible: true }, 409);
    await request(base, "/api/quest/ingest/event", { token: bridge, body: {
      v: 1, t: "SESSION_END_ACK", s: previous.session_id, h: ending.lifecycle.targets[0],
      b: "ffffffffffffffff", q: 900, id: randomUUID(),
    } }).then((result) => assert.equal(result.accepted, false));
    for (const [index, hardware] of ending.lifecycle.targets.entries()) {
      await request(base, "/api/quest/ingest/event", { token: bridge, body: {
        v: 1, t: "SESSION_END_ACK", s: previous.session_id, h: hardware,
        b: "ffffffffffffffff", q: 1000 + index, id: ending.lifecycle.end_id,
      } });
    }
    assert.equal((await request(base, "/api/quest/public/snapshot")).session, null);
    const oldHello = await request(base, "/api/quest/ingest/event", { token: bridge, body: {
      v: 1, t: "HELLO", s: previous.session_id, h: ending.lifecycle.targets[0],
      b: "0000000000000001", q: 1, fw: "operations-smoke",
    } });
    assert.equal(oldHello.accepted, false, "archived event replay cannot resurrect enrollment");
    if (scenario === 0) {
      const empty = await request(base, "/api/quest/admin/session", {
        token: admin, status: 201, headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 },
      });
      await transition(empty.session_id, 0, "archive_session", { reason: "No enrolled Buddy yet" });
      assert.equal((await request(base, "/api/quest/public/snapshot")).session, null);
      const commands = await request(base, "/api/quest/bridge/outbox", { token: bridge });
      const endCommand = commands.commands.find((item) => item.frame.t === "SESSION_END" &&
        item.frame.s === empty.session_id);
      assert.ok(endCommand, "empty-session finalization must not suppress END delivery");
      const endRows = await request(base,
        `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`usb_id = '${endCommand.id}'`)}`,
        { token });
      await request(base, `/api/collections/quest_command_outbox/records/${endRows.items[0].id}`, {
        token, method: "PATCH", body: { offer_count: 3, transport_status: "offered",
          last_offered_at: "2020-01-01T00:00:00Z" },
      });
      await request(base, "/api/quest/ingest/event", { token: bridge, body: {
        v: 1, t: "SYNC_REQUEST", s: empty.session_id, h: "0000000000000000",
        b: "ffffffffffffffff", q: 1, rev: 0,
      } });
      const retry = await request(base, "/api/quest/bridge/outbox", { token: bridge });
      assert.ok(retry.commands.some((item) => item.id === endCommand.id),
        "lost Gateway statuses cannot permanently exhaust the recovery intention");
    }
    const created = await request(base, "/api/quest/admin/session", {
      token: admin, status: 201, headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 },
    });
    const session = created.session_id;
    for (let i = 0; i < count; i++) {
      await request(base, "/api/quest/ingest/event", {
        token: bridge, body: { v: 1, t: "HELLO", s: session, h: i.toString(16).padStart(16, "0"),
          b: "0000000000000001", q: 1, fw: "operations-smoke" },
      });
      if (count === 4 && i < 3) {
        const refused = await transition(session, 0, "close_registration", {}, 422);
        assert.equal(refused.error, "UNSUPPORTED_PARTICIPANT_COUNT");
      }
    }
    if (scenario === 0 || count === 65) await presence(session, 100);
    if (scenario === 0) {
      const hardware = "0000000000000000";
      const newBoot = "0000000000000002";
      await request(base, "/api/quest/ingest/event", { token: bridge, body: {
        v: 1, t: "HELLO", s: session, h: hardware, b: newBoot, q: 1, fw: "reboot-presence",
      } });
      const frame = { ...presenceVector, s: session, h: hardware, b: newBoot, q: 2 };
      assert.deepEqual(await request(base, "/api/quest/ingest/event", { token: bridge, body: frame }),
        { accepted: true, duplicate: false, commands: [] });
      assert.equal((await request(base, "/api/quest/ingest/event", { token: bridge,
        body: { ...frame, b: "0000000000000001", q: 1000 } })).accepted, false);
    }
    const closed = await transition(session, 0, "close_registration");
    const preview = await request(base, `/api/quest/admin/assignment-preview?session_id=${session}`, { token: admin });
    assert.equal(preview.assignments.length, count);
    assert.equal(preview.teams[0].team_shape, "circle");
    assert.equal(preview.teams[0].word.length, count <= 7 ? count : 7);
    const assigned = await transition(session, closed.phase_rev, "create_assignments");
    const frozen = await request(base, privateRoute(session), { token: admin });
    assert.equal(frozen.teams[0].word, preview.teams[0].word);
    assert.equal(frozen.teams[0].team_shape, preview.teams[0].team_shape);
    assert.equal(frozen.teams_revealed, false, "a new session has not revealed its teams");
    assert.equal(frozen.assignments.length, count);
    for (const auth of [undefined, bridge]) {
      await request(base, privateRoute(session), { token: auth, status: auth ? 403 : 401 });
      await request(base, `/api/quest/admin/assignment-preview?session_id=${session}`,
        { token: auth, status: auth ? 403 : 401 });
    }
    await request(base, `/api/quest/admin/assignment-preview?session_id=${session}`, { token: admin, status: 409 });
    if (scenario === 0) {
      await presence(session, 200);
      for (const device of frozen.devices) {
        const result = await request(base, "/api/quest/ingest/event", {
          token: bridge, body: { v: 1, t: "ASSIGN_ACK", s: session, h: device.hardware_id,
            b: device.boot_id, q: 2, rev: 1 },
        });
        assert.equal(result.accepted, true);
      }
      const started = await transition(session, assigned.phase_rev, "start_game");
      assert.equal(started.phase, "WORD");
      assert.equal(started.qr_visible, false);
      assert.equal(started.teams_revealed, false, "starting the ball never reveals the teams");
      assert.equal(started.command_count, 1);
      for (const device of frozen.devices) {
        const result = await request(base, "/api/quest/ingest/event", {
          token: bridge, body: { v: 1, t: "GAME_START_ACK", s: session, h: device.hardware_id,
            b: device.boot_id, q: 3, rev: 1 },
        });
        assert.equal(result.accepted, true);
      }
      const normal = await request(base, privateRoute(session), { token: admin });
      await presence(session, 300);
      assert.equal(normal.forced_start, null);
      assert.deepEqual(normal.assignments, frozen.assignments);
      const starts = await request(base,
        `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`session_uuid = '${session}' && command_type = 'GAME_START'`)}`,
        { token });
      assert.equal(starts.items[0].business_status, "acknowledged");
      await transition(session, started.phase_rev, "open_word", {}, 409);
      await presence(session, 400);
      continue;
    }
    const ingest = (t, q, rev = 1) => request(base, "/api/quest/ingest/event", {
      token: bridge, body: { v: 1, t, s: session, h: "0000000000000000", b: "0000000000000001", q, rev },
    });
    assert.equal((await ingest("ASSIGN_ACK", 2)).accepted, true);
    const devices = await request(base,
      `/api/collections/quest_devices/records?filter=${encodeURIComponent(`session_uuid = '${session}' && hardware_id = '0000000000000000'`)}`,
      { token });
    await request(base, `/api/collections/quest_devices/records/${devices.items[0].id}`, {
      token, method: "PATCH", body: { last_seen_at: new Date(Date.now() - 60000).toISOString() },
    });
    const offline = await request(base, privateRoute(session), { token: admin });
    assert.equal(offline.devices[0].online, false);
    assert.equal(offline.devices[0].assignment_ack_rev, 1, "offline is not an ACK reset");
    assert.equal(offline.assignments[0].letter, frozen.assignments[0].letter);
    await transition(session, assigned.phase_rev, "start_game", {}, 409);
    await transition(session, assigned.phase_rev, "force_start_game", { reason: "Missing ACK incident", confirmed: false }, 400);
    await transition(session, assigned.phase_rev, "force_start_game", { reason: "short", confirmed: true }, 400);
    await transition(session, assigned.phase_rev, "force_start_game", { reason: "Missing ACK incident", confirmed: true }, 403, bridge);
    await transition(session, assigned.phase_rev, "set_qr_visibility", { visible: true }, 403, bridge);
    await transition(session, assigned.phase_rev, "set_qr_visibility", { visible: "true" }, 400);
    const realtime = count === 4 ? await subscribePublic(base) : null;
    const key = randomUUID();
    const incident = { reason: "Missing ACK incident", confirmed: true };
    const started = await transition(session, assigned.phase_rev, "force_start_game", incident, 200, admin, key);
    if (realtime) {
      const event = await realtime.next();
      assert.deepEqual(Object.keys(event).sort(), ["kind", "phase_rev", "session_id"]);
      assert.equal(event.kind, "force_start_game");
      assert.doesNotMatch(JSON.stringify(event), /word|letter|hardware|reason|incident|actor_id/);
    }
    assert.deepEqual(await transition(session, assigned.phase_rev, "force_start_game", incident, 200, admin, key), started);
    await transition(session, assigned.phase_rev, "force_start_game", { ...incident, reason: "Changed incident reason" }, 409, admin, key);
    assert.equal(started.incident.missing_assignment_ack_ids.length, count - 1);
    const after = await request(base, privateRoute(session), { token: admin });
    assert.deepEqual(after.assignments, frozen.assignments);
    assert.deepEqual(after.devices.map((d) => d.assignment_ack_rev), [1, ...Array(count - 1).fill(0)]);
    assert.deepEqual(after.forced_start, started.incident);
    assert.equal((await ingest("GAME_START_ACK", 3)).accepted, true);
    const startCommands = await request(base,
      `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`session_uuid = '${session}' && command_type = 'GAME_START'`)}`,
      { token });
    assert.equal(startCommands.items.length, 1, "forced retry creates one radio start intention");
    assert.equal(startCommands.items[0].business_status, "pending", "one Buddy does not ACK the whole broadcast");
    const opened = started;
    assert.equal((await request(base, "/api/quest/public/snapshot")).session.qr_visible, false);
    assert.equal((await request(base, "/api/quest/public/snapshot")).session.teams_revealed, false);
    assert.equal((await ingest("ASSIGN_ACK", 4, 2)).accepted, false);
    assert.equal((await ingest("ASSIGN_ACK", 5)).accepted, true, "late genuine ACK accepted in WORD");
    const unregisteredBoot = await request(base, "/api/quest/ingest/event", {
      token: bridge, body: { v: 1, t: "SYNC_REQUEST", s: session,
        h: "0000000000000001", b: "0000000000000002", q: 99, rev: 0 },
    });
    assert.equal(unregisteredBoot.accepted, false, "SYNC cannot silently replace the registered boot");
    await request(base, "/api/quest/ingest/event", {
      token: bridge, body: { v: 1, t: "HELLO", s: session,
        h: "0000000000000001", b: "0000000000000002", q: 1, fw: "smoke-reboot" },
    });
    const recovered = await request(base, "/api/quest/ingest/event", {
      token: bridge, body: { v: 1, t: "SYNC_REQUEST", s: session,
        h: "0000000000000001", b: "0000000000000002", q: 2, rev: 0 },
    });
    assert.equal(recovered.commands[0].frame.letter, frozen.assignments[1].letter);
    assert.equal(recovered.commands[1].frame.phase, "STARTED");
    const recoveryEvent = (t, q) => request(base, "/api/quest/ingest/event", {
      token: bridge, body: { v: 1, t, s: session, h: "0000000000000001",
        b: "0000000000000002", q, rev: 1 },
    });
    assert.equal((await recoveryEvent("GAME_START_ACK", 3)).accepted, false);
    assert.equal((await recoveryEvent("ASSIGN_ACK", 4)).accepted, true);
    assert.equal((await recoveryEvent("GAME_START_ACK", 5)).accepted, true);
    await transition(session, opened.phase_rev, "create_assignments", {}, 409);
    const revealKey = randomUUID();
    const shown = await transition(session, opened.phase_rev, "set_qr_visibility", { visible: true }, 200, admin, revealKey);
    assert.equal(shown.teams_revealed, true);
    assert.deepEqual(await transition(session, opened.phase_rev, "set_qr_visibility", { visible: true },
      200, admin, revealKey), shown);
    if (realtime) {
      let event;
      do { event = await realtime.next(); } while (event.kind !== "set_qr_visibility");
      assert.deepEqual(Object.keys(event).sort(), ["kind", "phase_rev", "session_id"]);
      assert.equal(event.phase_rev, shown.phase_rev);
      await realtime.close();
    }
    assert.equal((await request(base, "/api/quest/public/snapshot")).session.qr_visible, true);
    assert.equal((await request(base, "/api/quest/public/snapshot")).session.teams_revealed, true);
    await transition(session, shown.phase_rev - 1, "set_qr_visibility", { visible: false }, 409);
    const hidden = await transition(session, shown.phase_rev, "set_qr_visibility", { visible: false });
    assert.equal(hidden.teams_revealed, true);
    const publicState = await request(base, "/api/quest/public/snapshot");
    assert.equal(publicState.session.qr_visible, false);
    assert.equal(publicState.session.teams_revealed, true);
    assert.equal((await request(base, privateRoute(session), { token: admin })).teams_revealed, true);
    assert.doesNotMatch(JSON.stringify(publicState), /"word":|"letter":|"symbol":|"hardware_id":|"incident":|"reason":/);
    const access = await request(base, "/api/quest/team/access", {
      status: 201, body: { session_id: session, color: frozen.teams[0].color },
    });
    const team = await request(base, "/api/quest/team/snapshot", {
      headers: { Authorization: `Bearer ${access.token}` },
    });
    assert.doesNotMatch(JSON.stringify(team), /"word":|"letter":|"symbol":|"hardware_id":|"incident":|"reason":/);
    const wordKey = randomUUID();
    const validated = await request(base, "/api/quest/team/word", {
      headers: { Authorization: `Bearer ${access.token}`, "Idempotency-Key": wordKey },
      body: { session_id: session, expected_phase_rev: hidden.phase_rev, word: frozen.teams[0].word },
    });
    assert.equal(validated.accepted, true);
    const repeated = await request(base, "/api/quest/team/word", {
      headers: { Authorization: `Bearer ${access.token}`, "Idempotency-Key": wordKey },
      body: { session_id: session, expected_phase_rev: hidden.phase_rev, word: frozen.teams[0].word },
    });
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.accepted, true);
    const repeatedNewKey = await request(base, "/api/quest/team/word", {
      status: 409,
      token: "Bearer " + access.token,
      headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: hidden.phase_rev, word: frozen.teams[0].word },
    });
    assert.equal(repeatedNewKey.error, "ALREADY_VALIDATED");
    const teamRows = await request(base,
      `/api/collections/quest_teams/records?filter=${encodeURIComponent(`session_uuid = '${session}' && team_id = '${frozen.teams[0].team_id}'`)}`,
      { token });
    assert.equal(teamRows.items.length, 1);
    const completionAt = teamRows.items[0].word_completed_at;
    assert.ok(completionAt);
    const celebrations = await request(base,
      `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`session_uuid = '${session}' && command_type = 'CELEBRATE'`)}`,
      { token });
    const expectedMembers = frozen.assignments.filter((item) => item.team_id === frozen.teams[0].team_id);
    assert.equal(celebrations.items.length, expectedMembers.length);
    assert.deepEqual(celebrations.items.map((item) => item.hardware_id).sort(),
      expectedMembers.map((item) => item.hardware_id).sort());
    for (const row of celebrations.items) {
      const frame = JSON.parse(row.frame_json);
      assert.equal(frame.t, "CELEBRATE");
      assert.equal(frame.to, row.hardware_id);
      assert.equal(frame.color, frozen.teams[0].color);
      assert.equal(frame.duration_ms, 5000);
    }
    const publicAfterWin = await request(base, "/api/quest/public/snapshot");
    const publicWinner = publicAfterWin.teams.find((item) => item.team_id === frozen.teams[0].team_id);
    assert.equal(publicWinner.team_name, "Équipe Rouge");
    assert.equal(publicWinner.rank, 1);
    const restoredTeam = await request(base, "/api/quest/team/snapshot", {
      headers: { Authorization: `Bearer ${access.token}` },
    });
    assert.equal(restoredTeam.team.word_validated, true);
    assert.equal(restoredTeam.team.team_shape, "circle");
    assert.equal(restoredTeam.team.rank, 1);
    assert.equal(restoredTeam.team.team_name, "Équipe Rouge");
    assert.equal((await request(base,
      `/api/collections/quest_teams/records/${teamRows.items[0].id}`, { token })).word_completed_at, completionAt);

    const confirmedMembers = expectedMembers.filter((member) => after.devices
      .some((device) => device.hardware_id === member.hardware_id && device.assignment_ack_rev === 1));
    if (count === 4) {
      const retryRow = celebrations.items.find((item) => confirmedMembers.some((member) =>
        member.hardware_id === item.hardware_id));
      const retryFrame = JSON.parse(retryRow.frame_json);
      await request(base, `/api/collections/quest_command_outbox/records/${retryRow.id}`, {
        token, method: "PATCH", body: { transport_status: "driver_accepted", offer_count: 1,
          last_offered_at: new Date(Date.now() - 11000).toISOString() },
      });
      const recoveredCommands = await request(base, "/api/quest/bridge/outbox?limit=32", { token: bridge });
      const retried = recoveredCommands.commands.filter((item) => item.id === retryRow.usb_id);
      assert.equal(retried.length, 1);
      assert.deepEqual(retried[0].frame, retryFrame);
      assert.equal((await request(base, "/api/quest/bridge/outbox?limit=32", { token: bridge }))
        .commands.some((item) => item.id === retryRow.usb_id), false,
      "a live lease prevents retry amplification");
    }
    for (const [index, member] of confirmedMembers.entries()) {
      const row = celebrations.items.find((item) => item.hardware_id === member.hardware_id);
      const event = { v: 1, t: "CELEBRATE_ACK", s: session, h: member.hardware_id,
        b: "0000000000000001", q: 700 + index, rev: 1,
        id: JSON.parse(row.frame_json).id };
      const response = await request(base, "/api/quest/ingest/event", { token: bridge, body: event });
      assert.equal(response.accepted, true);
      const repeatedAck = await request(base, "/api/quest/ingest/event", { token: bridge, body: event });
      assert.equal(repeatedAck.duplicate, true);
      assert.equal(repeatedAck.commands[0].id, response.commands[0].id);
    }
    const celebrationRowsAfterAcks = await request(base,
      `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`session_uuid = '${session}' && command_type = 'CELEBRATE'`)}`,
      { token });
    assert.equal(celebrationRowsAfterAcks.items.length, expectedMembers.length,
      "repeated submissions and ACKs reuse the original per-member intentions");

    if (count === 65) {
      for (const [index, teamInfo] of frozen.teams.slice(1, 5).entries()) {
        const teamAccess = await request(base, "/api/quest/team/access", {
          status: 201, body: { session_id: session, color: teamInfo.color },
        });
        await request(base, "/api/quest/team/word", {
          headers: { Authorization: `Bearer ${teamAccess.token}`, "Idempotency-Key": randomUUID() },
          body: { session_id: session, expected_phase_rev: hidden.phase_rev, word: teamInfo.word },
        });
        const standings = await request(base, "/api/quest/public/snapshot");
        const winner = standings.teams.find((item) => item.team_id === teamInfo.team_id);
        assert.equal(winner.rank, index + 2);
      }
    }
    const final = await request(base, privateRoute(session), { token: admin });
    assert.equal(final.teams[0].word_validated, true);
    assert.deepEqual(final.assignments, frozen.assignments);
    const audit = await request(base,
      `/api/collections/quest_operations/records?filter=${encodeURIComponent(`session_uuid = '${session}' && action = 'force_start_game'`)}`,
      { token });
    assert.equal(audit.items.length, 1);
    assert.equal(audit.items[0].actor_id, started.incident.actor_id);
  }
}

async function subscribePublic(base) {
  const response = await fetch(`${base}/api/realtime`, { signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async () => {
    while (true) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const message = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = message.split("\n").filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim()).join("\n");
        if (data) return JSON.parse(data);
      } else {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, "SSE stream unexpectedly ended");
        buffer += decoder.decode(chunk.value, { stream: true }).replaceAll("\r\n", "\n");
      }
    }
  };
  const connected = await next();
  const subscribed = await fetch(`${base}/api/realtime`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: connected.clientId, subscriptions: ["quest/public"] }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(subscribed.status, 204);
  return { next, close: () => reader.cancel() };
}

async function waitReady(base, child) {
  let lastError;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`PocketBase exited (${child.exitCode || child.signalCode})`);
    }
    try {
      await request(base, "/api/quest/public/snapshot");
      return;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`PocketBase startup timeout: ${lastError}`);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function binarySmoke(binary, exerciseServer = exercise, { migrationsDir, beforeRestart } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "quest-pb-smoke-"));
  const password = randomBytes(24).toString("hex");
  const env = { ...process.env, ENCRYPTION: randomBytes(16).toString("hex") };
  const args = [`--dir=${directory}`, `--hooksDir=${path.join(root, "pb_hooks")}`,
    `--migrationsDir=${migrationsDir || path.join(root, "pb_migrations")}`, "--encryptionEnv=ENCRYPTION"];
  let child;
  let logs = "";
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
  }
  try {
    assert.match(command(binary, ["--version"]), /\b0\.40\.5\b/);
    command(binary, ["superuser", "upsert", "smoke@example.invalid", password, ...args], { env });
    const base = `http://127.0.0.1:${await freePort()}`;
    for (const restarted of [false, true]) {
      child = spawn(binary, ["serve", `--http=${base.slice(7)}`, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (chunk) => { logs += chunk; });
      child.stderr.on("data", (chunk) => { logs += chunk; });
      await waitReady(base, child);
      await exerciseServer(base, password, restarted);
      await stop();
      if (!restarted && beforeRestart) await beforeRestart();
    }
  } catch (error) {
    console.error(logs.replaceAll(password, "[redacted]"));
    throw error;
  } finally {
    await stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function dockerSmoke(image) {
  const name = `quest-pb-smoke-${randomBytes(8).toString("hex")}`;
  const volume = `${name}-data`;
  const password = randomBytes(24).toString("hex");
  const encryption = randomBytes(16).toString("hex");
  const docker = (args, options) => command("docker", args, options);
  let created = false;
  let volumeCreated = false;
  try {
    assert.match(docker(["run", "--rm", image, "--version"]), /\b0\.40\.5\b/);
    docker(["volume", "create", volume]);
    volumeCreated = true;
    docker(["run", "--rm", "-v", `${volume}:/pb_data`, "-e", `ENCRYPTION=${encryption}`,
      image, "superuser", "upsert", "smoke@example.invalid", password, "--dir=/pb_data",
      "--migrationsDir=/pb_migrations", "--encryptionEnv=ENCRYPTION"]);
    docker(["run", "-d", "--name", name, "-v", `${volume}:/pb_data`,
      "-e", `ENCRYPTION=${encryption}`, image, "serve", "--http=0.0.0.0:8090",
      "--dir=/pb_data", "--publicDir=/pb_public", "--hooksDir=/pb_hooks",
      "--migrationsDir=/pb_migrations", "--automigrate=true", "--encryptionEnv=ENCRYPTION"]);
    created = true;
    for (const restarted of [false, true]) {
      let healthy = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        const state = JSON.parse(docker(["inspect", "--format", "{{json .State}}", name]));
        assert.equal(state.Running, true, `PocketBase stopped: ${state.ExitCode}`);
        if (state.Health.Status === "healthy") { healthy = true; break; }
        await delay(1000);
      }
      assert.ok(healthy, "Docker healthcheck did not become healthy within 60 seconds");
      // Shares the server network namespace: works with a socket-mounted CI runner,
      // without assuming localhost points at the Docker host or exposing any port.
      docker(["run", "--rm", "-i", "--network", `container:${name}`,
        "-e", `SMOKE_PASSWORD=${password}`, "-e", `SMOKE_RESTARTED=${restarted}`,
        "-e", `SMOKE_CONTRACT_V1=${fs.readFileSync(path.resolve(root, "../../test/fixtures/contract-v1.jsonl"), "utf8")}`,
        "node:22-bookworm", "node", "-", "--client"], {
        input: fs.readFileSync(__filename, "utf8"),
      });
      if (!restarted) docker(["restart", name]);
    }
    assert.equal(docker(["exec", name, "sh", "-c",
      "test -f /pb_hooks/quest.pb.js && test -f /pb_migrations/1700000006_operational_qr.js && echo OK"]), "OK");
  } catch (error) {
    if (created) {
      console.error(docker(["logs", "--tail", "60", name]).replaceAll(password, "[redacted]"));
    }
    throw error;
  } finally {
    if (created) docker(["rm", "-f", name]);
    if (volumeCreated) docker(["volume", "rm", volume]);
  }
}

async function main() {
  const [mode, value] = process.argv.slice(2);
  if (mode === "--client") {
    await exercise("http://127.0.0.1:8090", process.env.SMOKE_PASSWORD, process.env.SMOKE_RESTARTED === "true");
  } else if (mode === "--image" && value) {
    await dockerSmoke(value);
  } else if (mode === "--binary" && value) {
    await binarySmoke(path.resolve(value));
  } else {
    throw new Error("Usage: node pocketbase-smoke.cjs --image IMAGE | --binary POCKETBASE_EXECUTABLE");
  }
  console.log("PASS: PocketBase 0.40.5, migrations, auth/privacy, 4/5/65/70 Buddies, forced start/audit, late ACK/recovery, QR persistence, word validation, outbox replay/restart");
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { binarySmoke, request };
