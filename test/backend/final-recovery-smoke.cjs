const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

async function clockTick(url, password) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "quest-final-clock-"));
  const passwordFile = path.join(directory, "password");
  const healthFile = path.join(directory, "health");
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  const child = spawn(process.execPath, [path.join(__dirname, "..", "..", "backend", "pocketbase", "quest-clock.cjs")], {
    env: { ...process.env, QUEST_CLOCK_URL: url, QUEST_CLOCK_IDENTITY: "quest_clock@example.invalid",
      QUEST_CLOCK_PASSWORD_FILE: passwordFile, QUEST_CLOCK_HEALTH_FILE: healthFile },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "", startupError;
  child.stderr.on("data", (chunk) => { errors += chunk; });
  child.once("error", (error) => { startupError = error; });
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const timeout = Date.now() + 8000;
    while (!fs.existsSync(healthFile)) {
      if (startupError) throw startupError;
      if (child.exitCode !== null || child.signalCode !== null || Date.now() >= timeout) {
        throw new Error(`quest-clock did not complete a tick: ${errors}`);
      }
      await delay(50);
    }
    assert.match(fs.readFileSync(healthFile, "utf8"), /^\d+$/);
    assert.equal(errors, "", `quest-clock reported an error: ${errors}`);
  } finally {
    if (!startupError && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main(binary) {
  let sessionId, sessionRecordId, assignmentRev, hardwareIds, orientationFrame;
  await binarySmoke(binary, async (url, password, restarted) => {
    const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    })).token;
    if (!restarted) {
      for (const role of ["quest_admin", "quest_bridge", "quest_clock"]) {
        await request(url, "/api/collections/quest_users/records", {
          token: superuser, body: { email: `${role}@example.invalid`, role, password, passwordConfirm: password },
        });
      }
    }
    const auth = async (role) => (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: `${role}@example.invalid`, password },
    })).token;
    const admin = await auth("quest_admin"), bridge = await auth("quest_bridge");
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${sessionId}`, { token: admin });
    const records = async (table, extra = "") => (await request(url,
      `/api/collections/${table}/records?perPage=100&filter=${encodeURIComponent(`session_uuid='${sessionId}'${extra}`)}`,
      { token: superuser })).items;
    const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
    const mutation = (route, body, status = 200, key = randomUUID()) => request(url, route, {
      token: admin, status, headers: { "Idempotency-Key": key }, body,
    });
    const transition = async (action, extra = {}) => mutation("/api/quest/admin/transition", {
      session_id: sessionId, expected_phase_rev: (await snapshot()).phase_rev, action, ...extra,
    });
    const finalAction = async (action, extra = {}, status = 200) => {
      const current = await snapshot();
      return mutation("/api/quest/final/admin/command", {
        session_id: sessionId, expected_phase_rev: current.phase_rev,
        ...(["begin_final", "begin_final_direct"].includes(action) ? {} :
          { expected_final_rev: current.final.final_rev }), action, ...extra,
      }, status);
    };

    if (!restarted) {
      sessionId = (await mutation("/api/quest/admin/session", { channel: 1 }, 201)).session_id;
      hardwareIds = Array.from({ length: 5 }, (_, index) => (index + 1).toString(16).padStart(16, "0"));
      for (const hardware of hardwareIds) await ingest({
        v: 1, t: "HELLO", s: sessionId, h: hardware, b: "1111111111111111", q: 1, fw: "test-buddy",
      });
      await transition("close_registration");
      await transition("create_assignments");
      const frozen = await snapshot();
      assert.equal(frozen.assignments.length, 5);
      assert.equal(frozen.teams.length, 1);
      assignmentRev = frozen.assignment_rev;
      for (const hardware of hardwareIds.slice(0, -1)) await ingest({
        v: 1, t: "ASSIGN_ACK", s: sessionId, h: hardware, b: "1111111111111111", q: 2, rev: assignmentRev,
      });
      assert.equal((await finalAction("begin_final", {}, 409)).error, "INVALID_PHASE");
      const directOptions = { reason: "Recette finale directe N=5", confirmed: true };
      assert.equal((await finalAction("begin_final_direct", directOptions, 409)).error, "ASSIGNMENT_ACKS_PENDING");
      await ingest({ v: 1, t: "ASSIGN_ACK", s: sessionId, h: hardwareIds[4],
        b: "1111111111111111", q: 2, rev: assignmentRev });

      const sessionRecord = (await records("quest_sessions"))[0];
      sessionRecordId = sessionRecord.id;
      const directKey = randomUUID();
      const directBody = { session_id: sessionId, expected_phase_rev: (await snapshot()).phase_rev,
        action: "begin_final_direct", ...directOptions };
      const started = await mutation("/api/quest/final/admin/command", directBody, 200, directKey);
      assert.deepEqual(await mutation("/api/quest/final/admin/command", directBody, 200, directKey), started);
      assert.equal(started.final.stage, "REVEAL");
      assert.equal(started.final.final_rev, 1);
      assert.equal(started.final.entry, "DIRECT");
      assert.equal(started.final.expected, 5);
      assert.equal(started.final.climax_started_at, null);
      assert.equal(started.audit.reason, directOptions.reason);
      assert.equal((await records("quest_operations", " && action='final_begin_direct'")).length, 1);
      assert.equal((await records("quest_race_fixtures")).length, 0);
      assert.equal((await records("quest_duels")).length, 0);
      assert.equal((await records("quest_command_outbox", " && command_type='GAME_START'")).length, 0);
      assert.equal((await records("quest_command_outbox", " && command_type='FINAL_GO'")).length, 0);
      const sync = await ingest({ v: 1, t: "SYNC_REQUEST", s: sessionId, h: hardwareIds[0],
        b: "1111111111111111", q: 3, rev: assignmentRev });
      assert.ok(sync.commands.some((command) => command.frame?.t === "SYNC_STATE" &&
        command.frame.phase === "SEQUENCE" && command.frame.mode === "WAIT"));
      assert.equal((await finalAction("begin_final_direct", directOptions, 409)).error, "INVALID_PHASE");
      await delay(Math.max(0, Date.parse(started.final.deadline_at) - Date.now() + 50));
      await clockTick(url, password);
      const oriented = await snapshot();
      assert.equal(oriented.final.stage, "ORIENTATION");
      assert.equal(oriented.final.final_rev, 2);
      assert.equal(oriented.final.climax_started_at, null);
      for (const frame of [
        { b: "2222222222222222", rev: assignmentRev, final_rev: oriented.final.final_rev, q: 10 },
        { b: "1111111111111111", rev: assignmentRev + 1, final_rev: oriented.final.final_rev, q: 11 },
        { b: "1111111111111111", rev: assignmentRev, final_rev: 1, q: 12 },
      ]) {
        const rejected = await ingest({ v: 1, t: "ORIENTATION_LOCKED", s: sessionId, h: hardwareIds[0], ...frame });
        assert.equal(rejected.accepted, false);
      }
      const events = hardwareIds.map((hardware) => ({
        v: 1, t: "ORIENTATION_LOCKED", s: sessionId, h: hardware, b: "1111111111111111",
        q: 4, rev: assignmentRev, final_rev: oriented.final.final_rev,
      }));
      orientationFrame = events[0];
      const accepted = await Promise.all(events.map(ingest));
      assert.ok(accepted.every((result) => result.accepted && result.commands.some((command) =>
        command.frame?.t === "EVENT_ACK" && command.frame.accepted)));
      const repeated = await ingest(orientationFrame);
      assert.equal(repeated.duplicate, true);
      assert.equal(repeated.commands.some((command) => command.frame?.t === "EVENT_ACK" &&
        command.frame.h === orientationFrame.h && command.frame.q === orientationFrame.q &&
        command.frame.accepted), true);
      let current = await snapshot();
      assert.equal(current.final.stage, "COUNTDOWN");
      assert.equal(current.final.validated, 5);
      assert.equal(current.final.bulbs, 70);
      assert.equal(current.final.climax_started_at, null);
      const stored = JSON.parse((await records("quest_sessions"))[0].final_json);
      stored.stage_started_at = new Date().toISOString();
      stored.deadline_at = new Date(Date.parse(stored.stage_started_at) + 10000).toISOString();
      await request(url, `/api/collections/quest_sessions/records/${sessionRecordId}`, {
        token: superuser, method: "PATCH", body: { final_json: JSON.stringify(stored) },
      });
      await clockTick(url, password);
      assert.equal((await snapshot()).final.stage, "COUNTDOWN");
      stored.stage_started_at = new Date(Date.now() - 10001).toISOString();
      stored.deadline_at = new Date(Date.parse(stored.stage_started_at) + 10000).toISOString();
      await request(url, `/api/collections/quest_sessions/records/${sessionRecordId}`, {
        token: superuser, method: "PATCH", body: { final_json: JSON.stringify(stored) },
      });
      assert.equal((await records("quest_command_outbox", " && command_type='FINAL_GO'")).length, 0);
      return;
    }

    let current = await snapshot();
    assert.equal(current.final.stage, "COUNTDOWN");
    assert.equal(current.final.entry, "DIRECT");
    assert.equal(current.start_chapter, "FINAL");
    assert.equal(current.final.validated, 5);
    assert.equal(current.final.climax_started_at, null);
    const recovered = await ingest({ v: 1, t: "SYNC_REQUEST", s: sessionId, h: hardwareIds[0],
      b: "1111111111111111", q: 50, rev: assignmentRev });
    assert.ok(recovered.commands.some((command) => command.frame?.t === "SYNC_STATE" &&
      command.frame.phase === "FINAL" && command.frame.mode === "VALIDATED"));
    for (let attempt = 0; attempt < 2; attempt++) await clockTick(url, password);
    current = await snapshot();
    assert.equal(current.final.stage, "PHOTO");
    assert.equal(current.final.climax_started_at, current.final.stage_started_at);
    const climax = current.final.climax_started_at;
    const goRows = await records("quest_command_outbox", " && command_type='FINAL_GO'");
    assert.equal(goRows.length, 1);
    await finalAction("reemit_final_go");
    const reemitted = await records("quest_command_outbox", " && command_type='FINAL_GO'");
    assert.equal(reemitted.length, 1);
    assert.equal(reemitted[0].frame_json, goRows[0].frame_json);
    const repeated = await ingest(orientationFrame);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.commands.some((command) => command.frame?.t === "EVENT_ACK" && command.frame.accepted), true);

    const tree = await finalAction("final_tree", { reason: "Fin de la recette N=5", confirmed: true });
    assert.equal(tree.final.stage, "TREE");
    assert.equal(tree.final.climax_started_at, climax);
    assert.equal((await request(url, "/api/quest/public/snapshot")).final.climax_started_at, climax);
    assert.equal((await finalAction("reemit_final_go", {}, 409)).error, "INVALID_PHASE");
    const ending = await transition("archive_session", { reason: "Archivage de la recette N=5" });
    assert.equal(ending.phase, "ENDING");
    for (const [index, hardware] of hardwareIds.entries()) await ingest({
      v: 1, t: "SESSION_END_ACK", s: sessionId, h: hardware, b: "1111111111111111",
      q: 100 + index, id: ending.lifecycle.end_id,
    });
    assert.equal((await request(url, "/api/quest/public/snapshot")).session, null);
    const next = await mutation("/api/quest/admin/session", { channel: 1 }, 201);
    assert.notEqual(next.session_id, sessionId);
    const fresh = await request(url, "/api/quest/public/snapshot");
    assert.equal(fresh.final, null);
    assert.equal(fresh.race, null);
    console.log("PASS: direct FINAL N=5, real assignment/orientation ACKs, watchdog, restart, one GO, TREE and archive");
  });
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
