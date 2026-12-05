const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

const boot = "1111111111111111";
const firmware = "s1-qualified-physical";
const raceRoute = "/api/quest/race/admin/championship";
const finalRoute = "/api/quest/final/admin/command";
const reason = "Recette du départ direct";

async function revealRestart(binary) {
  let saved;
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
    const mutation = (route, body, status = 200, key = randomUUID()) => request(url, route, {
      token: admin, body, status, headers: { "Idempotency-Key": key },
    });
    const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${saved.session}`, { token: admin });
    if (!restarted) {
      const created = await mutation("/api/quest/admin/session", { channel: 1 }, 201);
      saved = { session: created.session_id, hardware: Array.from({ length: 5 }, (_, i) =>
        (i + 1).toString(16).padStart(16, "0")) };
      for (const hardware of saved.hardware) await ingest({
        v: 1, t: "HELLO", s: saved.session, h: hardware, b: boot, q: 1, fw: firmware,
      });
      for (const action of ["close_registration", "create_assignments"]) {
        await mutation("/api/quest/admin/transition", { session_id: saved.session,
          expected_phase_rev: (await snapshot()).phase_rev, action });
      }
      for (const hardware of saved.hardware) assert.equal((await ingest({
        v: 1, t: "ASSIGN_ACK", s: saved.session, h: hardware, b: boot, q: 2, rev: 1,
      })).accepted, true);
      saved.body = { session_id: saved.session, expected_phase_rev: (await snapshot()).phase_rev,
        action: "begin_final_direct", reason, confirmed: true };
      saved.key = randomUUID();
      saved.response = await mutation(finalRoute, saved.body, 200, saved.key);
      assert.equal(saved.response.final.stage, "REVEAL");
      return;
    }
    let state = await snapshot();
    assert.equal(state.final.stage, "REVEAL");
    assert.equal(state.final.entry, "DIRECT");
    assert.equal(state.final.final_rev, 1);
    assert.equal(state.race, null);
    assert.deepEqual(await mutation(finalRoute, saved.body, 200, saved.key), saved.response);
    const restartedBoot = "4444444444444444";
    assert.equal((await ingest({ v: 1, t: "HELLO", s: saved.session, h: saved.hardware[0],
      b: restartedBoot, q: 1, fw: firmware })).accepted, true);
    assert.equal((await ingest({ v: 1, t: "ASSIGN_ACK", s: saved.session, h: saved.hardware[0],
      b: restartedBoot, q: 2, rev: 1 })).accepted, true);
    const waiting = await ingest({ v: 1, t: "SYNC_REQUEST", s: saved.session, h: saved.hardware[0],
      b: restartedBoot, q: 3, rev: 1 });
    assert.ok(waiting.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
      item.frame.phase === "SEQUENCE" && item.frame.mode === "WAIT"));
    await delay(Math.max(0, Date.parse(state.final.deadline_at) - Date.now() + 50));
    await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
    state = await snapshot();
    assert.equal(state.final.stage, "ORIENTATION");
    assert.equal(state.final.final_rev, 2);
    const orient = await ingest({ v: 1, t: "SYNC_REQUEST", s: saved.session, h: saved.hardware[0],
      b: restartedBoot, q: 4, rev: 1 });
    assert.ok(orient.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
      item.frame.phase === "FINAL" && item.frame.mode === "ORIENT"));
    const locked = await ingest({ v: 1, t: "ORIENTATION_LOCKED", s: saved.session,
      h: saved.hardware[0], b: restartedBoot, q: 5, rev: 1, final_rev: state.final.final_rev });
    assert.equal(locked.accepted, true);
    assert.ok(locked.commands.some((item) => item.frame?.t === "EVENT_ACK" && item.frame.accepted));
    assert.equal((await snapshot()).final.validated, 1);
    console.log("PASS: direct REVEAL N=5 survives restart, resynchronizes and advances by server watchdog");
  });
}

async function main(binary) {
  const archivedFinals = [];
  let persistedRace;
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
    let session;
    const records = async (table) => {
      const items = [];
      let page = 1, totalPages;
      do {
        const result = await request(url,
          `/api/collections/${table}/records?perPage=200&page=${page}&filter=${encodeURIComponent(`session_uuid='${session}'`)}`,
          { token: superuser });
        items.push(...result.items);
        totalPages = result.totalPages;
        page++;
      } while (page <= totalPages);
      return items;
    };
    const patch = (table, id, body) => request(url, `/api/collections/${table}/records/${id}`,
      { token: superuser, method: "PATCH", body });
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
    const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
    const mutation = (path, body, status = 200, key = randomUUID(), token = admin) => request(url, path, {
      token, status, body, headers: { "Idempotency-Key": key },
    });
    const transition = async (action, extra = {}) => mutation("/api/quest/admin/transition", {
      session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action, ...extra,
    });
    const directBody = async (action, extra = {}) => ({
      session_id: session, expected_phase_rev: (await snapshot()).phase_rev,
      action, reason, confirmed: true, ...extra,
    });
    const finalAction = async (action, extra = {}) => {
      const state = await snapshot();
      return mutation(finalRoute, { session_id: session, expected_phase_rev: state.phase_rev,
        expected_final_rev: state.final.final_rev, action, ...extra });
    };
    const sync = async (hardware, q) => ingest({
      v: 1, t: "SYNC_REQUEST", s: session, h: hardware, b: boot, q, rev: 1,
    });
    const verifyPublic = async (chapter) => {
      const state = await request(url, "/api/quest/public/snapshot");
      assert.equal(state.session.start_chapter, chapter);
      assert.doesNotMatch(JSON.stringify(state),
        /"word":|"letter":|"hardware_id":|"firmware_profile":|"allowlist":|"qualified_by":|"reason":|"participants":/);
      return state;
    };
    const archive = async () => {
      const ending = await transition("archive_session", { reason: "Archivage de la recette jetable" });
      for (const [index, hardware] of ending.lifecycle.targets.entries()) await ingest({
        v: 1, t: "SESSION_END_ACK", s: session, h: hardware, b: boot,
        q: 10000 + index, id: ending.lifecycle.end_id,
      });
      assert.equal((await request(url, "/api/quest/public/snapshot")).session, null);
    };
    const createAssigned = async (count) => {
      const created = await mutation("/api/quest/admin/session",
        { channel: 1, firmware_profile: "physical_event" }, 201);
      session = created.session_id;
      const invalid = await mutation(finalRoute, await directBody("begin_final_direct"), 409);
      assert.equal(invalid.error, "INVALID_PHASE");
      for (let index = 1; index <= count; index++) await ingest({
        v: 1, t: "HELLO", s: session, h: index.toString(16).padStart(16, "0"), b: boot, q: 1, fw: firmware,
      });
      await transition("close_registration");
      await transition("create_assignments");
      const frozen = await snapshot();
      assert.equal(frozen.assignments.length, count);
      return { created, frozen };
    };
    const acknowledgeAssignments = async (assignments) => {
      for (const item of assignments) assert.equal((await ingest({
        v: 1, t: "ASSIGN_ACK", s: session, h: item.hardware_id, b: boot, q: 2, rev: 1,
      })).accepted, true);
    };
    const assertCalendar = (state, count) => {
      assert.equal(state.race.calendar.length, count);
      assert.equal(state.race.standings.length, count);
      for (const team of state.teams) {
        const fixtures = state.race.calendar.filter((f) => f.team_a === team.team_id || f.team_b === team.team_id);
        assert.equal(fixtures.length, 2);
        const opponents = fixtures.map((f) => f.team_a === team.team_id ? f.team_b : f.team_a);
        assert.equal(new Set(opponents).size, 2);
      }
    };

    if (restarted) {
      for (const item of archivedFinals) {
        session = item.session;
        const row = (await records("quest_sessions"))[0];
        assert.equal(row.phase, "ARCHIVED");
        assert.deepEqual(row.config, item.config);
        assert.equal(row.final_json, item.final);
        const restored = await snapshot();
        assert.equal(restored.start_chapter, "FINAL");
        assert.equal(restored.final.entry, "DIRECT");
        assert.equal(restored.final.stage, "TREE");
        assert.equal((await records("quest_operations")).filter((op) => op.action === "final_begin_direct").length, 1);
        assert.equal((await records("quest_race_fixtures")).length, 0);
      }
      session = persistedRace.session;
      const restored = await snapshot();
      assert.equal(restored.phase, "SEQUENCE");
      assert.equal(restored.start_chapter, "CHALLENGE_2");
      assert.equal(restored.started_at, "");
      assert.deepEqual(restored.skipped_chapters, ["CHALLENGE_1"]);
      assertCalendar(restored, 10);
      assert.ok(restored.race.standings.every((row) => row.bonus === 0 && row.played === 0));
      assert.equal(restored.championship_entry.sync_queued, 70);
      assert.deepEqual(await mutation(raceRoute, persistedRace.enterBody, 200, persistedRace.enterKey),
        persistedRace.enterResponse);
      assert.deepEqual(await mutation(raceRoute, persistedRace.openBody, 200, persistedRace.openKey),
        persistedRace.openResponse);
      const rebootedHardware = restored.assignments[0].hardware_id, restartedBoot = "4444444444444444";
      assert.equal((await ingest({ v: 1, t: "HELLO", s: session, h: rebootedHardware,
        b: restartedBoot, q: 1, fw: firmware })).accepted, true);
      assert.equal((await ingest({ v: 1, t: "ASSIGN_ACK", s: session, h: rebootedHardware,
        b: restartedBoot, q: 2, rev: 1 })).accepted, true);
      const resync = await ingest({ v: 1, t: "SYNC_REQUEST", s: session, h: rebootedHardware,
        b: restartedBoot, q: 3, rev: 1 });
      assert.ok(resync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
        item.frame.phase === "SEQUENCE" && item.frame.mode === "WAIT"));
      assert.equal((await records("quest_command_outbox")).filter((row) => row.command_type === "GAME_START").length, 0);
      await verifyPublic("CHALLENGE_2");
      console.log("PASS: direct race and four archived direct finals persist and resynchronize after PocketBase restart");
      return;
    }

    // An empty automatic profile must remain empty after catalog qualification and block READY.
    let setup = await createAssigned(15);
    assert.deepEqual(setup.created.firmware_application.allowlist, []);
    await mutation("/api/quest/admin/firmware-catalog", {
      action: "qualify", firmware, usage: "physical", expected_rev: 0,
      reason: "Qualification réelle du banc de recette", confirmed: true,
    });
    await acknowledgeAssignments(setup.frozen.assignments.slice(0, -1));
    const waitingBody = await directBody("enter_championship");
    assert.equal((await mutation(raceRoute, waitingBody, 409)).error, "ASSIGNMENT_ACKS_PENDING");
    await acknowledgeAssignments(setup.frozen.assignments.slice(-1));
    const sessionRow = (await records("quest_sessions"))[0];
    const guardedRace = await directBody("enter_championship");
    const guardedFinal = await directBody("begin_final_direct");
    await mutation(raceRoute, guardedRace, 401, randomUUID(), null);
    await mutation(finalRoute, guardedFinal, 401, randomUUID(), null);
    await mutation(raceRoute, guardedRace, 403, randomUUID(), bridge);
    await mutation(finalRoute, guardedFinal, 403, randomUUID(), bridge);
    for (const bad of [{ confirmed: false }, { reason: "court" }, { reason: "x".repeat(241) }]) {
      assert.equal((await mutation(raceRoute, await directBody("enter_championship", bad), 400)).error, "BAD_REQUEST");
    }
    await patch("quest_sessions", sessionRow.id, { started_at: "2020-01-01 00:00:00.000Z" });
    assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 409)).error, "INVALID_PHASE");
    assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error, "INVALID_PHASE");
    await patch("quest_sessions", sessionRow.id, { started_at: "", race_json: "{\"bonuses\":[]}" });
    assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 409)).error, "INVALID_PHASE");
    assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error, "INVALID_PHASE");
    await patch("quest_sessions", sessionRow.id, { race_json: "" });
    await patch("quest_sessions", sessionRow.id, { race_contract: 1 });
    assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 422)).error,
      "INCOMPATIBLE_RACE_CONTRACT");
    await patch("quest_sessions", sessionRow.id, { race_contract: 2, glyph_registry: 0 });
    assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 422)).error,
      "INCOMPATIBLE_RACE_CONTRACT");
    await patch("quest_sessions", sessionRow.id, { glyph_registry: 1 });
    const oldRaceSync = await sync(setup.frozen.assignments[0].hardware_id, 3);
    const oldRaceSyncId = oldRaceSync.commands.find((item) => item.frame?.t === "SYNC_STATE").frame.id;
    const enterBody = await directBody("enter_championship"), enterKey = randomUUID();
    const entered = await mutation(raceRoute, enterBody, 200, enterKey);
    assert.deepEqual(await mutation(raceRoute, enterBody, 200, enterKey), entered);
    assert.equal((await mutation(raceRoute, enterBody, 409)).error, "STALE_REVISION");
    assert.equal((await mutation(raceRoute, { ...enterBody, reason: "Autre motif confirmé" }, 409, enterKey)).error,
      "IDEMPOTENCY_CONFLICT");
    let state = await snapshot();
    assert.equal(state.phase, "SEQUENCE");
    assert.equal(state.start_chapter, "CHALLENGE_2");
    assert.equal(state.started_at, "");
    assert.equal(state.race, null);
    assert.equal(state.championship_entry.sync_queued, 15);
    assert.ok(state.teams.every((team) => team.state === "ASSIGNED" && !team.word_validated));
    assert.ok(state.championship_entry.teams.every((team) => team.bonus === 0 && team.rank === null));
    assert.ok(state.devices.every((device) => device.assignment_ack_rev === 1 && device.game_start_ack_rev === 0));
    let outbox = await records("quest_command_outbox");
    assert.equal(outbox.filter((row) => row.command_type === "GAME_START").length, 0);
    assert.equal(outbox.filter((row) => row.command_type === "CELEBRATE").length, 0);
    const cancelledRaceSync = outbox.find((row) => row.operation_id === oldRaceSyncId);
    assert.equal(cancelledRaceSync.business_status, "cancelled");
    assert.equal(cancelledRaceSync.transport_status, "cancelled");
    const queuedSync = outbox.filter((row) => row.command_type === "SYNC_STATE" && row.business_status === "pending");
    assert.equal(queuedSync.length, 15);
    assert.ok(queuedSync.every((row) => row.business_status === "pending" &&
      JSON.parse(row.frame_json).phase === "SEQUENCE" && JSON.parse(row.frame_json).mode === "WAIT"));
    await verifyPublic("CHALLENGE_2");
    assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error, "INVALID_PHASE");
    assert.equal((await mutation(finalRoute, { session_id: session, expected_phase_rev: state.phase_rev,
      action: "begin_final" }, 409)).error, "CHAMPIONSHIP_INCOMPLETE");
    const openBody = { session_id: session, expected_phase_rev: state.phase_rev, action: "open" };
    const openKey = randomUUID();
    const opened = await mutation(raceRoute, openBody, 200, openKey);
    assert.deepEqual(await mutation(raceRoute, openBody, 200, openKey), opened);
    state = await snapshot();
    assertCalendar(state, 3);
    assert.ok(state.race.standings.every((row) => row.bonus === 0 && row.played === 0));

    const connection = { session_id: session, gb: "2222222222222222", instance_id: randomUUID() };
    const control = (action, body = {}) => request(url, `/api/quest/race/bridge/${action}`,
      { token: bridge, body: { ...connection, ...body } });
    await control("epoch", { last_r: 0,
      caps: { v: 2, t: "GATEWAY_CAPS", b: connection.gb, race: 2, ordered_rx: true } });
    let seq = 100;
    const origin = Date.now() - 10000;
    const renew = async (participants) => {
      for (const item of participants) await ingest({
        v: 1, t: "PRESENCE", s: session, h: item.hardware_id, b: boot, q: seq++,
      });
      await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
      const probe = await control("probe");
      await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: probe.id,
        gb: connection.gb, ms: Date.now() - origin } });
      await control("health", { status: { v: 2, t: "RACE_RX_STATUS", gb: connection.gb,
        last_r: 0, ms: Date.now() - origin, lost: 0 } });
    };
    await renew(state.assignments);
    state = await snapshot();
    await mutation("/api/quest/race/admin/duel", {
      session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.race.snapshot_revision, expected_duel_rev: 0,
      fixture_id: state.race.calendar[0].fixture_id, action: "prepare",
    });
    state = await snapshot();
    const duel = state.race.private.duels.find((item) => item.id === state.race.duel.id);
    assert.equal(state.race.duel.state, "PREPARING");
    assert.ok(state.race.private.readiness_details.participants.every((p) => p.blockers.includes("RACE_ACK_MISSING")));
    const publicPreparing = await request(url, "/api/quest/public/snapshot");
    assert.ok(publicPreparing.race.duel.lanes.every((lane) => lane.revealed.every((symbol) => symbol === null)));
    assert.doesNotMatch(JSON.stringify(publicPreparing),
      /"word":|"letter":|"hardware_id":|"sequence":|"firmware":|"allowlist":|"qualified_by":|"participants":/);
    for (const participant of duel.participants) assert.equal((await ingest({
      v: 2, t: "RADIO_RX", source: "112233445566", duplicate: false, gb: connection.gb,
      frame: { v: 2, t: "RACE_ACK", s: session, h: participant.hardware_id, b: boot,
        q: seq++, n: participant.n, id: participant.command_id },
    })).accepted, true);
    await renew(duel.participants);
    state = await snapshot();
    assert.equal(state.race.duel.state, "PREPARING");
    assert.ok(state.race.private.readiness_details.participants.every((p) =>
      p.blockers.includes("FIRMWARE_NOT_QUALIFIED")));
    assert.deepEqual(state.firmware_qualification.allowlist, []);
    const startDuel = { session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.race.snapshot_revision, expected_duel_rev: state.race.duel.rev,
      duel_id: duel.id, action: "start" };
    assert.equal((await mutation("/api/quest/race/admin/duel", startDuel, 503)).error, "RACE_NOT_READY");
    await mutation("/api/quest/race/admin/firmware-catalog", {
      session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.firmware_qualification.championship_rev,
      expected_duel_rev: state.firmware_qualification.duel_rev, duel_id: state.firmware_qualification.duel_id,
      profile: "physical_event", allowlist: [firmware], replace_existing: false,
      reason: "Application manuelle qualifiée pour la recette", confirmed: true,
    });
    await renew(duel.participants);
    state = await snapshot();
    assert.equal(state.race.duel.state, "READY");
    assert.ok(state.race.private.readiness_details.participants.every((p) => !p.blockers.length));
    await mutation("/api/quest/race/admin/duel", { ...startDuel,
      expected_championship_rev: state.race.snapshot_revision, expected_duel_rev: state.race.duel.rev });
    assert.equal((await snapshot()).race.duel.state, "RUNNING");
    await archive();

    for (const count of [4, 5, 15, 70]) {
      setup = await createAssigned(count);
      await acknowledgeAssignments(setup.frozen.assignments.slice(0, -1));
      assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error,
        "ASSIGNMENT_ACKS_PENDING");
      await acknowledgeAssignments(setup.frozen.assignments.slice(-1));
      const initial = await snapshot();
      if (count <= 5) {
        const before = (await records("quest_sessions"))[0];
        assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 422)).error, "INSUFFICIENT_TEAMS");
        assert.deepEqual((await records("quest_sessions"))[0], before);
      }
      if (count === 5) {
        const assignment = (await records("quest_assignments"))[0];
        await patch("quest_assignments", assignment.id, { active: false });
        assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error,
          "FINAL_ROSTER_INVALID");
        await patch("quest_assignments", assignment.id, { active: true });
        for (const bad of [{ confirmed: false }, { reason: "court" }, { reason: "x".repeat(241) }]) {
          assert.equal((await mutation(finalRoute, await directBody("begin_final_direct", bad), 400)).error, "BAD_REQUEST");
        }
      }
      const oldFinalSync = count === 5 ? await sync(initial.assignments[0].hardware_id, 3) : null;
      const body = await directBody("begin_final_direct"), key = randomUUID();
      const result = await mutation(finalRoute, body, 200, key);
      assert.deepEqual(await mutation(finalRoute, body, 200, key), result);
      assert.equal((await mutation(finalRoute, body, 409)).error, "STALE_REVISION");
      assert.equal((await mutation(finalRoute, { ...body, reason: "Motif différent confirmé" }, 409, key)).error,
        "IDEMPOTENCY_CONFLICT");
      assert.equal(result.phase_rev, initial.phase_rev + 1);
      assert.equal(result.final.stage, "REVEAL");
      assert.equal(result.final.entry, "DIRECT");
      assert.equal(result.final.final_rev, 1);
      assert.equal(result.final.expected, count);
      assert.equal(Date.parse(result.final.deadline_at) - Date.parse(result.final.stage_started_at), 10000);
      assert.equal(result.final.climax_started_at, null);
      state = await snapshot();
      assert.equal(state.start_chapter, "FINAL");
      assert.deepEqual(state.skipped_chapters, ["CHALLENGE_1", "CHALLENGE_2"]);
      assert.equal(state.race, null);
      assert.equal(state.started_at, "");
      assert.ok(state.teams.every((team) => team.state === "ASSIGNED" && !team.word_validated));
      const finalRecord = JSON.parse((await records("quest_sessions"))[0].final_json);
      assert.deepEqual(finalRecord.hardware_ids.slice().sort(), state.assignments.map((item) => item.hardware_id).sort());
      assert.equal((await records("quest_race_fixtures")).length, 0);
      assert.equal((await records("quest_duels")).length, 0);
      outbox = await records("quest_command_outbox");
      assert.equal(outbox.filter((row) => ["GAME_START", "CELEBRATE", "FINAL_GO"].includes(row.command_type)).length, 0);
      if (oldFinalSync) {
        const oldId = oldFinalSync.commands.find((item) => item.frame?.t === "SYNC_STATE").frame.id;
        const cancelled = outbox.find((row) => row.operation_id === oldId);
        assert.equal(cancelled.business_status, "cancelled");
        assert.equal(cancelled.transport_status, "cancelled");
      }
      const firstHardware = state.assignments[0].hardware_id;
      const revealSync = await sync(firstHardware, 4);
      assert.ok(revealSync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
        item.frame.phase === "SEQUENCE" && item.frame.mode === "WAIT"));
      assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error, "INVALID_PHASE");
      await verifyPublic("FINAL");
      state = await finalAction("advance_stage");
      assert.equal(state.final.stage, "ORIENTATION");
      assert.equal(state.final.climax_started_at, null);
      for (const invalid of [
        { b: "2222222222222222", rev: 1, final_rev: state.final.final_rev, q: 10 },
        { b: boot, rev: 2, final_rev: state.final.final_rev, q: 11 },
        { b: boot, rev: 1, final_rev: 1, q: 12 },
      ]) assert.equal((await ingest({
        v: 1, t: "ORIENTATION_LOCKED", s: session, h: firstHardware, ...invalid,
      })).accepted, false);
      if (count === 5) {
        const device = (await records("quest_devices")).find((item) => item.hardware_id === firstHardware);
        await patch("quest_devices", device.id, { assignment_ack_rev: 0 });
        assert.equal((await ingest({ v: 1, t: "ORIENTATION_LOCKED", s: session, h: firstHardware,
          b: boot, rev: 1, final_rev: state.final.final_rev, q: 13 })).accepted, false);
        assert.equal((await ingest({ v: 1, t: "ASSIGN_ACK", s: session, h: firstHardware,
          b: boot, rev: 1, q: 14 })).accepted, true);
      }
      const lock = { v: 1, t: "ORIENTATION_LOCKED", s: session, h: firstHardware,
        b: boot, q: 15, rev: 1, final_rev: state.final.final_rev };
      assert.equal((await ingest(lock)).accepted, true);
      assert.equal((await ingest(lock)).duplicate, true);
      const validatedSync = await sync(firstHardware, 16);
      assert.ok(validatedSync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
        item.frame.phase === "FINAL" && item.frame.mode === "VALIDATED"));
      state = await snapshot();
      assert.equal(state.final.validated, 1);
      assert.equal(state.final.bulbs, Math.floor(70 / count));
      const missing = state.final.participants.filter((item) => item.status === "MISSING").map((item) => item.hardware_id);
      state = await finalAction("resolve_missing", {
        hardware_ids: missing, reason: "Résolution des absents de la recette", confirmed: true,
      });
      assert.equal(state.final.stage, "COUNTDOWN");
      assert.equal(state.final.validated, 1);
      assert.equal(state.final.resolved_count, count - 1);
      assert.equal(state.final.climax_started_at, null);
      assert.equal((await records("quest_command_outbox")).filter((row) => row.command_type === "FINAL_GO").length, 0);
      state = await finalAction("send_final_go", { reason: "Déclenchement photo de recette", confirmed: true });
      assert.equal(state.final.stage, "PHOTO");
      assert.equal(state.final.climax_started_at, state.final.stage_started_at);
      assert.equal((await records("quest_command_outbox")).filter((row) => row.command_type === "FINAL_GO").length, 1);
      state = await finalAction("final_tree", { reason: "Fin du final de recette", confirmed: true });
      assert.equal(state.final.stage, "TREE");
      assert.equal(state.final.climax_started_at !== null, true);
      const treeSync = await sync(firstHardware, 17);
      assert.ok(treeSync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
        item.frame.phase === "FINAL" && item.frame.mode === "TREE"));
      await archive();
      const stored = (await records("quest_sessions"))[0];
      archivedFinals.push({ session, config: stored.config, final: stored.final_json });
    }

    setup = await createAssigned(4);
    await acknowledgeAssignments(setup.frozen.assignments);
    await mutation(finalRoute, await directBody("begin_final_direct"));
    state = await finalAction("final_tree", { reason: "Interruption anticipée de la recette", confirmed: true });
    assert.equal(state.final.stage, "TREE");
    assert.equal(state.final.climax_started_at, null);
    assert.equal((await verifyPublic("FINAL")).final.climax_started_at, null);
    assert.equal((await records("quest_command_outbox")).filter((row) => row.command_type === "FINAL_GO").length, 0);
    await archive();

    // Normal Challenge 1 retains its real GAME_START, validations, bonuses and opening.
    setup = await createAssigned(15);
    await acknowledgeAssignments(setup.frozen.assignments);
    const normalRow = (await records("quest_sessions"))[0];
    await patch("quest_sessions", normalRow.id, { config: { ...normalRow.config, start_chapter: "FINAL" } });
    assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error,
      "START_CHAPTER_ALREADY_SET");
    assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 409)).error,
      "START_CHAPTER_ALREADY_SET");
    assert.equal((await mutation("/api/quest/admin/transition", {
      session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action: "start_game",
    }, 409)).error, "START_CHAPTER_ALREADY_SET");
    await patch("quest_sessions", normalRow.id, { config: normalRow.config });
    await transition("start_game");
    state = await snapshot();
    assert.equal(state.phase, "WORD");
    assert.equal(state.start_chapter, "CHALLENGE_1");
    assert.deepEqual(state.skipped_chapters, []);
    assert.ok(state.started_at);
    assert.equal((await records("quest_command_outbox")).filter((row) => row.command_type === "GAME_START").length, 1);
    const startedRecord = (await records("quest_sessions"))[0];
    const { start_chapter: removedChapter, ...legacyConfig } = startedRecord.config;
    assert.equal(removedChapter, "CHALLENGE_1");
    await patch("quest_sessions", startedRecord.id, { config: legacyConfig });
    assert.equal((await snapshot()).start_chapter, "CHALLENGE_1");
    await verifyPublic("CHALLENGE_1");
    assert.deepEqual((await records("quest_sessions"))[0].config, legacyConfig);
    await patch("quest_sessions", startedRecord.id, { config: startedRecord.config });
    assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error, "INVALID_PHASE");
    assert.equal((await mutation(raceRoute, await directBody("enter_championship"), 409)).error, "INVALID_PHASE");
    for (const team of state.teams) {
      const access = await request(url, "/api/quest/team/access", {
        status: 201, body: { session_id: session, color: team.color },
      });
      const result = await request(url, "/api/quest/team/word", {
        headers: { Authorization: `Bearer ${access.token}`, "Idempotency-Key": randomUUID() },
        body: { session_id: session, expected_phase_rev: state.phase_rev, word: team.word },
      });
      assert.equal(result.accepted, true);
    }
    state = await snapshot();
    assert.ok(state.teams.every((team) => team.word_validated));
    await mutation(raceRoute, { session_id: session, expected_phase_rev: state.phase_rev, action: "open" });
    state = await snapshot();
    assertCalendar(state, 3);
    assert.deepEqual(state.race.standings.map((item) => item.bonus).sort(), [1, 1, 2]);
    assert.equal((await mutation(finalRoute, { session_id: session, expected_phase_rev: state.phase_rev,
      action: "begin_final" }, 409)).error, "CHAMPIONSHIP_INCOMPLETE");
    assert.equal((await mutation(finalRoute, await directBody("begin_final_direct"), 409)).error, "INVALID_PHASE");
    await verifyPublic("CHALLENGE_1");
    await archive();

    // Two distinct chapter choices at the same revision cannot both win.
    setup = await createAssigned(15);
    await acknowledgeAssignments(setup.frozen.assignments);
    const raceChoice = await directBody("enter_championship");
    const finalChoice = await directBody("begin_final_direct");
    const concurrent = async (path, body) => {
      const response = await fetch(`${url}${path}`, { method: "POST", signal: AbortSignal.timeout(5000),
        headers: { Authorization: admin, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const choices = await Promise.all([concurrent(raceRoute, raceChoice), concurrent(finalRoute, finalChoice)]);
    assert.deepEqual(choices.map((item) => item.status).sort(), [200, 409]);
    assert.equal(choices.find((item) => item.status === 409).body.error, "STALE_REVISION");
    state = await snapshot();
    assert.ok(["CHALLENGE_2", "FINAL"].includes(state.start_chapter));
    assert.equal((await records("quest_operations"))
      .filter((op) => ["race_enter_championship", "final_begin_direct"].includes(op.action)).length, 1);
    assert.equal((await records("quest_command_outbox")).filter((row) => row.command_type === "GAME_START").length, 0);
    await archive();

    // Persist a 70-Buddy direct championship after explicit opening, including an epoch established beforehand.
    setup = await createAssigned(70);
    await acknowledgeAssignments(setup.frozen.assignments);
    const race70Body = await directBody("enter_championship"), race70Key = randomUUID();
    const race70 = await mutation(raceRoute, race70Body, 200, race70Key);
    state = await snapshot();
    assert.equal(state.race, null);
    await request(url, "/api/quest/race/bridge/epoch", { token: bridge, body: {
      session_id: session, gb: "3333333333333333", instance_id: randomUUID(), last_r: 0,
      caps: { v: 2, t: "GATEWAY_CAPS", b: "3333333333333333", race: 2, ordered_rx: true },
    } });
    assert.equal((await snapshot()).race, null);
    const race70OpenBody = { session_id: session, expected_phase_rev: state.phase_rev, action: "open" };
    const race70OpenKey = randomUUID();
    const race70Open = await mutation(raceRoute, race70OpenBody, 200, race70OpenKey);
    state = await snapshot();
    assertCalendar(state, 10);
    assert.ok(state.race.standings.every((item) => item.bonus === 0));
    assert.equal(state.championship_entry.sync_queued, 70);
    assert.equal((await records("quest_duels")).length, 0);
    persistedRace = { session, enterBody: race70Body, enterKey: race70Key, enterResponse: race70,
      openBody: race70OpenBody, openKey: race70OpenKey, openResponse: race70Open };
    console.log("PASS: direct race N=15/70, READY proofs, final N=4/5/15/70, normal WORD, conflicts and concurrency");
  });
  await revealRestart(binary);
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
