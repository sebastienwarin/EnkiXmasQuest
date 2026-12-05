const { test } = require("node:test");
const assert = require("node:assert/strict");
const { webPath, select } = require("./select-web.cjs");

test("Web Git selector includes shared inputs and excludes backend-only and firmware-only changes", () => {
  for (const path of ["web/admin/app.mjs", "web/Dockerfile", "web/deploy/nginx.conf.template",
    "test/web/access.test.mjs", "test/fixtures/contract-v1.jsonl", ".gitea/workflows/web.yaml",
    "tools/Serve-Admin.cjs", "GAME_SPEC.md", "TECHNICAL_CONTRACTS.md"]) assert.ok(webPath(path), path);
  for (const path of ["backend/pocketbase/Dockerfile", ".gitea/workflows/pocketbase.yaml",
    "test/backend/quest-domain.test.cjs", "firmware/gateway/src/main.cpp", "README.md"]) {
    assert.ok(!webPath(path), path);
  }
});

test("Git selection handles push diffs, PR merge-base, manual runs, new branches and NUL filenames", () => {
  const sha = "a".repeat(40), calls = [];
  const git = (args) => { calls.push(args); return "README.md\0web/admin/a file\nwith newline.mjs\0"; };
  assert.ok(select({ EVENT_NAME: "push", BEFORE_SHA: sha }, git));
  assert.deepEqual(calls.at(-1), ["diff", "--no-renames", "--name-only", "-z", `${sha}..HEAD`, "--"]);
  assert.ok(select({ EVENT_NAME: "pull_request", BASE_SHA: sha }, git));
  assert.deepEqual(calls.at(-1), ["diff", "--no-renames", "--name-only", "-z", `${sha}...HEAD`, "--"]);
  assert.ok(select({ EVENT_NAME: "workflow_dispatch" }, () => assert.fail("no diff for manual runs")));
  assert.ok(select({ EVENT_NAME: "push", BEFORE_SHA: "0".repeat(40) }, git));
  assert.deepEqual(calls.at(-1), ["ls-files", "-z"]);
  assert.equal(select({ EVENT_NAME: "push", BEFORE_SHA: sha }, () => "backend/pocketbase/Dockerfile\0"), false);
  assert.throws(() => select({ EVENT_NAME: "push", BEFORE_SHA: "--malicious" }, git), /Invalid/);
  assert.throws(() => select({ EVENT_NAME: "schedule" }, git), /Unsupported/);
  assert.throws(() => select({ EVENT_NAME: "push", BEFORE_SHA: sha }, () => { throw new Error("missing base"); }), /missing base/);
});
