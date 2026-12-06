import { test } from "node:test";
import assert from "node:assert/strict";
import { raceModel, raceCommand, saveRaceOperation, loadRaceOperation,
  firmwareQualificationModel, firmwareQualificationCommand, firmwareQualificationResultMatches,
  wordClosureCommand } from "../../web/admin/race.mjs";
import { PocketBase } from "../../web/admin/api.mjs";
import fixtures from "../fixtures/control-center-race.cjs";

test("opening uses only the existing championship route; prepare/replay use fixture and revision zero", () => {
  const admin = fixtures.adminRaceFixture({ count: 7, phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" });
  assert.deepEqual(raceCommand(admin, "open"), { path: "/api/quest/race/admin/championship",
    body: { session_id: admin.session_id, expected_phase_rev: 5, action: "open" } });
  const id = admin.race.calendar[0].fixture_id;
  assert.throws(() => raceCommand(admin, "prepare", id), /IDLE/);
  admin.race.private.duels[0].idle.forEach((p) => { p.acknowledged = true; });
  const command = raceCommand(admin, "prepare", id);
  assert.equal(command.body.action, "replay");
  assert.equal(command.body.expected_duel_rev, 0);
  assert.equal(command.body.fixture_id, id);
  assert.equal(Object.hasOwn(command.body, "duel_id"), false);
  assert.equal(raceCommand(admin, "prepare", admin.race.calendar[1].fixture_id).body.action, "prepare");
  assert.throws(() => raceCommand(admin, "prepare", "foreign"), /calendrier/);
  assert.throws(() => raceCommand(admin, "cancel"), /active/);
});

test("reissue_idle is only built for missing IDLE ACKs outside an active attempt and persists with reason", () => {
  const admin = fixtures.adminRaceFixture({ count: 7, phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" });
  const command = raceCommand(admin, "reissue_idle");
  assert.deepEqual(command, { path: "/api/quest/race/admin/duel", body: {
    session_id: admin.session_id, expected_phase_rev: 5, expected_championship_rev: command.body.expected_championship_rev,
    expected_duel_rev: 0, action: "reissue_idle" } });
  const body = { ...command.body, reason: "ACK IDLE perdu", confirmed: true };
  const values = new Map();
  const storage = { setItem: (key, value) => values.set(key, value), getItem: (key) => values.get(key) };
  const operation = { path: command.path, body, key: "00000000-0000-4000-8000-000000000098" };
  saveRaceOperation(storage, "https://pb.invalid", operation);
  assert.deepEqual(loadRaceOperation(storage, "https://pb.invalid"), operation);
  for (const bad of [{ ...body, confirmed: false }, { ...body, reason: "x" }, { ...body, duel_id: "d" },
    { ...body, expected_duel_rev: 1 }]) {
    values.set("quest.race.operation.v1:https://pb.invalid", JSON.stringify({ ...operation, body: bad }));
    assert.throws(() => loadRaceOperation(storage, "https://pb.invalid"), /invalide/);
  }
  admin.race.private.duels[0].idle.forEach((p) => { p.acknowledged = true; });
  assert.throws(() => raceCommand(admin, "reissue_idle"), /IDLE manquant/);
});

test("early Challenge 1 closure uses the championship route and persists a validated retry body", () => {
  const admin = fixtures.adminRaceFixture({ count: 7, phase: "WORD" });
  admin.active = true;
  admin.phase = "WORD";
  admin.registration_open = false;
  admin.started_at = "2026-10-30T12:00:00.000Z";
  admin.race = null;
  admin.word_closure = null;
  const command = wordClosureCommand(admin, "  Équipe bloquée  ", true);
  assert.deepEqual(command, { path: "/api/quest/race/admin/championship", body: {
    session_id: admin.session_id, expected_phase_rev: 5, action: "close_word",
    reason: "Équipe bloquée", confirmed: true,
  } });
  const values = new Map();
  const storage = { setItem: (key, value) => values.set(key, value), getItem: (key) => values.get(key) };
  const operation = { ...command, key: "00000000-0000-4000-8000-000000000099" };
  saveRaceOperation(storage, "https://pb.invalid", operation);
  assert.deepEqual(loadRaceOperation(storage, "https://pb.invalid"), operation);
  assert.throws(() => wordClosureCommand({ ...admin, active: false }, "Équipe bloquée", true), /Clôture indisponible/);
  assert.throws(() => wordClosureCommand(admin, "court", true), /Motif/);
  assert.throws(() => wordClosureCommand(admin, "Équipe bloquée", false), /Confirmer/);
  values.set("quest.race.operation.v1:https://pb.invalid",
    JSON.stringify({ ...operation, body: { ...operation.body, reason: "x" } }));
  assert.throws(() => loadRaceOperation(storage, "https://pb.invalid"), /Corps de reprise invalide/);
});

test("health diagnostics distinguish ordered capability, lease, calibration, watchdog, missing ACKs and reboot", () => {
  const admin = fixtures.adminRaceFixture({ phase: "PREPARING" }), now = Date.parse(admin.race.server_now);
  Object.assign(admin.race.private.ingress, { ordered_rx: false, compatible: false, lease_until: now - 1,
    last_r: 1, high_r: 3, lost: 2, calibration: null });
  admin.race.private.watchdog_last_tick = now - 3000;
  admin.devices[0].boot_id = "3333333333333333";
  admin.devices[1].last_seen_at = new Date(now - 16000).toISOString();
  const model = raceModel(admin, now, now);
  assert.match(JSON.stringify(model.health), /ordered_rx=false.*Non qualifiée.*Bail expiré.*TROU RX.*Absente ou non qualifiée.*Absent ou périmé/);
  assert.ok(model.members[0].reasons.includes("Buddy rebooté"));
  assert.ok(model.members[1].reasons.includes("présence absente/périmée"));
  assert.equal(model.acknowledged, 0);
  assert.throws(() => raceCommand(admin, "start"), /READY/);
});

test("all earlier IDLEs block preparation, not just the displayed attempt", () => {
  const admin = fixtures.adminRaceFixture({ phase: "FINISHED" });
  const old = structuredClone(admin.race.private.duels[0]);
  old.id = "previous";
  admin.race.private.duels[0].idle.forEach((p) => { p.acknowledged = true; });
  admin.race.private.duels.unshift(old);
  assert.equal(raceModel(admin, Date.now()).pendingIdle.length, 10);
  assert.throws(() => raceCommand(admin, "prepare", admin.race.calendar[1].fixture_id), /IDLE/);
});

test("server business refusals are explicit and definitive even with HTTP 503; no secret is echoed", async () => {
  let calls = 0;
  const api = new PocketBase("http://localhost:8090", async () => {
    calls++;
    return Response.json({ error: "IDLE_ACKS_PENDING", data: { sequence: "SECRET" } }, { status: 503 });
  });
  api.tokens.set("quest_admin", "memory");
  await assert.rejects(api.mutate("/api/quest/race/admin/duel", {}, "key"), (error) => {
    assert.equal(error.retryable, false);
    assert.match(error.message, /IDLE_ACKS_PENDING/);
    assert.doesNotMatch(error.message, /SECRET/);
    return true;
  });
  assert.equal(calls, 1);
});

test("pending intentions are scoped to PocketBase URL, bounded to one entry, and never store credentials", () => {
  const values = new Map(), storage = { setItem: (k, v) => values.set(k, v), getItem: (k) => values.get(k) };
  const admin = fixtures.adminRaceFixture({ phase: "READY" });
  const operation = { ...raceCommand(admin, "start"), key: "00000000-0000-4000-8000-000000000099" };
  saveRaceOperation(storage, "https://one.invalid", operation);
  assert.deepEqual(loadRaceOperation(storage, "https://one.invalid"), operation);
  assert.equal(loadRaceOperation(storage, "https://two.invalid"), null);
  assert.doesNotMatch(JSON.stringify([...values]), /token|password|participants|sequence/);
  assert.throws(() => saveRaceOperation(null, "url", operation), /non envoyée/);
  values.set("quest.race.operation.v1:https://one.invalid", JSON.stringify({
    ...operation, body: { ...operation.body, progress: 10 },
  }));
  assert.throws(() => loadRaceOperation(storage, "https://one.invalid"), /invalide/);
});

test("FINAL intentions survive reload with exact action schemas and the same original revisions", () => {
  const values = new Map(), storage = { setItem: (key, value) => values.set(key, value), getItem: (key) => values.get(key) };
  const operation = { path: "/api/quest/final/admin/command",
    key: "00000000-0000-4000-8000-000000000099",
    body: { session_id: "00000000-0000-4000-8000-000000000001", expected_phase_rev: 12, action: "begin_final" } };
  saveRaceOperation(storage, "https://pb.invalid", operation);
  assert.deepEqual(loadRaceOperation(storage, "https://pb.invalid"), operation);
  const bad = { ...operation, body: { ...operation.body, expected_final_rev: 1 } };
  saveRaceOperation(storage, "https://pb.invalid", bad);
  assert.throws(() => loadRaceOperation(storage, "https://pb.invalid"), /FINAL invalide/);

  const resolution = { ...operation, body: { ...operation.body, expected_final_rev: 3,
    action: "resolve_missing", hardware_ids: ["0011223344556677"],
    reason: "Buddy absent", confirmed: true } };
  saveRaceOperation(storage, "https://pb.invalid", resolution);
  assert.deepEqual(loadRaceOperation(storage, "https://pb.invalid"), resolution);
  saveRaceOperation(storage, "https://pb.invalid", { ...resolution,
    body: { ...resolution.body, hardware_ids: ["0011223344556677", "0011223344556677"] } });
  assert.throws(() => loadRaceOperation(storage, "https://pb.invalid"), /FINAL invalide/);
});

test("FINAL business refusals are explicit and definitive, while ambiguous HTTP failures remain retryable", async () => {
  const api = new PocketBase("http://localhost:8090", async () =>
    Response.json({ error: "CHAMPIONSHIP_INCOMPLETE", secret: "PRIVATE" }, { status: 409 }));
  api.tokens.set("quest_admin", "memory");
  await assert.rejects(api.mutate("/api/quest/final/admin/command", {}, "key"), (error) => {
    assert.equal(error.details.serverCode, "CHAMPIONSHIP_INCOMPLETE");
    assert.equal(error.retryable, false);
    assert.match(error.message, /championnat doit être terminé/);
    assert.doesNotMatch(error.message, /PRIVATE/);
    return true;
  });
  const ambiguous = new PocketBase("http://localhost:8090", async () =>
    Response.json({ error: "Internal error" }, { status: 503 }));
  ambiguous.tokens.set("quest_admin", "memory");
  await assert.rejects(ambiguous.request("/api/quest/final/admin/command", {
    role: "quest_admin", body: {}, key: "same-key",
  }), (error) => error.retryable);
});

test("bridge failures retain the real epoch/clock code without changing ordered retry budgets", async () => {
  for (const [status, code, retryable] of [[409, "EPOCH_REUSE_FORBIDDEN", false], [503, "CLOCK_UNQUALIFIED", true]]) {
    const api = new PocketBase("http://localhost:8090",
      async () => Response.json({ error: code }, { status }));
    api.tokens.set("quest_bridge", "memory");
    await assert.rejects(api.request("/api/quest/race/bridge/probe", { role: "quest_bridge", body: {} }), (error) => {
      assert.equal(error.details.serverCode, code);
      assert.equal(error.retryable, retryable);
      assert.match(error.message, new RegExp(code));
      return true;
    });
  }
});

function qualificationAdmin(phase = "PREPARING") {
      const admin = fixtures.adminRaceFixture({ phase, duelId: "1234567890abcdef" });
      admin.firmware_qualification = { allowlist: [], config_valid: true,
        observed: [{ firmware: "release-a", hardware_ids: admin.devices.map((d) => d.hardware_id) },
          { firmware: "", hardware_ids: ["missing-hello"] }],
        championship_rev: 12, duel_id: admin.race.duel.id, duel_rev: 4, editable: true };
      return admin;
    }

    test("HELLO detection never qualifies firmware; unknown current entries remain visible and missing firmware is not selectable", () => {
      const admin = qualificationAdmin();
      let model = firmwareQualificationModel(admin);
      assert.deepEqual(model.allowlist, []);
      assert.equal(model.versions[0].qualified, false);
      assert.equal(model.versions.length, 1);
      assert.equal(model.observed[1].firmware, "");
      admin.firmware_qualification.allowlist = ["previous-release"];
      model = firmwareQualificationModel(admin);
      assert.deepEqual(model.versions[1], { firmware: "previous-release", qualified: true,
        observed: false, hardware_ids: [] });
      assert.throws(() => firmwareQualificationCommand(admin, model.allowlist, "Recette confirmee", true), /absente des HELLO/);
    });

    test("qualification requires reason and explicit confirmation; PREPARING and READY use qualification revisions, not the race projection", () => {
      for (const phase of ["PREPARING", "READY"]) {
        const admin = qualificationAdmin(phase);
        assert.throws(() => firmwareQualificationCommand(admin, ["release-a"], "court", true), /Motif/);
        assert.throws(() => firmwareQualificationCommand(admin, ["release-a"], "Recette validee", false), /explicitement/);
        const command = firmwareQualificationCommand(admin, ["release-a"], "  Recette validee  ", true);
        assert.deepEqual(command, { path: "/api/quest/race/admin/firmware", body: {
          session_id: admin.session_id, expected_phase_rev: 5, expected_championship_rev: 12,
          expected_duel_rev: 4, duel_id: admin.race.duel.id,
          allowlist: ["release-a"], reason: "Recette validee", confirmed: true,
        } });
        assert.equal(admin.race.duel.state, phase, "selection does not force READY");
        assert.deepEqual(admin.firmware_qualification.allowlist, [], "command creation does not mutate server state");
        assert.deepEqual(firmwareQualificationCommand(admin, [], "Revocation explicite", true).body.allowlist, []);
      }
      const admin = qualificationAdmin();
      for (const allowlist of [["release-a", "release-a"], ["*"], [""], ["x".repeat(33)],
        Array.from({ length: 71 }, (_, i) => `version-${i}`)]) {
        assert.throws(() => firmwareQualificationCommand(admin, allowlist, "Recette validee", true), /invalide/);
      }
      admin.firmware_qualification.editable = false;
      assert.throws(() => firmwareQualificationCommand(admin, [], "Revocation explicite", true), /verrouillée/);
      admin.firmware_qualification.allowlist = null;
      admin.firmware_qualification.config_valid = false;
      assert.equal(firmwareQualificationModel(admin).editable, false);
      assert.throws(() => firmwareQualificationCommand(admin, [], "Revocation explicite", true), /invalide/);
    });

    test("qualification before championship sends null duel and revision zero, and validates a WORD response without pretending readiness", () => {
      const admin = qualificationAdmin();
      admin.phase = "WORD";
      admin.race = null;
      Object.assign(admin.firmware_qualification, { championship_rev: 0, duel_id: null, duel_rev: 0 });
      const command = firmwareQualificationCommand(admin, ["release-a"], "Recette confirmee", true);
      const result = { session_id: admin.session_id, phase: "WORD", phase_rev: 5, championship_rev: 1, duel_id: null,
        qualification: { previous_allowlist: [], allowlist: ["release-a"], reason: "Recette confirmee",
          confirmed_at: new Date().toISOString(), observed: admin.firmware_qualification.observed } };
      assert.equal(firmwareQualificationResultMatches(result, command.body), true);
      for (const invalid of [{}, { ...result, phase_rev: 6 }, { ...result, championship_rev: 0 },
        { ...result, qualification: { ...result.qualification, allowlist: [] } }]) {
        assert.equal(firmwareQualificationResultMatches(invalid, command.body), false);
      }
    });

    test("firmware intentions survive reload with exact payload and reject tampered confirmations or extra fields", () => {
      const values = new Map(), storage = { setItem: (k, v) => values.set(k, v), getItem: (k) => values.get(k) };
      const command = firmwareQualificationCommand(qualificationAdmin(), ["release-a"], "Recette confirmee", true);
      const operation = { ...command, key: "00000000-0000-4000-8000-000000000099" };
      saveRaceOperation(storage, "https://one.invalid", operation);
      assert.deepEqual(loadRaceOperation(storage, "https://one.invalid"), operation);
      for (const change of [{ confirmed: false }, { allowlist: ["*"] }, { duel_id: null }, { action: "start" },
        { reason: "   Recette confirmee" }]) {
        saveRaceOperation(storage, "https://one.invalid", { ...operation, body: { ...operation.body, ...change } });
        assert.throws(() => loadRaceOperation(storage, "https://one.invalid"), /invalide/);
      }
    });

    test("firmware business refusals preserve explicit codes, auth and definitive conflict behavior", async () => {
      for (const [status, code] of [[409, "STALE_REVISION"], [409, "IDEMPOTENCY_CONFLICT"],
        [409, "QUALIFICATION_LOCKED"], [422, "FIRMWARE_NOT_OBSERVED"], [422, "INVALID_FIRMWARE_CONFIG"]]) {
        let calls = 0;
        const api = new PocketBase("http://localhost:8090", async (_, options) => {
          calls++;
          assert.equal(options.headers.Authorization, "memory-admin");
          assert.equal(options.headers["Idempotency-Key"], "key");
          return Response.json({ error: code, data: { secret: "PRIVATE" } }, { status });
        });
        api.tokens.set("quest_admin", "memory-admin");
        await assert.rejects(api.mutate("/api/quest/race/admin/firmware", {}, "key"), (error) => {
          assert.equal(error.details.serverCode, code);
          assert.equal(error.retryable, false);
          assert.match(error.message, new RegExp(code));
          assert.doesNotMatch(error.message, /PRIVATE/);
          return true;
        });
        assert.equal(calls, 1);
      }
    });

    test("readiness diagnostics use effective late assignment ACK even with unhealthy transport and historic participant false", () => {
      const admin = qualificationAdmin();
      admin.race.private.duels[0].participants.forEach((p) => { p.assignment_confirmed = false; });
      admin.race.private.readiness = "TRANSPORT_NOT_READY";
      admin.race.private.readiness_details = { reason: "TRANSPORT_NOT_READY", transport_reason: "CLOCK_UNQUALIFIED",
        configuration_blockers: [], participants: admin.race.private.duels[0].participants.map((p) => ({
          hardware_id: p.hardware_id, team_id: p.team_id, symbol: p.symbol, firmware: "release-a",
          firmware_qualified: true, expected_boot_id: p.boot_id, boot_id: p.boot_id,
          expected_assignment_rev: 1, assignment_rev: 1, assignment_ack_rev: 1,
          assignment_confirmed: true, activation_acknowledged: true,
          last_seen_at: admin.devices[0].last_seen_at, blockers: [],
        })) };
      const model = raceModel(admin, Date.now());
      assert.equal(model.members.length, 10);
      assert.ok(model.members.every((p) => p.assignment_confirmed && p.acknowledged && !p.reasons.length));
      assert.equal(model.details.transport_reason, "CLOCK_UNQUALIFIED");
      assert.equal(admin.race.private.duels[0].participants[0].assignment_confirmed, false);
    });
