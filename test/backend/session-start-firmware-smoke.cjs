const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

const catalogRoute = "/api/quest/admin/firmware-catalog";
const createRoute = "/api/quest/admin/session";
const boot = "1111111111111111";
const reason = "Qualification sur banc de recette";

async function main(binary) {
  let persisted;
  await binarySmoke(binary, async (url, password, restarted) => {
    const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    })).token;
    let adminId;
    if (!restarted) {
      for (const role of ["quest_admin", "quest_bridge"]) {
        const user = await request(url, "/api/collections/quest_users/records", {
          token: superuser, body: { email: `${role}@example.invalid`, role, password, passwordConfirm: password },
        });
        if (role === "quest_admin") adminId = user.id;
      }
    }
    const auth = async (role) => (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: `${role}@example.invalid`, password },
    })).token;
    const admin = await auth("quest_admin"), bridge = await auth("quest_bridge");
    const raw = async (table, filter = "") => (await request(url,
      `/api/collections/${table}/records?perPage=200${filter ? `&filter=${encodeURIComponent(filter)}` : ""}`,
      { token: superuser })).items;
    const records = (table, session) => raw(table, `session_uuid='${session}'`);
    const snapshot = (session) => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
    const create = (body, status = 201, key = randomUUID()) => request(url, createRoute, {
      token: admin, body, status, headers: { "Idempotency-Key": key },
    });
    const catalogMutation = (action, firmware, usage, expected_rev = 0) => request(url, catalogRoute, {
      token: admin, headers: { "Idempotency-Key": randomUUID() },
      body: { action, firmware, expected_rev, reason, confirmed: true, ...(usage ? { usage } : {}) },
    });
    const archive = async (session) => {
      const state = await snapshot(session);
      const ending = await request(url, "/api/quest/admin/transition", {
        token: admin, headers: { "Idempotency-Key": randomUUID() },
        body: { session_id: session, expected_phase_rev: state.phase_rev,
          action: "archive_session", reason: "Fin de la recette jetable" },
      });
      for (const [index, hardware] of ending.lifecycle.targets.entries()) {
        await request(url, "/api/quest/ingest/event", { token: bridge, body: {
          v: 1, t: "SESSION_END_ACK", s: session, h: hardware, b: boot,
          q: 100 + index, id: ending.lifecycle.end_id,
        } });
      }
      assert.equal((await request(url, "/api/quest/public/snapshot")).session, null);
    };

    if (restarted) {
      const stored = (await records("quest_sessions", persisted.session))[0];
      assert.deepEqual(stored.config, persisted.config);
      const operations = await records("quest_operations", persisted.session);
      assert.deepEqual(operations.filter((op) => op.action === "race_apply_firmware_catalog"), persisted.applications);
      assert.deepEqual(await create(persisted.body, 201, persisted.key), persisted.response);
      assert.equal((await create({ ...persisted.body, firmware_profile: "virtual_rehearsal" }, 409,
        persisted.key)).error, "IDEMPOTENCY_CONFLICT");
      assert.equal((await snapshot(persisted.session)).firmware_profile, "physical_event");
      console.log("PASS: automatic profile, frozen 70-version allowlist and audit survive PocketBase restart");
      return;
    }

    for (const profile of [null, "", "physical", "virtual", "__proto__", "constructor", 1, {}, ["physical_event"]]) {
      assert.equal((await create({ channel: 1, firmware_profile: profile }, 400)).error, "BAD_REQUEST");
    }
    assert.equal((await create({ channel: 1, firmware_profile: "physical_event", extra: true }, 400)).error,
      "BAD_REQUEST");
    assert.equal((await raw("quest_sessions")).length, 0);

    const emptyBody = { channel: 1, firmware_profile: "physical_event" }, emptyKey = randomUUID();
    const empty = await create(emptyBody, 201, emptyKey);
    assert.deepEqual(empty.firmware_application.allowlist, []);
    assert.equal(empty.firmware_application.warning, "NO_QUALIFIED_FIRMWARE");
    assert.equal(empty.firmware_application.automatic, true);
    assert.equal(empty.firmware_application.actor_id, adminId);
    assert.equal(empty.firmware_application.provenance, "qualified_firmware_catalog");
    assert.equal(empty.firmware_application.creation_idempotency_key, emptyKey);
    assert.equal(Object.hasOwn(empty.firmware_application, "reason"), false);
    const emptyOps = await records("quest_operations", empty.session_id);
    assert.equal(emptyOps.filter((op) => op.action === "race_apply_firmware_catalog").length, 1);
    assert.equal(emptyOps.filter((op) => op.action === "create_session").length, 1);
    await request(url, "/api/quest/ingest/event", { token: bridge, body: {
      v: 1, t: "HELLO", s: empty.session_id, h: "0000000000000001", b: boot, q: 1, fw: "hello-only",
    } });
    await catalogMutation("qualify", "physical-a", "physical");
    await catalogMutation("qualify", "virtual-a", "virtual_test");
    await catalogMutation("qualify", "revoked-a", "physical");
    await catalogMutation("revoke", "revoked-a", null, 1);
    assert.deepEqual((await snapshot(empty.session_id)).firmware_qualification.allowlist, []);
    assert.deepEqual(await create(emptyBody, 201, emptyKey), empty);
    assert.equal((await records("quest_operations", empty.session_id))
      .filter((op) => op.action === "race_apply_firmware_catalog").length, 1);
    assert.doesNotMatch(JSON.stringify(await request(url, "/api/quest/public/snapshot")),
      /"firmware_profile"|"allowlist"|"catalog"|"qualified_by"|"hardware_id"/);
    await archive(empty.session_id);

    const physical = await create({ firmware_profile: "physical_event" });
    assert.deepEqual(physical.firmware_application.allowlist, ["physical-a"]);
    assert.equal(physical.firmware_application.warning, null);
    assert.deepEqual(physical.firmware_application.catalog.map((entry) => [entry.firmware, entry.usage, entry.rev]),
      [["physical-a", "physical", 1]]);
    assert.equal(physical.firmware_application.catalog[0].qualified_by, adminId);
    assert.ok(physical.firmware_application.catalog[0].qualified_at);
    await catalogMutation("qualify", "physical-b", "physical");
    await catalogMutation("revoke", "physical-a", null, 1);
    const physicalState = await snapshot(physical.session_id);
    assert.deepEqual(physicalState.firmware_qualification.allowlist, ["physical-a"]);
    assert.equal(physicalState.firmware_qualification.catalog_status[0].catalog, "REVOKED");
    assert.equal(physicalState.firmware_profile, "physical_event");
    await archive(physical.session_id);

    const virtual = await create({ channel: 2, firmware_profile: "virtual_rehearsal" });
    assert.deepEqual(virtual.firmware_application.allowlist, ["physical-b", "virtual-a"]);
    assert.deepEqual(virtual.firmware_application.catalog.map((entry) => entry.usage), ["physical", "virtual_test"]);
    await archive(virtual.session_id);

    const concurrentCreate = fetch(`${url}${createRoute}`, { method: "POST", signal: AbortSignal.timeout(5000),
      headers: { Authorization: admin, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ firmware_profile: "physical_event" }) });
    const concurrentQualification = fetch(`${url}${catalogRoute}`, { method: "POST", signal: AbortSignal.timeout(5000),
      headers: { Authorization: admin, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ action: "qualify", firmware: "concurrent-physical", usage: "physical",
        expected_rev: 0, reason, confirmed: true }) });
    const [createResult, qualifyResult] = await Promise.all([concurrentCreate, concurrentQualification]);
    assert.equal(createResult.status, 201);
    assert.equal(qualifyResult.status, 200);
    const concurrent = await createResult.json(), qualified = await qualifyResult.json();
    assert.equal(qualified.entry.rev, 1);
    const concurrentConfig = (await records("quest_sessions", concurrent.session_id))[0].config;
    assert.deepEqual(concurrentConfig.race_firmware_allowlist, concurrent.firmware_application.allowlist);
    assert.deepEqual(concurrent.firmware_application.catalog.map((entry) => entry.firmware),
      concurrent.firmware_application.allowlist);
    assert.ok(concurrent.firmware_application.catalog.every((entry) =>
      entry.rev === 1 && entry.qualified_by === adminId && entry.qualified_at));
    assert.deepEqual((await snapshot(concurrent.session_id)).firmware_qualification.allowlist,
      concurrent.firmware_application.allowlist);
    await archive(concurrent.session_id);
    await catalogMutation("revoke", "concurrent-physical", null, 1);

    const legacy = await create({ channel: 1 });
    assert.equal(Object.hasOwn(legacy, "firmware_application"), false);
    assert.deepEqual((await records("quest_sessions", legacy.session_id))[0].config, { assignment_ack_required: true });
    assert.equal((await snapshot(legacy.session_id)).firmware_profile, null);
    assert.equal((await records("quest_operations", legacy.session_id))
      .filter((op) => op.action === "race_apply_firmware_catalog").length, 0);
    await archive(legacy.session_id);
    const legacyDefaults = await create({});
    assert.equal(legacyDefaults.channel, 1);
    assert.equal(Object.hasOwn(legacyDefaults, "firmware_application"), false);
    await archive(legacyDefaults.session_id);

    for (let index = 0; index < 70; index++) {
      await catalogMutation("qualify", `bulk-${String(index).padStart(2, "0")}`, "physical");
    }
    const before = (await raw("quest_sessions")).length;
    const body = { channel: 1, firmware_profile: "physical_event" }, key = randomUUID();
    assert.equal((await create(body, 422, key)).error, "CATALOG_ALLOWLIST_TOO_LARGE");
    assert.equal((await create({ firmware_profile: "virtual_rehearsal" }, 422)).error,
      "CATALOG_ALLOWLIST_TOO_LARGE");
    assert.equal((await raw("quest_sessions")).length, before);
    assert.equal((await request(url, "/api/quest/public/snapshot")).session, null);
    assert.equal((await raw("quest_operations", `idempotency_key='${key}'`)).length, 0);
    await catalogMutation("revoke", "bulk-00", null, 1);
    const response = await create(body, 201, key);
    assert.equal(response.firmware_application.allowlist.length, 70);
    assert.equal(response.firmware_application.catalog.length, 70);
    assert.ok(response.firmware_application.catalog.every((entry) =>
      entry.qualified_by === adminId && entry.qualified_at && entry.rev === 1));
    const config = (await records("quest_sessions", response.session_id))[0].config;
    assert.deepEqual(config.race_firmware_allowlist, response.firmware_application.allowlist);
    assert.equal(config.race_firmware_profile, "physical_event");
    const applications = (await records("quest_operations", response.session_id))
      .filter((op) => op.action === "race_apply_firmware_catalog");
    assert.equal(applications.length, 1);
    assert.equal(applications[0].actor_id, adminId);
    assert.deepEqual(JSON.parse(applications[0].result_json).application, response.firmware_application);
    await catalogMutation("qualify", "after-creation", "physical");
    assert.deepEqual((await snapshot(response.session_id)).firmware_qualification.allowlist, config.race_firmware_allowlist);
    assert.deepEqual(await create(body, 201, key), response);
    persisted = { session: response.session_id, config, applications, body, key, response };
    console.log("PASS: strict profiles, empty/qualified/revoked catalog, legacy, non-retroactivity, limit and rollback");
  });
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
