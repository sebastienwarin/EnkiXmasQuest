const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");

const source = path.resolve(__dirname, "../../backend/pocketbase/pb_migrations");
const migration = "1700000015_final_climax_history.js";
const photoAt = "2026-10-25T10:00:00.123Z";
const treeAt = "2026-10-25T10:00:08.000Z";

function finalState(stage, extra = {}) {
  return {
    final_rev: stage === "PHOTO" ? 5 : 6, stage, stage_started_at: stage === "PHOTO" ? photoAt : treeAt,
    deadline_at: null, assignment_rev: 1, expected: 1, hardware_ids: ["0000000000000001"],
    validated_ids: ["0000000000000001"], resolved: [], buddy_mode: stage === "PHOTO" ? "WHITE" : "TREE",
    cc_replay_rev: 0, orient_command_id: "", go_command_id: "", tree_command_id: "", ...extra,
  };
}

async function main(binary) {
  const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "quest-final-migrations-"));
  const expected = new Map();
  try {
    for (const name of fs.readdirSync(source)) {
      if (name !== migration) fs.copyFileSync(path.join(source, name), path.join(migrationsDir, name));
    }
    await binarySmoke(binary, async (url, password, restarted) => {
      const token = (await request(url, "/api/collections/_superusers/auth-with-password", {
        body: { identity: "smoke@example.invalid", password },
      })).token;
      if (!restarted) {
        const goId = randomUUID();
        const states = [
          ["photo", finalState("PHOTO"), photoAt],
          ["tree-after-photo", finalState("TREE", { go_command_id: goId }), photoAt],
          ["tree-before-photo", finalState("TREE"), null],
          ["tree-missing-proof", finalState("TREE", { go_command_id: randomUUID() }), null],
          ["existing", finalState("TREE", { climax_started_at: "2026-10-24T11:00:00.000Z" }),
            "2026-10-24T11:00:00.000Z"],
        ];
        for (let i = 0; i < 101; i++) states.push([`archived-${i}`, finalState("TREE"), null]);
        let treeSession;
        for (const [name, state, climax] of states) {
          const sessionId = randomUUID();
          const active = name === "tree-after-photo";
          await request(url, "/api/collections/quest_sessions/records", {
            token, body: { session_uuid: sessionId, phase: active ? "FINAL" : "ARCHIVED",
              phase_rev: 10, assignment_rev: 1, channel: 1, active, final_json: JSON.stringify(state) },
          });
          expected.set(sessionId, { state, climax });
          if (active) treeSession = sessionId;
        }
        await request(url, "/api/collections/quest_command_outbox/records", {
          token, body: { operation_id: goId, usb_id: randomUUID(), session_uuid: treeSession,
            command_type: "FINAL_GO", frame_json: JSON.stringify({ v: 1, t: "FINAL_GO", id: goId }),
            transport_status: "driver_accepted", business_status: "cancelled", created_at: photoAt },
        });
        const before = await request(url, "/api/quest/public/snapshot");
        assert.equal(before.final.stage, "TREE");
        assert.equal(before.final.climax_started_at, null);
        return;
      }

      const records = (await request(url, "/api/collections/quest_sessions/records?perPage=200", { token })).items;
      assert.equal(records.length, expected.size);
      for (const record of records) {
        const original = expected.get(record.session_uuid);
        assert.ok(original);
        const migrated = JSON.parse(record.final_json);
        assert.equal(migrated.climax_started_at, original.climax);
        assert.deepEqual(migrated, { ...original.state, climax_started_at: original.climax });
      }
      const after = await request(url, "/api/quest/public/snapshot");
      assert.equal(after.final.stage, "TREE");
      assert.equal(after.final.climax_started_at, photoAt);
      console.log("PASS: additive climax migration, legacy PHOTO/TREE evidence, unknown history, 106 sessions and public projection");
    }, {
      migrationsDir,
      beforeRestart: () => fs.copyFileSync(path.join(source, migration), path.join(migrationsDir, migration)),
    });
  } finally {
    fs.rmSync(migrationsDir, { recursive: true, force: true });
  }
}

if (require.main === module) main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
