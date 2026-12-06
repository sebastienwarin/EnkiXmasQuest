// Uses real routes and HELLO/ACK ingestion against a disposable local database.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

const physical = "1.1.0-activation";
const virtual = "virtual-buddy-hub-06.3c.2d";
const boot = "1111111111111111";
const route = "/api/quest/race/admin/firmware";

async function main(binary) {
  let session, persisted;
  await binarySmoke(binary, async (url, password, restarted) => {
    const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    })).token;
    if (!restarted) for (const role of ["quest_admin", "quest_bridge", "quest_clock"]) {
      await request(url, "/api/collections/quest_users/records", {
        token: superuser, body: { email: `${role}@example.invalid`, role, password, passwordConfirm: password },
      });
    }
    const auth = async (role) => (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: `${role}@example.invalid`, password },
    })).token;
    const admin = await auth("quest_admin"), bridge = await auth("quest_bridge"), clock = await auth("quest_clock");
    const records = async (table) => (await request(url,
      `/api/collections/${table}/records?perPage=100&filter=${encodeURIComponent(`session_uuid='${session}'`)}`,
      { token: superuser })).items;
    const patch = (table, id, body) => request(url, `/api/collections/${table}/records/${id}`,
      { token: superuser, method: "PATCH", body });
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
    const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
    const send = (body, status = 200, key = randomUUID(), token = admin) =>
      request(url, route, { token, body, status, headers: { "Idempotency-Key": key } });
    const qualification = (state, allowlist) => ({
      session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.firmware_qualification.championship_rev,
      expected_duel_rev: state.firmware_qualification.duel_rev,
      duel_id: state.firmware_qualification.duel_id, allowlist,
      reason: "Disposable operator explicitly qualifies tested builds", confirmed: true,
    });
    if (restarted) {
      assert.deepEqual(await records("quest_operations"), persisted.operations);
      assert.deepEqual(await records("quest_duels"), persisted.duels);
      assert.deepEqual((await records("quest_sessions"))[0].config, persisted.config);
      assert.equal((await snapshot()).race.duel.reason, "PARTICIPANT_REBOOT");
      console.log("PASS: qualification audit, config and finished duel persist across restart");
      return;
    }
    await request(url, route, { body: {}, status: 401 });
    for (const token of [bridge, clock, superuser]) await send({}, 403, randomUUID(), token);
    session = (await request(url, "/api/quest/admin/session", { token: admin, status: 201,
      headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 } })).session_id;
    const hardware = Array.from({ length: 15 }, (_, i) => (i + 1).toString(16).padStart(16, "0"));
    for (const [i, h] of hardware.entries()) await ingest({
      v: 1, t: "HELLO", s: session, h, b: boot, q: 1, fw: i < 5 ? physical : virtual,
    });
    let state = await snapshot();
    assert.equal(state.firmware_qualification.editable, false);
    assert.deepEqual(state.firmware_qualification.allowlist, []);
    assert.deepEqual(state.firmware_qualification.observed, [
      { firmware: physical, hardware_ids: hardware.slice(0, 5) },
      { firmware: virtual, hardware_ids: hardware.slice(5) },
    ]);
    assert.deepEqual((await records("quest_devices")).map((d) => d.firmware).sort(),
      [...Array(5).fill(physical), ...Array(10).fill(virtual)].sort(), "HELLO values actually persisted");
    assert.equal((await send(qualification(state, [physical, virtual]), 409)).error, "QUALIFICATION_LOCKED");
    const transition = async (action, extra = {}) => request(url, "/api/quest/admin/transition", {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action, ...extra },
    });
    await transition("close_registration");
    await transition("create_assignments");
    const frozen = await snapshot();
    const late = frozen.teams.map((t) => frozen.assignments.find((a) => a.team_id === t.team_id));
    for (const a of frozen.assignments.filter((a) => !late.includes(a))) await ingest({
      v: 1, t: "ASSIGN_ACK", s: session, h: a.hardware_id, b: boot, q: 2, rev: frozen.assignment_rev,
    });
    await transition("force_start_game", { reason: "Disposable fixture keeps actual ASSIGN_ACKs pending", confirmed: true });
    state = await snapshot();
    assert.equal(state.firmware_qualification.editable, true, "WORD qualification is available before opening");
    assert.deepEqual(state.firmware_qualification.allowlist, [], "presence does not qualify firmware");
    for (const t of await records("quest_teams")) await patch("quest_teams", t.id, {
      state: "WORD_VALIDATED", word_completed_at: new Date().toISOString(),
    });
    await request(url, "/api/quest/race/admin/championship", {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: state.phase_rev, action: "open" },
    });
    const connection = { session_id: session, gb: "2222222222222222", instance_id: randomUUID() };
    const control = (action, body = {}) => request(url, `/api/quest/race/bridge/${action}`,
      { token: bridge, body: { ...connection, ...body } });
    await control("epoch", { last_r: 0,
      caps: { v: 2, t: "GATEWAY_CAPS", b: connection.gb, race: 2, ordered_rx: true } });
    const origin = Date.now() - 10000;
    let seq = 100;
    const renew = async () => {
      for (const h of hardware) await ingest({ v: 1, t: "PRESENCE", s: session, h, b: boot, q: seq++ });
      await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
      const probe = await control("probe");
      await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: probe.id,
        gb: connection.gb, ms: Date.now() - origin } });
      await control("health", { status: { v: 2, t: "RACE_RX_STATUS",
        gb: connection.gb, last_r: 0, ms: Date.now() - origin, lost: 0 } });
    };
    await renew();
    state = await snapshot();
    await request(url, "/api/quest/race/admin/duel", { token: admin,
      headers: { "Idempotency-Key": randomUUID() }, body: {
        session_id: session, expected_phase_rev: state.phase_rev,
        expected_championship_rev: state.race.snapshot_revision, expected_duel_rev: 0,
        fixture_id: state.race.calendar[0].fixture_id, action: "prepare",
      } });
    state = await snapshot();
    const active = () => state.race.private.duels.find((d) => d.id === state.race.duel.id);
    const duel = active();
    assert.equal(duel.participants.length, 10);
    assert.equal(state.firmware_qualification.editable, true);
    assert.ok(state.race.private.readiness_details.participants.every((p) => p.blockers.includes("RACE_ACK_MISSING")));
    const acknowledge = async (p) => ingest({ v: 2, t: "RADIO_RX", source: "112233445566",
      duplicate: false, gb: connection.gb,
      frame: { v: 2, t: "RACE_ACK", s: session, h: p.hardware_id, b: boot,
        q: seq++, n: p.n, id: p.command_id } });
    for (const p of duel.participants) assert.equal((await acknowledge(p)).accepted, true);
    state = await snapshot();
    assert.ok(active().participants.every((p) => p.acknowledged));
    assert.equal(state.race.duel.state, "PREPARING");
    assert.equal(state.race.private.readiness, "PARTICIPANTS_NOT_READY");
    assert.ok(state.race.private.readiness_details.participants.every((p) => p.blockers.includes("FIRMWARE_NOT_QUALIFIED")));
    const sessionRow = (await records("quest_sessions"))[0];
    const before = {
      duels: await records("quest_duels"), fixtures: await records("quest_race_fixtures"),
      assignments: await records("quest_assignments"), outbox: await records("quest_command_outbox"),
      standings: await records("quest_race_standings"),
    };
    const initial = qualification(state, [physical]);
    for (const body of [
      { ...initial, confirmed: false }, { ...initial, reason: "short" },
      { ...initial, allowlist: "*" }, { ...initial, allowlist: ["*"] },
      { ...initial, allowlist: [physical, physical] }, { ...initial, allowlist: [123] },
      { ...initial, extra: true },
    ]) assert.equal((await send(body, 400)).error, "BAD_REQUEST");
    assert.equal((await send({ ...initial, allowlist: ["unknown-not-observed"] }, 422)).error, "FIRMWARE_NOT_OBSERVED");
    await request(url, "/api/collections/quest_devices/records", { token: superuser, body: {
      session_uuid: randomUUID(), hardware_id: "ffffffffffffffff", boot_id: boot,
      firmware: "outside-session-only", enrolled: true, retained: true, state: "registered",
    } });
    assert.equal((await send({ ...initial, allowlist: ["outside-session-only"] }, 422)).error,
      "FIRMWARE_NOT_OBSERVED", "another session's device cannot qualify this session");
    for (const [key, value] of Object.entries({
      expected_phase_rev: initial.expected_phase_rev + 1,
      expected_championship_rev: initial.expected_championship_rev + 1,
      expected_duel_rev: initial.expected_duel_rev + 1,
      duel_id: "ffffffffffffffff",
    })) assert.equal((await send({ ...initial, [key]: value }, 409)).error, "STALE_REVISION");
    const partialKey = randomUUID();
    const duplicates = await Promise.all([send(initial, 200, partialKey), send(initial, 200, partialKey)]);
    const partial = duplicates[0];
    assert.deepEqual(duplicates[1], partial);
    assert.deepEqual(await send(initial, 200, partialKey), partial);
    assert.equal((await send({ ...initial, allowlist: [physical, virtual] }, 409, partialKey)).error, "IDEMPOTENCY_CONFLICT");
    state = await snapshot();
    assert.equal(state.firmware_qualification.championship_rev, initial.expected_championship_rev + 1);
    assert.equal(state.race.duel.state, "PREPARING");
    assert.ok(state.race.private.readiness_details.participants.some((p) =>
      p.firmware === virtual && p.blockers.includes("FIRMWARE_NOT_QUALIFIED")));
    const complete = qualification(state, [physical, virtual]);
    const concurrent = await Promise.all([randomUUID(), randomUUID()].map(async (key) => {
      const response = await fetch(`${url}${route}`, { method: "POST",
        headers: { Authorization: admin, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(complete), signal: AbortSignal.timeout(5000) });
      return { status: response.status, body: await response.json() };
    }));
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
    assert.equal(concurrent.find((r) => r.status === 409).body.error, "STALE_REVISION");
    for (const [table, key] of [
      ["quest_duels", "duels"], ["quest_race_fixtures", "fixtures"], ["quest_assignments", "assignments"],
      ["quest_command_outbox", "outbox"], ["quest_race_standings", "standings"],
    ]) assert.deepEqual(await records(table), before[key], `${table} unchanged by qualification`);
    assert.deepEqual((await records("quest_sessions"))[0].config,
      { assignment_ack_required: true, start_chapter: "CHALLENGE_1",
        race_firmware_allowlist: [physical, virtual] });
    const audits = (await records("quest_operations")).filter((op) => op.action === "race_qualify_firmware");
    assert.equal(audits.length, 2);
    assert.ok(audits.every((op) => op.actor_id && op.request_hash));
    assert.deepEqual(JSON.parse(audits.find((op) => op.idempotency_key === partialKey).result_json), partial);
    assert.deepEqual(partial.qualification.observed, [{ firmware: physical, hardware_ids: hardware.slice(0, 5) }]);
    state = await snapshot();
    assert.equal(state.race.duel.state, "PREPARING", "full allowlist never invents assignment ACKs");
    assert.ok(state.race.private.readiness_details.participants.some((p) =>
      p.blockers.includes("ASSIGNMENT_ACK_MISSING") && !p.assignment_confirmed));
    for (const a of late) assert.equal((await ingest({
      v: 1, t: "ASSIGN_ACK", s: session, h: a.hardware_id, b: boot, q: seq++, rev: frozen.assignment_rev,
    })).accepted, true);
    await renew();
    state = await snapshot();
    assert.equal(state.race.duel.state, "READY", "late real ASSIGN_ACK recovers the same prepared duel");
    assert.equal(state.race.duel.id, duel.id);
    assert.ok(active().participants.some((p) => !p.assignment_confirmed), "historical flags were not rewritten");
    assert.ok(state.race.private.readiness_details.participants.every((p) => p.assignment_confirmed && !p.blockers.length));
    assert.deepEqual(active().lanes.map((l) => l.sequence), duel.lanes.map((l) => l.sequence));
    const start = async (status = 503) => {
      const current = await snapshot();
      return request(url, "/api/quest/race/admin/duel", { token: admin, status,
        headers: { "Idempotency-Key": randomUUID() }, body: {
          session_id: session, expected_phase_rev: current.phase_rev,
          expected_championship_rev: current.race.snapshot_revision,
          expected_duel_rev: current.race.duel.rev, duel_id: duel.id, action: "start",
        } });
    };
    const target = duel.participants[0];
    const device = (await records("quest_devices")).find((d) => d.hardware_id === target.hardware_id);
    const assignment = (await records("quest_assignments")).find((a) => a.hardware_id === target.hardware_id);
    const assertBlocker = async (table, row, body, restore, code) => {
      await patch(table, row.id, body);
      const current = await snapshot();
      assert.ok(current.race.private.readiness_details.participants.find((p) =>
        p.hardware_id === target.hardware_id).blockers.includes(code), code);
      assert.equal(current.race.private.readiness, "PARTICIPANTS_NOT_READY");
      assert.equal((await start()).error, "RACE_NOT_READY");
      await patch(table, row.id, restore);
    };
    await assertBlocker("quest_devices", device, { boot_id: "3333333333333333" }, { boot_id: boot }, "BOOT_MISMATCH");
    await assertBlocker("quest_devices", device, { assignment_ack_rev: 2 },
      { assignment_ack_rev: 1 }, "ASSIGNMENT_ACK_REVISION_MISMATCH");
    await assertBlocker("quest_devices", device, { last_seen_at: new Date(Date.now() - 16000).toISOString() },
      { last_seen_at: new Date().toISOString() }, "PRESENCE_EXPIRED");
    await assertBlocker("quest_devices", device, { last_seen_at: new Date(Date.now() + 60000).toISOString() },
      { last_seen_at: new Date().toISOString() }, "PRESENCE_IN_FUTURE");
    await assertBlocker("quest_devices", device, { last_seen_at: "" },
      { last_seen_at: new Date().toISOString() }, "PRESENCE_INVALID");
    await assertBlocker("quest_assignments", assignment, { symbol: assignment.symbol === 7 ? 1 : 7 },
      { symbol: assignment.symbol }, "SYMBOL_MISMATCH");
    await assertBlocker("quest_assignments", assignment, { team_id: "other" },
      { team_id: assignment.team_id }, "TEAM_MISMATCH");
    await assertBlocker("quest_assignments", assignment, { assignment_rev: 2 },
      { assignment_rev: 1 }, "ASSIGNMENT_REVISION_MISMATCH");
    await assertBlocker("quest_assignments", assignment, { active: false },
      { active: true }, "ASSIGNMENT_MISSING");
    await ingest({ v: 1, t: "HELLO", s: session, h: target.hardware_id, b: boot, q: seq++, fw: "unknown-now-observed" });
    state = await snapshot();
    assert.ok(state.firmware_qualification.observed.some((g) => g.firmware === "unknown-now-observed"));
    assert.ok(!state.firmware_qualification.allowlist.includes("unknown-now-observed"));
    assert.ok(state.race.private.readiness_details.participants.find((p) =>
      p.hardware_id === target.hardware_id).blockers.includes("FIRMWARE_NOT_QUALIFIED"));
    await start();
    await ingest({ v: 1, t: "HELLO", s: session, h: target.hardware_id, b: boot, q: seq++, fw: device.firmware });
    await patch("quest_sessions", sessionRow.id, { config: {
      assignment_ack_required: true, start_chapter: "CHALLENGE_1", race_firmware_allowlist: physical,
    } });
    state = await snapshot();
    assert.equal(state.firmware_qualification.config_valid, false);
    assert.deepEqual(state.race.private.readiness_details.configuration_blockers, ["INVALID_FIRMWARE_ALLOWLIST"]);
    assert.equal((await send(qualification(state, [physical, virtual]), 422)).error, "INVALID_FIRMWARE_CONFIG");
    await patch("quest_sessions", sessionRow.id,
      { config: { assignment_ack_required: true, start_chapter: "CHALLENGE_1",
        race_firmware_allowlist: [physical, virtual] } });
    await renew();
    const ingress = (await records("quest_race_ingress"))[0], original = JSON.parse(ingress.data_json);
    for (const [fault, code, detail] of [
      [{ compatible: false }, "TRANSPORT_UNHEALTHY", "LANE_INCOMPATIBLE"], [{ lost: 1 }, "TRANSPORT_UNHEALTHY", "RX_LOSS"],
      [{ lost: 4, lost_baseline: 3 }, "TRANSPORT_UNHEALTHY", "RX_LOSS"],
      [{ incident: { reason: "DROPPED", r: 1, at: Date.now() } }, "TRANSPORT_UNHEALTHY", "TRANSPORT_INCIDENT"],
      [{ health_at: Date.now() - 4000 }, "TRANSPORT_UNHEALTHY", "HEALTH_STALE"],
      [{ lease_until: Date.now() - 1 }, "TRANSPORT_UNHEALTHY", "LEASE_EXPIRED"],
      [{ calibration: null }, "CLOCK_INVALID", "CLOCK_MISSING"],
      [{ high_r: 1, gap_since: Date.now() - 2100 }, "RX_GAP", "RX_GAP"],
      [{ high_r: 1, gap_since: Date.now() }, "RX_PENDING", "RX_PENDING"],
    ]) {
      await patch("quest_race_ingress", ingress.id, { data_json: JSON.stringify({ ...original, ...fault }) });
      state = await snapshot();
      assert.equal(state.race.private.readiness, "TRANSPORT_NOT_READY");
      assert.equal(state.race.private.readiness_details.transport_reason, code);
      assert.equal(state.race.private.readiness_details.transport_detail.code, detail);
      assert.equal(state.race.private.readiness_details.participants.length, 10);
      await start();
    }
    // A historical loss absorbed by the baseline no longer blocks; only new losses do.
    await patch("quest_race_ingress", ingress.id, { data_json: JSON.stringify({ ...original, lost: 3, lost_baseline: 3 }) });
    assert.notEqual((await snapshot()).race.private.readiness_details.transport_reason, "TRANSPORT_UNHEALTHY");
    await patch("quest_race_ingress", ingress.id, { data_json: JSON.stringify(original) });
    const clockRow = (await request(url, "/api/collections/quest_race_clock/records", { token: superuser })).items[0];
    await patch("quest_race_clock", clockRow.id, { last_tick: Date.now() - 3000 });
    assert.equal((await snapshot()).race.private.readiness_details.transport_reason, "WATCHDOG_UNAVAILABLE");
    await start();
    await renew();
    state = await snapshot();
    await send(qualification(state, []));
    state = await snapshot();
    assert.deepEqual(state.firmware_qualification.allowlist, []);
    assert.equal(state.race.private.readiness, "PARTICIPANTS_NOT_READY", "explicit revocation remains effective in READY");
    await start();
    await send(qualification(state, [physical, virtual]));
    await renew();
    await start(200);
    state = await snapshot();
    assert.equal(state.race.duel.state, "RUNNING");
    assert.equal(state.firmware_qualification.editable, false);
    assert.equal((await send(qualification(state, []), 409)).error, "QUALIFICATION_LOCKED");
    await ingest({ v: 1, t: "HELLO", s: session, h: target.hardware_id,
      b: "4444444444444444", q: 1, fw: device.firmware });
    state = await snapshot();
    assert.equal(state.race.duel.reason, "PARTICIPANT_REBOOT");
    assert.equal(state.race.duel.valid, false);
    const publicView = await request(url, "/api/quest/public/snapshot");
    assert.doesNotMatch(JSON.stringify(publicView), /firmware_qualification|readiness_details|hardware_ids|"firmware"/);
    persisted = { operations: await records("quest_operations"), duels: await records("quest_duels"),
      config: (await records("quest_sessions"))[0].config };
    console.log("PASS: observed != qualified; absent/partial/full/unknown allowlists, PREPARING recovery, late real ACK, diagnostics, transport/clock/watchdog locks, reboot, idempotency and revision conflicts");
  });
  await auditCapacity(binary);
}

async function auditCapacity(binary) {
  let session, response, body, key;
  await binarySmoke(binary, async (url, password, restarted) => {
    const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    })).token;
    if (!restarted) for (const role of ["quest_admin", "quest_bridge"]) {
      await request(url, "/api/collections/quest_users/records", { token: superuser,
        body: { email: `${role}@example.invalid`, role, password, passwordConfirm: password } });
    }
    const auth = async (role) => (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: `${role}@example.invalid`, password },
    })).token;
    const admin = await auth("quest_admin"), bridge = await auth("quest_bridge");
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
    const send = () => request(url, route, { token: admin, body, headers: { "Idempotency-Key": key } });
    if (restarted) {
      assert.deepEqual(await send(), response);
      assert.deepEqual((await snapshot()).firmware_qualification.allowlist, body.allowlist);
      console.log("PASS: 70-version audit exceeds legacy 4096 limit and persists/replays without truncation");
      return;
    }
    session = (await request(url, "/api/quest/admin/session", { token: admin, status: 201,
      headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 } })).session_id;
    const versions = Array.from({ length: 70 }, (_, i) => `capacity-fixture-${i.toString().padStart(2, "0")}`.padEnd(32, "x"));
    for (const [i, fw] of versions.entries()) await request(url, "/api/quest/ingest/event", {
      token: bridge, body: { v: 1, t: "HELLO", s: session, b: boot, q: 1,
        h: (i + 1).toString(16).padStart(16, "0"), fw },
    });
    for (const action of ["close_registration", "create_assignments", "force_start_game"]) {
      await request(url, "/api/quest/admin/transition", { token: admin,
        headers: { "Idempotency-Key": randomUUID() }, body: {
          session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action,
          ...(action === "force_start_game" ? { reason: "Disposable audit-capacity fixture only", confirmed: true } : {}),
        } });
    }
    const state = await snapshot();
    assert.equal(state.firmware_qualification.observed.length, 70);
    body = { session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.firmware_qualification.championship_rev,
      expected_duel_rev: 0, duel_id: null, allowlist: versions,
      reason: "Explicit disposable qualification verifies bounded audit capacity", confirmed: true };
    key = randomUUID();
    response = await send();
    assert.ok(JSON.stringify(response).length > 4096);
    assert.equal(response.qualification.observed.length, 70);
    assert.deepEqual(await send(), response);
    const operations = (await request(url, `/api/collections/quest_operations/records?perPage=100&filter=${
      encodeURIComponent(`session_uuid='${session}' && action='race_qualify_firmware'`)}`, { token: superuser })).items;
    assert.equal(operations.length, 1);
    assert.deepEqual(JSON.parse(operations[0].result_json), response);
  });
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
