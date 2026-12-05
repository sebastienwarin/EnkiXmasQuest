const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

async function main(binary) {
  let sessionId, original, originalBody, originalKey;
  await binarySmoke(binary, async (url, password, restarted) => {
    const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    })).token;
    if (!restarted) {
      await request(url, "/api/collections/quest_users/records", {
        token: superuser, body: { email: "quest_admin@example.invalid", role: "quest_admin",
          password, passwordConfirm: password },
      });
    }
    const admin = (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: "quest_admin@example.invalid", password },
    })).token;
    const command = (body, key = randomUUID()) => request(url, "/api/quest/final/admin/command", {
      token: admin, headers: { "Idempotency-Key": key }, body,
    });
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${sessionId}`, { token: admin });

    if (restarted) {
      const restored = await snapshot();
      assert.equal(restored.start_chapter, "CHALLENGE_1");
      assert.equal(restored.final.stage, "TREE");
      assert.equal(restored.final.resolved_count, 70);
      assert.equal(restored.final.climax_started_at, null);
      assert.deepEqual(await command(originalBody, originalKey), original);
      assert.equal((await snapshot()).final.stage, "TREE");
      console.log("PASS: large idempotent response survives PocketBase restart without replaying the mutation");
      return;
    }

    sessionId = randomUUID();
    const hardwareIds = Array.from({ length: 70 }, (_, index) => (index + 1).toString(16).padStart(16, "0"));
    const state = { final_rev: 3, stage: "ORIENTATION", stage_started_at: new Date().toISOString(),
      deadline_at: null, assignment_rev: 1, expected: hardwareIds.length, hardware_ids: hardwareIds,
      validated_ids: [], resolved: [], buddy_mode: "ORIENT", climax_started_at: null, cc_replay_rev: 0,
      orient_command_id: "", go_command_id: "", tree_command_id: "" };
    const historical = await request(url, "/api/collections/quest_sessions/records", {
      token: superuser, body: { session_uuid: sessionId, phase: "FINAL", phase_rev: 4, assignment_rev: 1,
        channel: 1, active: true, started_at: new Date().toISOString(), final_json: JSON.stringify(state) },
    });
    assert.equal(historical.config, null);
    for (const [index, hardware] of hardwareIds.entries()) {
      const body = { session_id: sessionId, expected_phase_rev: 4, expected_final_rev: 3,
        action: "resolve_missing", hardware_ids: [hardware], reason: "R".repeat(240), confirmed: true };
      const key = randomUUID();
      const result = await command(body, key);
      assert.equal(result.final.resolved_count, index + 1);
      if (index === hardwareIds.length - 1) {
        originalBody = body;
        originalKey = key;
        original = result;
      }
    }
    assert.equal(original.final.stage, "COUNTDOWN");
    assert.equal(original.final.resolved_count, 70);
    assert.equal(original.final.validated, 0);
    assert.equal(original.final.bulbs, 0);
    assert.equal(original.audit.reason.length, 240);
    assert.ok(Buffer.byteLength(JSON.stringify(original)) > 32768, "exercise the old storage limit");
    assert.deepEqual(await command(originalBody, originalKey), original);

    const replayBody = { session_id: sessionId, expected_phase_rev: original.phase_rev,
      expected_final_rev: original.final.final_rev, action: "replay_cc_effect" };
    for (let index = 0; index < 30; index++) {
      const replay = await command(replayBody);
      assert.equal(replay.final.cc_replay_rev, index + 1);
      assert.ok(replay.final.operations.length <= 25);
      for (const item of replay.final.operations) {
        assert.equal(item.result.final?.operations, undefined);
        assert.equal(item.result.final?.participants, undefined);
        assert.equal(item.result.final?.resolved, undefined);
      }
    }
    const tree = await command({ ...replayBody, action: "final_tree",
      reason: "Arrêt du test de capacité", confirmed: true });
    assert.equal(tree.final.stage, "TREE");
    assert.equal(tree.final.climax_started_at, null);
    assert.equal(tree.audit.reason, "Arrêt du test de capacité");
    assert.deepEqual(await command(originalBody, originalKey), original);
    const current = await snapshot();
    assert.equal(current.start_chapter, "CHALLENGE_1");
    assert.equal(current.final.stage, "TREE");
    const publicSnapshot = await request(url, "/api/quest/public/snapshot");
    assert.equal(publicSnapshot.session.start_chapter, "CHALLENGE_1");
    assert.equal(current.final.operations.length, 25);
    assert.equal(current.final.operations[0].action, "final_final_tree");
    assert.equal(current.final.operations[0].result.audit.reason, "Arrêt du test de capacité");
    assert.ok(current.final.operations.every((item) => Number.isFinite(Date.parse(item.at))));
    const unchanged = await request(url, `/api/collections/quest_sessions/records/${historical.id}`, {
      token: superuser,
    });
    assert.equal(unchanged.config, null);
    const operations = (await request(url,
      `/api/collections/quest_operations/records?perPage=200&filter=${encodeURIComponent(`session_uuid='${sessionId}'`)}`,
      { token: superuser })).items;
    assert.equal(operations.length, 101);
    assert.ok(operations.every((item) => item.result_json.length <= 131072));
    console.log("PASS: 70 maximum-length resolutions, 30 bounded audit replays, exact idempotency and early TREE");
  });
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
