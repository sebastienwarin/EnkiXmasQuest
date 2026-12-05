// Lot 06.5a.3: persistent firmware catalog + explicit per-session application, on a disposable
// official PocketBase binary. Real HELLO / ASSIGN_ACK / RACE_ACK ingestion; no READY shortcut.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

const physical = "1.1.0-activation";
const physical2 = "1.1.1-activation";
const virtual = "virtual-buddy-hub-06.3c.2d";
const boot = "1111111111111111";
const catalogRoute = "/api/quest/admin/firmware-catalog";
const applyRoute = "/api/quest/race/admin/firmware-catalog";
const fallbackRoute = "/api/quest/race/admin/firmware";
const reason = "Recette jetable : version testée sur banc";

async function main(binary) {
  let persisted;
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
    const catalog = () => request(url, catalogRoute, { token: admin });
    const mutate = (body, status = 200, key = randomUUID(), token = admin) =>
      request(url, catalogRoute, { token, body, status, headers: { "Idempotency-Key": key } });
    const qualify = (firmware, usage, expected_rev = 0) =>
      ({ action: "qualify", firmware, usage, expected_rev, reason, confirmed: true });
    const revoke = (firmware, expected_rev) =>
      ({ action: "revoke", firmware, expected_rev, reason: "Révocation explicite de recette", confirmed: true });
    const raw = async (table, filter) => (await request(url,
      `/api/collections/${table}/records?perPage=200${filter ? `&filter=${encodeURIComponent(filter)}` : ""}`,
      { token: superuser })).items;

    if (restarted) {
      // 13. Persistence after restart: catalog, global audit and applied session configs.
      assert.deepEqual(await raw("quest_firmware_catalog"), persisted.catalog);
      assert.deepEqual(await raw("quest_operations", "session_uuid='global:firmware-catalog'"), persisted.audit);
      assert.deepEqual((await raw("quest_sessions")).map((s) => s.config), persisted.configs);
      const view = await catalog();
      assert.deepEqual(view.entries, persisted.view.entries);
      assert.deepEqual(view.history, persisted.view.history);
      console.log("PASS: catalog, global audit and session allowlists persist across PocketBase restart");
      return;
    }

    // 12. Rights: public, team capability, bridge, clock and superuser cannot read or write.
    await request(url, catalogRoute, { status: 401 });
    await request(url, catalogRoute, { status: 401, body: qualify(physical, "physical") });
    await request(url, applyRoute, { status: 401, body: {} });
    for (const token of [bridge, clock, superuser]) {
      await request(url, catalogRoute, { token, status: 403 });
      await mutate(qualify(physical, "physical"), 403, randomUUID(), token);
      await request(url, applyRoute, { token, body: {}, status: 403, headers: { "Idempotency-Key": randomUUID() } });
    }
    for (const token of [undefined, admin, bridge]) {
      const response = await fetch(`${url}/api/collections/quest_firmware_catalog/records`,
        { headers: token ? { Authorization: token } : {} });
      const body = await response.json();
      assert.ok(response.status === 403 || (response.status === 200 && body.items.length === 0),
        "collection API never exposes the catalog outside hooks");
      assert.notEqual(response.status, 500);
    }

    // 1. Empty catalog.
    let view = await catalog();
    assert.deepEqual(view.entries, []);
    assert.deepEqual(view.history, []);
    assert.equal(view.active_session, null);
    assert.deepEqual(Object.keys(view.profiles).sort(), ["physical_event", "virtual_rehearsal"]);

    for (const body of [
      { ...qualify(physical, "physical"), confirmed: false }, { ...qualify(physical, "physical"), reason: "court" },
      { ...qualify("*", "physical") }, { ...qualify("", "physical") }, { ...qualify("x".repeat(33), "physical") },
      { ...qualify(physical, "auto") }, { ...qualify(physical, "physical"), extra: 1 },
      { ...revoke(physical, 1), usage: "physical" }, { ...qualify(physical, "physical"), action: "detect" },
      { ...qualify(physical, "physical"), expected_rev: -1 },
    ]) assert.equal((await mutate(body, 400)).error, "BAD_REQUEST");
    assert.equal((await mutate(revoke(physical, 0), 409)).error, "NOT_QUALIFIED");

    // 2. Qualification of a physical firmware, idempotent replay and key reuse conflict.
    const firstKey = randomUUID();
    const first = await mutate(qualify(physical, "physical"), 200, firstKey);
    assert.equal(first.entry.status, "qualified");
    assert.equal(first.entry.usage, "physical");
    assert.equal(first.entry.rev, 1);
    assert.equal(first.previous, null);
    assert.ok(first.entry.qualified_by && first.entry.qualified_at);
    assert.deepEqual(await mutate(qualify(physical, "physical"), 200, firstKey), first);
    assert.equal((await mutate(qualify(physical, "virtual_test"), 409, firstKey)).error, "IDEMPOTENCY_CONFLICT");
    assert.equal((await mutate(qualify(physical, "physical"), 409)).error, "STALE_REVISION");
    assert.equal((await mutate(qualify(physical, "physical", 1), 409)).error, "ALREADY_QUALIFIED");

    // 3. Two more qualified firmwares (physical + virtual_test).
    await mutate(qualify(physical2, "physical"));
    await mutate(qualify(virtual, "virtual_test"));

    // 11. Concurrency: two operators race the same new version; one wins, one gets STALE_REVISION.
    const race = await Promise.all([randomUUID(), randomUUID()].map(async (key) => {
      const response = await fetch(`${url}${catalogRoute}`, { method: "POST",
        headers: { Authorization: admin, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(qualify("concurrent-fixture", "physical")), signal: AbortSignal.timeout(5000) });
      return { status: response.status, body: await response.json() };
    }));
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
    assert.equal(race.find((r) => r.status === 409).body.error, "STALE_REVISION");
    await mutate(revoke("concurrent-fixture", 1));
    view = await catalog();
    assert.deepEqual(view.entries.map((e) => [e.firmware, e.usage, e.status, e.rev]), [
      [physical, "physical", "qualified", 1], [physical2, "physical", "qualified", 1],
      ["concurrent-fixture", "physical", "revoked", 2], [virtual, "virtual_test", "qualified", 1],
    ].sort(([a], [b]) => a < b ? -1 : 1));
    assert.equal(view.history.length, 5);
    assert.equal(view.history[0].action, "firmware_catalog_revoke");

    // 4/5. Session A: explicit, audited application from the catalog (no device needed).
    const createSession = async () => (await request(url, "/api/quest/admin/session", { token: admin, status: 201,
      headers: { "Idempotency-Key": randomUUID() }, body: { channel: 1 } })).session_id;
    let session = await createSession();
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
    const records = (table) => raw(table, `session_uuid='${session}'`);
    const apply = (state, profile, allowlist, replace_existing = false) => ({
      session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.firmware_qualification.championship_rev,
      expected_duel_rev: state.firmware_qualification.duel_rev, duel_id: state.firmware_qualification.duel_id,
      profile, allowlist, replace_existing, reason: "Application explicite des firmwares qualifiés", confirmed: true,
    });
    const send = (body, status = 200, key = randomUUID()) =>
      request(url, applyRoute, { token: admin, body, status, headers: { "Idempotency-Key": key } });
    let state = await snapshot();
    let fq = state.firmware_qualification;
    assert.equal(fq.applicable, true);
    assert.equal(fq.profile, null);
    assert.deepEqual(fq.allowlist, [], "catalog content never qualifies a session implicitly");
    assert.deepEqual(fq.catalog_eligible.physical_event.map((e) => e.firmware), [physical, physical2]);
    assert.deepEqual(fq.catalog_eligible.virtual_rehearsal.map((e) => e.firmware).sort(), [physical, physical2, virtual].sort());
    for (const body of [
      { ...apply(state, "physical_event", [physical]), confirmed: false },
      { ...apply(state, "auto", [physical]) }, { ...apply(state, "physical_event", ["*"]) },
      { ...apply(state, "physical_event", [physical, physical]) },
      { ...apply(state, "physical_event", [physical]), replace_existing: "yes" },
      { ...apply(state, "physical_event", [physical]), extra: 1 },
    ]) assert.equal((await send(body, 400)).error, "BAD_REQUEST");
    // 6. Unknown / revoked versions are never accepted from the catalog path.
    assert.equal((await send(apply(state, "physical_event", ["never-qualified"]), 422)).error, "FIRMWARE_NOT_IN_CATALOG");
    assert.equal((await send(apply(state, "physical_event", ["concurrent-fixture"]), 422)).error, "FIRMWARE_NOT_IN_CATALOG");
    // 7. Virtual build refused for the physical event profile.
    assert.equal((await send(apply(state, "physical_event", [physical, virtual]), 422)).error, "FIRMWARE_PROFILE_MISMATCH");
    assert.equal((await send({ ...apply(state, "physical_event", [physical]), expected_championship_rev: 99 }, 409)).error,
      "STALE_REVISION");
    const applyKey = randomUUID();
    const applied = await send(apply(state, "physical_event", [physical, physical2]), 200, applyKey);
    assert.deepEqual(await send(apply(state, "physical_event", [physical, physical2]), 200, applyKey), applied);
    assert.equal(applied.application.replaced, false);
    assert.deepEqual(applied.application.catalog.map((e) => e.firmware), [physical, physical2]);
    assert.deepEqual((await records("quest_sessions"))[0].config, { assignment_ack_required: true,
      race_firmware_allowlist: [physical, physical2], race_firmware_profile: "physical_event" });
    const audit = (await records("quest_operations")).filter((op) => op.action === "race_apply_firmware_catalog");
    assert.equal(audit.length, 1);
    assert.deepEqual(JSON.parse(audit[0].result_json), applied);
    state = await snapshot();
    // Existing qualified list is not replaced without explicit confirmation.
    assert.equal((await send(apply(state, "physical_event", [physical]), 409)).error, "REPLACE_CONFIRMATION_REQUIRED");
    assert.equal((await send(apply(state, "virtual_rehearsal", [physical, physical2]), 409)).error,
      "REPLACE_CONFIRMATION_REQUIRED", "profile change is a replacement");
    assert.equal((await send(apply(state, "physical_event", [physical2, physical]))).application.replaced, false,
      "same set and profile is a confirmation, not a replacement");
    // 9/10. Revocation reports affected sessions but never rewrites them.
    const beforeRevoke = (await records("quest_sessions"))[0].config;
    const revoked = await mutate(revoke(physical2, 1));
    assert.deepEqual(revoked.affected_sessions, [{ session_id: session, phase: "REGISTRATION" }]);
    assert.deepEqual((await records("quest_sessions"))[0].config, beforeRevoke, "global change leaves the session untouched");
    state = await snapshot();
    assert.deepEqual(state.firmware_qualification.catalog_conflicts,
      [{ firmware: physical2, catalog: "REVOKED", usage: "physical" }]);
    view = await catalog();
    assert.deepEqual(view.active_session.catalog_status.map((s) => [s.firmware, s.catalog]),
      [[physical2, "REVOKED"], [physical, "QUALIFIED"]]);
    assert.equal((await send(apply(state, "physical_event", [physical, physical2], true), 422)).error,
      "FIRMWARE_NOT_IN_CATALOG");
    await send(apply(state, "physical_event", [physical], true));
    assert.deepEqual((await snapshot()).firmware_qualification.catalog_conflicts, []);
    await request(url, "/api/quest/admin/transition", { token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action: "archive_session",
        reason: "Fin de la session de recette A" } });

    // Session B: reuse of the same catalog (no requalification), real READY path.
    session = await createSession();
    const sessionA = (await raw("quest_sessions")).find((s) => s.session_uuid !== session);
    assert.deepEqual(sessionA.config.race_firmware_allowlist, [physical]);
    const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
    const hardware = Array.from({ length: 15 }, (_, i) => (i + 1).toString(16).padStart(16, "0"));
    for (const [i, h] of hardware.entries()) await ingest({
      v: 1, t: "HELLO", s: session, h, b: boot, q: 1, fw: i < 5 ? physical : virtual,
    });
    state = await snapshot();
    assert.deepEqual(state.firmware_qualification.allowlist, [], "HELLO never qualifies");
    const transition = async (action, extra = {}) => request(url, "/api/quest/admin/transition", {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action, ...extra },
    });
    await transition("close_registration");
    await transition("create_assignments");
    let seq = 2;
    const assigned = await snapshot();
    for (const a of assigned.assignments) await ingest({
      v: 1, t: "ASSIGN_ACK", s: session, h: a.hardware_id, b: boot, q: seq++, rev: assigned.assignment_rev,
    });
    await transition("start_game");
    // Unprofiled (legacy) session: per-session fallback fails closed as physical_event.
    state = await snapshot();
    assert.equal(state.firmware_qualification.profile, null);
    const legacy = (allowlist) => ({ session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.firmware_qualification.championship_rev,
      expected_duel_rev: state.firmware_qualification.duel_rev, duel_id: state.firmware_qualification.duel_id,
      allowlist, reason: "Secours : session sans profil explicite", confirmed: true });
    for (const allowlist of [[physical, virtual], [virtual]]) {
      assert.equal((await request(url, fallbackRoute, { token: admin, body: legacy(allowlist), status: 422,
        headers: { "Idempotency-Key": randomUUID() } })).error, "FIRMWARE_PROFILE_MISMATCH");
    }
    assert.deepEqual((await snapshot()).firmware_qualification.allowlist, [], "refused fallback writes nothing");
    await request(url, fallbackRoute, { token: admin, body: legacy([physical]),
      headers: { "Idempotency-Key": randomUUID() } });
    state = await snapshot();
    assert.deepEqual(state.firmware_qualification.allowlist, [physical], "legacy physical fallback still works");
    assert.equal(state.firmware_qualification.profile, null, "fallback never sets a profile");
    // 15. Partial qualification (physical event profile); setting a profile is a confirmed replacement.
    assert.equal((await send(apply(state, "physical_event", [physical]), 409)).error, "REPLACE_CONFIRMATION_REQUIRED");
    await send(apply(state, "physical_event", [physical], true));
    // Team capability cannot reach admin catalog routes.
    const team = (await records("quest_teams"))[0];
    const access = await request(url, "/api/quest/team/access", { status: 201, body: { session_id: session, color: team.color } });
    await request(url, catalogRoute, { headers: { Authorization: `Bearer ${access.token}` }, status: 401 });
    const teamView = await request(url, "/api/quest/team/snapshot", { headers: { Authorization: `Bearer ${access.token}` } });
    // 17. Early Challenge 1 closure -> explicit opening -> championship.
    const closed = await request(url, "/api/quest/race/admin/championship", { token: admin,
      headers: { "Idempotency-Key": randomUUID() }, body: { session_id: session,
        expected_phase_rev: (await snapshot()).phase_rev, action: "close_word",
        reason: "Clôture anticipée de recette", confirmed: true } });
    assert.equal(closed.phase, "SEQUENCE");
    const closedConfig = (await records("quest_sessions"))[0].config;
    assert.deepEqual([closedConfig.race_firmware_allowlist, closedConfig.race_firmware_profile],
      [[physical], "physical_event"], "early closure keeps the applied list and profile stable");
    const connection = { session_id: session, gb: "2222222222222222", instance_id: randomUUID() };
    const control = (action, body = {}) => request(url, `/api/quest/race/bridge/${action}`,
      { token: bridge, body: { ...connection, ...body } });
    await control("epoch", { last_r: 0, caps: { v: 2, t: "GATEWAY_CAPS", b: connection.gb, race: 2, ordered_rx: true } });
    assert.equal((await snapshot()).race, null, "epoch alone does not open the championship");
    await request(url, "/api/quest/race/admin/championship", { token: admin,
      headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action: "open" } });
    const origin = Date.now() - 10000;
    const renew = async () => {
      for (const h of hardware) await ingest({ v: 1, t: "PRESENCE", s: session, h, b: boot, q: seq++ });
      await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
      const probe = await control("probe");
      await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: probe.id, gb: connection.gb, ms: Date.now() - origin } });
      await control("health", { status: { v: 2, t: "RACE_RX_STATUS", gb: connection.gb, last_r: 0,
        ms: Date.now() - origin, lost: 0 } });
    };
    await renew();
    state = await snapshot();
    assert.ok(state.race && state.race.calendar.length > 0, "championship opened after early closure");
    await request(url, "/api/quest/race/admin/duel", { token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { session_id: session, expected_phase_rev: state.phase_rev,
        expected_championship_rev: state.race.snapshot_revision, expected_duel_rev: 0,
        fixture_id: state.race.calendar[0].fixture_id, action: "prepare" } });
    state = await snapshot();
    const duel = state.race.private.duels.find((d) => d.id === state.race.duel.id);
    for (const p of duel.participants) assert.equal((await ingest({ v: 2, t: "RADIO_RX", source: "112233445566",
      duplicate: false, gb: connection.gb, frame: { v: 2, t: "RACE_ACK", s: session, h: p.hardware_id, b: boot,
        q: seq++, n: p.n, id: p.command_id } })).accepted, true);
    await renew();
    state = await snapshot();
    const blocked = state.race.private.readiness_details.participants.filter((p) => p.blockers.includes("FIRMWARE_NOT_QUALIFIED"));
    assert.ok(blocked.length > 0 && blocked.every((p) => p.firmware === virtual), "15. partial list blocks READY");
    assert.equal(state.race.duel.state, "PREPARING");
    const start = async (status) => {
      const current = await snapshot();
      return request(url, "/api/quest/race/admin/duel", { token: admin, status,
        headers: { "Idempotency-Key": randomUUID() }, body: { session_id: session, expected_phase_rev: current.phase_rev,
          expected_championship_rev: current.race.snapshot_revision, expected_duel_rev: current.race.duel.rev,
          duel_id: duel.id, action: "start" } });
    };
    assert.equal((await start(503)).error, "RACE_NOT_READY");
    // Fallback per-session qualification cannot slip a virtual_test build into a physical event session.
    const fallback = { session_id: session, expected_phase_rev: state.phase_rev,
      expected_championship_rev: state.firmware_qualification.championship_rev,
      expected_duel_rev: state.firmware_qualification.duel_rev, duel_id: state.firmware_qualification.duel_id,
      allowlist: [physical, virtual], reason: "Secours : tentative de qualification virtuelle", confirmed: true };
    assert.equal((await request(url, fallbackRoute, { token: admin, body: fallback, status: 422,
      headers: { "Idempotency-Key": randomUUID() } })).error, "FIRMWARE_PROFILE_MISMATCH");
    assert.equal((await send(apply(state, "physical_event", [physical, virtual], true), 422)).error, "FIRMWARE_PROFILE_MISMATCH");
    // 6. Unknown HELLO version observed during the event: never authorised automatically.
    const target = duel.participants[0];
    const device = (await records("quest_devices")).find((d) => d.hardware_id === target.hardware_id);
    await ingest({ v: 1, t: "HELLO", s: session, h: target.hardware_id, b: boot, q: seq++, fw: "unknown-hello-build" });
    state = await snapshot();
    assert.ok(state.firmware_qualification.observed.some((g) => g.firmware === "unknown-hello-build"));
    assert.ok(!state.firmware_qualification.allowlist.includes("unknown-hello-build"));
    assert.equal((await send(apply(state, "virtual_rehearsal", [physical, "unknown-hello-build"], true), 422)).error,
      "FIRMWARE_NOT_IN_CATALOG");
    await ingest({ v: 1, t: "HELLO", s: session, h: target.hardware_id, b: boot, q: seq++, fw: device.firmware });
    // 8/16. Rehearsal profile admits the qualified virtual build; READY only with every real proof.
    const before = { duels: await records("quest_duels"), outbox: await records("quest_command_outbox"),
      standings: await records("quest_race_standings"), devices: await records("quest_devices") };
    state = await snapshot();
    const rehearsal = await send(apply(state, "virtual_rehearsal", [physical, virtual], true));
    assert.equal(rehearsal.application.replaced, true);
    assert.deepEqual(rehearsal.application.previous_allowlist, [physical]);
    assert.deepEqual(await records("quest_duels"), before.duels, "no ACK/proof/result written");
    assert.deepEqual(await records("quest_command_outbox"), before.outbox);
    assert.deepEqual(await records("quest_race_standings"), before.standings);
    state = await snapshot();
    assert.equal(state.race.duel.state, "PREPARING", "list alone does not make READY without fresh real proofs");
    await renew();
    state = await snapshot();
    assert.equal(state.race.duel.state, "READY");
    assert.ok(state.race.private.readiness_details.participants.every((p) => !p.blockers.length));
    await start(200);
    state = await snapshot();
    assert.equal(state.race.duel.state, "RUNNING");
    assert.equal(state.firmware_qualification.applicable, false);
    assert.equal((await send(apply(state, "virtual_rehearsal", [physical], true), 409)).error, "QUALIFICATION_LOCKED");
    // 10. Revoking during the event signals the session; it is not rewritten.
    const configBefore = (await records("quest_sessions"))[0].config;
    const virtualEntry = (await catalog()).entries.find((e) => e.firmware === virtual);
    const revokedVirtual = await mutate(revoke(virtual, virtualEntry.rev));
    assert.deepEqual(revokedVirtual.affected_sessions.map((s) => s.session_id), [session]);
    assert.deepEqual((await records("quest_sessions"))[0].config, configBefore);
    assert.deepEqual((await snapshot()).firmware_qualification.catalog_conflicts.map((c) => c.firmware), [virtual]);
    // Requalification after revocation uses the new revision.
    const requalified = await mutate(qualify(virtual, "virtual_test", virtualEntry.rev + 1));
    assert.equal(requalified.entry.rev, virtualEntry.rev + 2);
    // No private catalog data on public / team surfaces.
    for (const value of [await request(url, "/api/quest/public/snapshot"), teamView,
      await request(url, "/api/quest/team/snapshot", { headers: { Authorization: `Bearer ${access.token}` } })]) {
      assert.doesNotMatch(JSON.stringify(value), /firmware|catalog|qualified_by|race_firmware/);
    }
    persisted = {
      catalog: await raw("quest_firmware_catalog"),
      audit: await raw("quest_operations", "session_uuid='global:firmware-catalog'"),
      configs: (await raw("quest_sessions")).map((s) => s.config), view: await catalog(),
    };
    console.log("PASS: empty catalog, explicit qualify/revoke, reuse on two sessions, profiles, replacement confirmation, unknown HELLO, revocation without rewrite, concurrency/idempotency, rights, partial/full READY, early closure -> open -> championship");
  });
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
