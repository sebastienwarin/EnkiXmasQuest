// Disposable database only; no fixture mutation is shipped in production.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");
const { runClock } = require("../../backend/pocketbase/quest-clock.cjs");

async function main(binary) {
  const { raceCommand, raceModel } = await import(pathToFileURL(path.resolve(__dirname, "../../web/admin/race.mjs")));
  for (const count of [3, 5, 7, 10]) {
    const size = count === 3 ? 5 : 7;
    let session, completed;
    await binarySmoke(binary, async (url, password, restarted) => {
      const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
        body: { identity: "smoke@example.invalid", password },
      })).token;
      const auth = async (role) => (await request(url, "/api/collections/quest_users/auth-with-password", {
        body: { identity: `${role}@example.invalid`, password },
      })).token;
      if (!restarted) for (const role of ["quest_admin", "quest_bridge", "quest_clock"]) {
        await request(url, "/api/collections/quest_users/records", {
          token: superuser, body: { email: `${role}@example.invalid`, role, password, passwordConfirm: password },
        });
      }
      const admin = await auth("quest_admin"), bridge = await auth("quest_bridge"), clock = await auth("quest_clock");
      const records = async (table) => {
        const items = [];
        let page = 1, totalPages;
        do {
          const result = await request(url,
            `/api/collections/${table}/records?perPage=200&page=${page}&filter=${encodeURIComponent(`session_uuid='${session}'`)}`,
            { token: superuser });
          items.push(...result.items);
          totalPages = result.totalPages;
          page += 1;
        } while (page <= totalPages);
        return items;
      };
      const patch = (table, id, body) => request(url, `/api/collections/${table}/records/${id}`,
        { token: superuser, method: "PATCH", body });
      const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
      const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
      const send = (command, status = 200, key = randomUUID(), token = admin) => request(url, command.path, {
        token, body: command.body, headers: { "Idempotency-Key": key }, status,
      });
      const transition = async (action, extra = {}) => request(url, "/api/quest/admin/transition", {
        token: admin, headers: { "Idempotency-Key": randomUUID() },
        body: { session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action, ...extra },
      });
      const finalAction = async (action, extra = {}, status = 200, key = randomUUID()) => {
        const current = await snapshot();
        return request(url, "/api/quest/final/admin/command", {
          token: admin, status, headers: { "Idempotency-Key": key },
          body: { session_id: session, expected_phase_rev: current.phase_rev,
            ...(action !== "begin_final" && current.final ?
              { expected_final_rev: current.final.final_rev } : {}), action, ...extra },
        });
      };
      if (restarted) {
        const restored = await snapshot();
        assert.deepEqual(restored.race.private.duels, completed.race.private.duels);
        assert.deepEqual(restored.race.standings, completed.race.standings);
        assert.equal(restored.race.championship_state, "FINISHED");
        assert.equal(restored.final.stage, "TREE");
        if (count === 7) assert.equal(restored.final.climax_started_at, null);
        else assert.equal(typeof restored.final.climax_started_at, "string");
        await transition("archive_session", { reason: "Disposable championship restart complete" });
        const ending = await snapshot();
        for (const [i, hardware] of ending.lifecycle.targets.entries()) await ingest({
          v: 1, t: "SESSION_END_ACK", s: session, h: hardware, b: "1111111111111111",
          q: 10000 + i, id: ending.lifecycle.end_id,
        });
        await request(url, "/api/quest/public/snapshot");
        await request(url, "/api/quest/admin/session", { token: admin, status: 201,
          headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 } });
        const next = await request(url, "/api/quest/public/snapshot");
        assert.notEqual(next.session.session_id, session);
        assert.equal(next.race, null, "new session never inherits race state");
        return;
      }
      session = (await request(url, "/api/quest/admin/session", { token: admin, status: 201,
        headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 } })).session_id;
      for (let i = 1; i <= count * size; i++) await ingest({
        v: 1, t: "HELLO", s: session, h: i.toString(16).padStart(16, "0"),
        b: "1111111111111111", q: 1, fw: i <= 5 ? "physical-qualified" : "virtual-not-yet-qualified",
      });
      await transition("close_registration");
      await transition("create_assignments");
      const frozen = await snapshot();
      assert.equal(frozen.teams.length, count);
      assert.ok(frozen.assignments.every((a) => a.size === size));
      for (const a of frozen.assignments) await ingest({ v: 1, t: "ASSIGN_ACK", s: session,
        h: a.hardware_id, b: "1111111111111111", q: 2, rev: frozen.assignment_rev });
      await transition("start_game");
      assert.equal((await send(raceCommand(await snapshot(), "open"), 409)).error, "CHALLENGE_ONE_INCOMPLETE");
      for (const [i, team] of (await records("quest_teams")).entries()) {
        await patch("quest_teams", team.id, { state: "WORD_VALIDATED",
          word_completed_at: new Date(Date.now() - 10000 + i * 100).toISOString() });
      }
      const open = raceCommand(await snapshot(), "open"), openKey = randomUUID();
      const opened = await send(open, 200, openKey);
      assert.deepEqual(await send(open, 200, openKey), opened);
      let state = await snapshot();
      assert.equal(state.race.calendar.length, count);
      assert.deepEqual(state.race.standings.map((s) => s.bonus).sort(), [2, 1, 1, ...Array(count - 3).fill(0)].sort());
      assert.equal(state.phase, "SEQUENCE");
      const connection = { session_id: session, gb: "2222222222222222", instance_id: randomUUID() };
      let seq = 100, cursor = 0;
      const origin = Date.now() - 10000;
      const control = (action, body = {}) => request(url, `/api/quest/race/bridge/${action}`,
        { token: bridge, body: { ...connection, ...body } });
      await control("epoch", { last_r: 0,
        caps: { v: 2, t: "GATEWAY_CAPS", b: connection.gb, race: 2, ordered_rx: true } });
      const qualify = async () => {
        await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
        const probe = await control("probe");
        await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: probe.id,
          gb: connection.gb, ms: Date.now() - origin } });
        await control("health", { status: { v: 2, t: "RACE_RX_STATUS",
          gb: connection.gb, last_r: cursor, ms: Date.now() - origin, lost: 0 } });
        for (const d of await records("quest_devices")) await patch("quest_devices", d.id,
          { last_seen_at: new Date().toISOString() });
      };
      const acknowledge = (p, idle = false) => ingest({ v: 2, t: "RADIO_RX",
        source: "112233445566", duplicate: false, gb: connection.gb,
        frame: { v: 2, t: "RACE_ACK", s: session, h: idle ? p.to : p.hardware_id,
          b: "1111111111111111", q: seq++, n: p.n, id: idle ? p.id : p.command_id } });
      const idle = async () => {
        const current = await snapshot();
        const finished = current.race.private.duels.find((d) => d.id === current.race.duel.id);
        for (const p of finished.idle) await acknowledge(p, true);
        assert.equal(raceModel(await snapshot(), Date.now()).pendingIdle.length, 0);
      };
      const sessionRow = (await records("quest_sessions"))[0];
      // Deliberately excludes the Hub until the manual qualification step is proven.
      await patch("quest_sessions", sessionRow.id, { config: { race_firmware_allowlist: ["physical-qualified"] } });
      const calendar = state.race.calendar;
      if (count === 3) {
        const refused = await finalAction("begin_final", {}, 409);
        assert.equal(refused.error, "CHAMPIONSHIP_INCOMPLETE");
      }
      await qualify();
      const preparation = raceCommand(await snapshot(), "prepare", calendar[0].fixture_id), prepareKey = randomUUID();
      await send(preparation, 403, randomUUID(), bridge);
      const prepared = await send(preparation, 200, prepareKey);
      assert.deepEqual(await send(preparation, 200, prepareKey), prepared);
      state = await snapshot();
      let duel = state.race.private.duels.find((d) => d.id === state.race.duel.id);
      assert.equal(duel.participants.length, size * 2);
      assert.ok(duel.participants.every((p) => [calendar[0].team_a, calendar[0].team_b].includes(p.team_id)));
      await acknowledge(duel.participants[0]);
      assert.equal((await snapshot()).race.duel.state, "PREPARING");
      for (const p of duel.participants.slice(1)) await acknowledge(p);
      state = await snapshot();
      assert.equal(state.race.duel.state, "PREPARING", "Hub firmware not allowlisted blocks complete ACKs");
      assert.equal(state.race.private.readiness, "PARTICIPANTS_NOT_READY");
      await send({ path: "/api/quest/race/admin/duel", body: {
        session_id: session, expected_phase_rev: state.phase_rev,
        expected_championship_rev: state.race.snapshot_revision, expected_duel_rev: state.race.duel.rev,
        action: "start", duel_id: duel.id,
      } }, 503);
      await send({ ...raceCommand(state, "cancel"),
        body: { ...raceCommand(state, "cancel").body, reason: "Operator cancels unqualified firmware", confirmed: true } });
      assert.equal((await snapshot()).race.duel.valid, false);
      const cancelled = await snapshot();
      assert.equal((await send({ ...preparation, body: { ...preparation.body,
        fixture_id: calendar[1].fixture_id, expected_championship_rev: cancelled.race.snapshot_revision,
      } }, 503)).error, "IDLE_ACKS_PENDING");
      await idle();
      await patch("quest_sessions", sessionRow.id, { config: {
        race_firmware_allowlist: ["physical-qualified", "virtual-not-yet-qualified"],
      } });
      for (const [i, fixture] of calendar.entries()) {
        await qualify();
        const command = raceCommand(await snapshot(), "prepare", fixture.fixture_id);
        assert.equal(command.body.action, i === 0 ? "replay" : "prepare");
        await send(command);
        state = await snapshot();
        duel = state.race.private.duels.find((d) => d.id === state.race.duel.id);
        assert.notEqual(duel.id, prepared.duel_id);
        for (const p of duel.participants) await acknowledge(p);
        await qualify();
        state = await snapshot();
        assert.equal(state.race.duel.state, "READY");
        const start = raceCommand(state, "start"), key = randomUUID();
        await send(start);
        // A concurrent distinct intention with the old revision is refused.
        assert.equal((await send(start, 409, key)).error, "STALE_REVISION");
        state = await snapshot();
        duel = state.race.private.duels.find((d) => d.id === state.race.duel.id);
        assert.equal(duel.state, "RUNNING");
        if (count === 3 && i === 0) {
          const refused = await finalAction("begin_final", {}, 409);
          assert.equal(refused.error, "CHAMPIONSHIP_INCOMPLETE");
        }
        assert.equal(duel.deadline_at - duel.started_at, 90000);
        // Deadline fixtures shorten only the disposable wait; real 90 s is covered by the existing race smoke.
        const record = (await records("quest_duels")).find((r) => r.duel_id === duel.id);
        await patch("quest_duels", record.id, { data_json: JSON.stringify({
          ...duel, started_at: Date.now() - 90001, deadline_at: Date.now() - 1,
        }) });
        await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
        state = await snapshot();
        assert.equal(state.race.duel.state, "FINISHED");
        assert.equal(state.race.duel.reason, "TIMEOUT");
        assert.equal(state.race.duel.valid, true);
        await idle();
      }
      completed = await snapshot();
      assert.equal(completed.race.championship_state, "FINISHED");
      assert.ok(completed.race.standings.every((s) => s.played === 2 && s.duel_points === 2));
      assert.deepEqual(completed.assignments, frozen.assignments);
      const publicView = await request(url, "/api/quest/public/snapshot");
      assert.doesNotMatch(JSON.stringify(publicView.race), /"private"|"participants"|"sequence"|"boot_id"/);
      if ([3, 5, 10].includes(count)) {
        const standingsBefore = structuredClone(completed.race.standings);
        const duelsBefore = structuredClone(completed.race.private.duels);
        const missing = frozen.assignments.at(-1).hardware_id;
        const missingDevice = (await records("quest_devices")).find((item) => item.hardware_id === missing);
        await patch("quest_devices", missingDevice.id, {
          online: false, last_seen_at: new Date(Date.now() - 60000).toISOString(),
        });
        const beginKey = randomUUID();
        const beginBody = { session_id: session, expected_phase_rev: completed.phase_rev, action: "begin_final" };
        const beginRequest = () => request(url, "/api/quest/final/admin/command", {
          token: admin, headers: { "Idempotency-Key": beginKey }, body: beginBody,
        });
        const begun = await beginRequest();
        const assertTenSeconds = (final) => assert.equal(
          Date.parse(final.deadline_at) - Date.parse(final.stage_started_at), 10000);
        assert.equal(begun.final.stage, "PODIUM");
        assertTenSeconds(begun.final);
        assert.equal(begun.final.climax_started_at, null);
        assert.equal(begun.final.expected, frozen.assignments.length);
        assert.deepEqual(await beginRequest(), begun);
        const conflictingBegin = await request(url, "/api/quest/final/admin/command", {
          token: admin, status: 409, headers: { "Idempotency-Key": beginKey },
          body: { ...beginBody, expected_phase_rev: beginBody.expected_phase_rev + 1 },
        });
        assert.equal(conflictingBegin.error, "IDEMPOTENCY_CONFLICT");
        const sessionRecord = (await records("quest_sessions"))[0];
        const expireFinalStage = async () => {
          const stored = JSON.parse((await request(url,
            `/api/collections/quest_sessions/records/${sessionRecord.id}`, { token: superuser })).final_json);
          const deadline = Date.now() - 1;
          stored.stage_started_at = new Date(deadline - 10000).toISOString();
          stored.deadline_at = new Date(deadline).toISOString();
          await patch("quest_sessions", sessionRecord.id, { final_json: JSON.stringify(stored) });
          const worker = new AbortController();
          await runClock({ base: url, identity: "quest_clock@example.invalid", password,
            signal: worker.signal, onTick: () => worker.abort() });
        };
        if (count === 5) {
          const current = await snapshot();
          const body = { session_id: session, expected_phase_rev: current.phase_rev,
            expected_final_rev: current.final.final_rev, action: "advance_stage" };
          const calls = await Promise.all([randomUUID(), randomUUID()].map(async (key) => {
            const response = await fetch(`${url}/api/quest/final/admin/command`, {
              method: "POST", headers: { Authorization: admin, "Content-Type": "application/json",
                "Idempotency-Key": key }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
            });
            return { status: response.status, value: await response.json(), key };
          }));
          assert.deepEqual(calls.map((item) => item.status).sort(), [200, 409]);
          assert.equal(calls.find((item) => item.status === 409).value.error, "STALE_REVISION");
          const winner = calls.find((item) => item.status === 200);
          assert.deepEqual(await request(url, "/api/quest/final/admin/command", {
            token: admin, headers: { "Idempotency-Key": winner.key }, body,
          }), winner.value);
          const revealed = (await snapshot()).final;
          assert.equal(revealed.stage, "REVEAL");
          assertTenSeconds(revealed);
          await finalAction("force_stage", { stage: "ORIENTATION",
            reason: "Avance contrôlée en recette", confirmed: true });
        } else {
          await expireFinalStage();
          const revealed = (await snapshot()).final;
          assert.equal(revealed.stage, "REVEAL");
          assertTenSeconds(revealed);
          await expireFinalStage();
        }
        let currentFinal = await snapshot();
        assert.equal(currentFinal.final.stage, "ORIENTATION");
        assert.equal(currentFinal.final.deadline_at, null);
        assert.equal(currentFinal.final.climax_started_at, null);
        const outbox = async () => records("quest_command_outbox");
        let finalOutbox = await outbox();
        const orient = finalOutbox.find((row) => row.command_type === "FINAL_ORIENT");
        assert.ok(orient);
        const orientFrame = JSON.parse(orient.frame_json);
        assert.deepEqual(Object.keys(orientFrame).sort(),
          ["v", "t", "id", "s", "to", "rev", "final_rev"].sort());
        assert.equal(orientFrame.to, "*");
        assert.equal(orientFrame.rev, frozen.assignment_rev);
        assert.equal(orientFrame.final_rev, currentFinal.final.final_rev);
        assert.equal((await finalAction("send_final_go", {
          reason: "Test avant les validations", confirmed: true,
        }, 409)).error, "FINAL_PARTICIPANTS_PENDING");
        assert.equal((await finalAction("force_stage", { stage: "PHOTO",
          reason: "Test de transition interdite", confirmed: true }, 409)).error, "INVALID_FINAL_TRANSITION");
        assert.equal((await finalAction("resolve_missing", { hardware_ids: [missing],
          reason: "Test sans confirmation", confirmed: false }, 400)).error, "BAD_REQUEST");
        const replayRevision = currentFinal.final.cc_replay_rev;
        const replayed = await finalAction("replay_cc_effect");
        assert.equal(replayed.final.cc_replay_rev, replayRevision + 1);
        assert.equal(replayed.final.final_rev, currentFinal.final.final_rev);
        assert.equal(replayed.phase_rev, currentFinal.phase_rev);
        await finalAction("reemit_final_orient");

        await finalAction("resolve_missing", { hardware_ids: [missing],
          reason: "Buddy absent pendant la recette", confirmed: true });
        currentFinal = await snapshot();
        assert.equal(currentFinal.final.validated, 0);
        assert.equal(currentFinal.final.resolved_count, 1);
        assert.equal(currentFinal.final.stage, "ORIENTATION");
        assert.equal((await records("quest_device_events")).filter((row) =>
          row.event_type === "ORIENTATION_LOCKED" && row.hardware_id === missing).length, 0);

        const participants = frozen.assignments.filter((item) => item.hardware_id !== missing);
        const orientReboot = participants.at(-1).hardware_id;
        await ingest({ v: 1, t: "HELLO", s: session, h: orientReboot,
          b: "2222222222222222", q: 1, fw: "physical-qualified" });
        const orientSync = await ingest({ v: 1, t: "SYNC_REQUEST", s: session, h: orientReboot,
          b: "2222222222222222", q: 2, rev: frozen.assignment_rev });
        assert.equal(orientSync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
          item.frame.phase === "FINAL" && item.frame.mode === "ORIENT"), true);
        const firstFrame = { v: 1, t: "ORIENTATION_LOCKED", s: session,
          h: participants[0].hardware_id, b: "1111111111111111", q: 3,
          rev: frozen.assignment_rev, final_rev: currentFinal.final.final_rev };
        const firstAccepted = await ingest(firstFrame);
        assert.equal(firstAccepted.accepted, true);
        assert.equal(firstAccepted.commands.some((item) => item.frame?.t === "EVENT_ACK" && item.frame.accepted), true);
        const committedEvent = (await records("quest_device_events")).find((row) =>
          row.event_type === "ORIENTATION_LOCKED" && row.hardware_id === firstFrame.h && row.seq === firstFrame.q);
        assert.ok(committedEvent);
        assert.equal((await outbox()).some((row) => row.command_type === "EVENT_ACK" &&
          JSON.parse(row.frame_json).t === "EVENT_ACK" && JSON.parse(row.frame_json).h === firstFrame.h &&
          JSON.parse(row.frame_json).q === firstFrame.q && JSON.parse(row.frame_json).accepted), true);
        assert.equal((await snapshot()).final.validated, 1);
        if (count === 5) assert.equal((await snapshot()).final.bulbs, 2);
        assert.equal((await ingest(firstFrame)).duplicate, true);
        assert.equal((await snapshot()).final.validated, 1);
        assert.equal((await ingest({ ...firstFrame, q: 4 })).accepted, true);
        assert.equal((await snapshot()).final.validated, 1);
        const staleRevisionEvent = await ingest({ ...firstFrame, q: 9,
          final_rev: currentFinal.final.final_rev - 1 });
        assert.equal(staleRevisionEvent.accepted, false);
        assert.equal(staleRevisionEvent.commands.some((item) => item.frame?.t === "EVENT_ACK" &&
          item.frame.accepted === false), true);
        assert.equal((await snapshot()).final.validated, 1);
        const validatedReboot = participants[0].hardware_id;
        await ingest({ v: 1, t: "HELLO", s: session, h: validatedReboot,
          b: "3333333333333333", q: 1, fw: "physical-qualified" });
        const validatedSync = await ingest({ v: 1, t: "SYNC_REQUEST", s: session, h: validatedReboot,
          b: "3333333333333333", q: 2, rev: frozen.assignment_rev });
        assert.equal(validatedSync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
          item.frame.phase === "FINAL" && item.frame.mode === "VALIDATED"), true);
        await Promise.all(participants.slice(1).map((item) => ingest({
          v: 1, t: "ORIENTATION_LOCKED", s: session, h: item.hardware_id,
          b: item.hardware_id === orientReboot ? "2222222222222222" : "1111111111111111",
          q: 3, rev: frozen.assignment_rev,
          final_rev: currentFinal.final.final_rev,
        })));
        currentFinal = await snapshot();
        assert.equal(currentFinal.final.stage, "COUNTDOWN");
        assertTenSeconds(currentFinal.final);
        assert.equal(currentFinal.final.validated, participants.length);
        assert.equal(currentFinal.final.validated + currentFinal.final.resolved_count,
          currentFinal.final.expected);
        assert.equal(currentFinal.final.bulbs,
          Math.floor(70 * participants.length / frozen.assignments.length));
        assert.equal((await records("quest_device_events")).filter((row) =>
          row.event_type === "ORIENTATION_LOCKED" && JSON.parse(row.result_json).accepted).length,
        participants.length + 1);

        if (count === 5) {
          await finalAction("send_final_go", { reason: "Départ manuel en recette", confirmed: true });
        } else {
          await expireFinalStage();
        }
        currentFinal = await snapshot();
        assert.equal(currentFinal.final.stage, "PHOTO");
        assert.equal(currentFinal.final.deadline_at, null);
        assert.equal(currentFinal.final.buddy_mode, "WHITE");
        assert.equal(currentFinal.final.climax_started_at, currentFinal.final.stage_started_at);
        const climaxStartedAt = currentFinal.final.climax_started_at;
        finalOutbox = await outbox();
        const go = finalOutbox.find((row) => row.command_type === "FINAL_GO");
        assert.ok(go);
        const goCount = finalOutbox.filter((row) => row.command_type === "FINAL_GO").length;
        await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
        assert.equal((await outbox()).filter((row) => row.command_type === "FINAL_GO").length, goCount);
        await patch("quest_command_outbox", go.id, { transport_status: "driver_accepted", delivery_requested: false });
        await finalAction("reemit_final_go");
        const reemitted = (await outbox()).filter((row) => row.command_type === "FINAL_GO");
        assert.equal(reemitted.length, goCount);
        assert.equal(reemitted[0].usb_id, go.usb_id);
        assert.equal(reemitted[0].frame_json, go.frame_json);
        assert.equal(reemitted[0].transport_status, "pending");
        assert.equal(reemitted[0].delivery_requested, true);

        const rebootedHardware = participants[0].hardware_id;
        await ingest({ v: 1, t: "HELLO", s: session, h: rebootedHardware,
          b: "2222222222222222", q: 1, fw: "physical-qualified" });
        const synced = await ingest({ v: 1, t: "SYNC_REQUEST", s: session, h: rebootedHardware,
          b: "2222222222222222", q: 2, rev: frozen.assignment_rev });
        assert.equal(synced.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
          item.frame.phase === "FINAL" && item.frame.mode === "WHITE"), true);

        await patch("quest_command_outbox", go.id, { transport_status: "driver_accepted" });
        await finalAction("final_tree", { reason: "Clôture du smoke FINAL", confirmed: true });
        currentFinal = await snapshot();
        assert.equal(currentFinal.final.stage, "TREE");
        assert.equal(currentFinal.final.deadline_at, null);
        assert.equal(currentFinal.final.buddy_mode, "TREE");
        assert.equal(currentFinal.final.climax_started_at, climaxStartedAt);
        finalOutbox = await outbox();
        assert.equal(finalOutbox.find((row) => row.command_type === "FINAL_GO").business_status, "cancelled");
        const treeCommand = finalOutbox.find((row) => row.command_type === "FINAL_TREE");
        assert.ok(treeCommand);
        assert.ok(JSON.parse(treeCommand.frame_json).final_rev > JSON.parse(go.frame_json).final_rev);
        assert.equal((await finalAction("reemit_final_go", {}, 409)).error, "INVALID_PHASE");
        const treeSync = await ingest({ v: 1, t: "SYNC_REQUEST", s: session, h: rebootedHardware,
          b: "2222222222222222", q: 3, rev: frozen.assignment_rev });
        assert.equal(treeSync.commands.some((item) => item.frame?.t === "SYNC_STATE" &&
          item.frame.mode === "TREE"), true);
        const finalPublic = await request(url, "/api/quest/public/snapshot");
        assert.equal(finalPublic.final.stage, "TREE");
        assert.equal(finalPublic.final.climax_started_at, currentFinal.final.climax_started_at);
        const offered = await request(url, "/api/quest/bridge/outbox?replay=1", { token: bridge });
        assert.equal(offered.commands.some((item) => item.frame.t === "FINAL_GO"), false);
        for (const assignment of frozen.assignments) {
          assert.equal(JSON.stringify(finalPublic).includes(assignment.hardware_id), false);
        }
        assert.deepEqual((await snapshot()).race.standings, standingsBefore);
        assert.deepEqual((await snapshot()).race.private.duels, duelsBefore);
        completed = await snapshot();
        console.log(`PASS: FINAL ${frozen.assignments.length} Buddies, concurrent validations/admin, resolution, GO/TREE, WHITE/TREE sync and unchanged standings`);
      }
      if (count === 7) {
        const started = await finalAction("begin_final");
        assert.equal(started.final.stage, "PODIUM");
        const tree = await finalAction("final_tree", {
          reason: "Interruption du final en recette", confirmed: true,
        });
        assert.equal(tree.final.stage, "TREE");
        assert.equal(tree.final.buddy_mode, "TREE");
        assert.equal(tree.final.climax_started_at, null);
        assert.equal((await request(url, "/api/quest/public/snapshot")).final.climax_started_at, null);
        completed = await snapshot();
        console.log("PASS: FINAL_TREE can interrupt PODIUM and persists across PocketBase restart");
      }
      console.log(`PASS: Admin API ${count} teams; open, frozen roster/bonus, incomplete ACTIVE, firmware allowlist, READY, RUNNING, cancel/replay, IDLE, ${count} results, final standings`);
    });
    console.log(`PASS: ${count} teams persisted across PocketBase restart; new session isolated`);
  }
}
if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
