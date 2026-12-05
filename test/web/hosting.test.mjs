import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const nginx = read("web/deploy/nginx.conf.template");

test("nginx serves exact app paths, preserves secure proxy redirects and permits self WebSerial", () => {
  for (const app of ["admin", "team", "control-center", "ble-test"]) {
    assert.match(read(`web/${app}/index.html`), /<!doctype html>/i);
    assert.ok(nginx.includes(`location = /${app} { return 301 /${app}/; }`));
  }
  assert.match(nginx, /absolute_redirect off/);
  assert.match(nginx, /serial=\(self\), bluetooth=\(self\)/);
  assert.match(nginx, /frame-ancestors 'none'/);
  assert.match(nginx, /script-src 'self'; style-src 'self'/);
  assert.doesNotMatch(nginx, /unsafe-inline|unsafe-eval|connect-src https:/);
  assert.match(nginx, /connect-src 'self' \$\{QUEST_CONNECT_SOURCE\}/);
  assert.match(nginx, /text\/javascript mjs/);
  assert.match(nginx, /Cache-Control "no-store" always/);
  assert.match(nginx, /location \/ \{ return 404; \}/);
  assert.match(read("web/team/index.html"), /id="word-form"/);
  assert.match(read("web/team/index.html"), /aria-live="polite"/);
  assert.match(read("web/control-center/index.html"), /id="teams"/);
  assert.match(read("web/control-center/index.html"), /id="validated"/);
  assert.match(read("web/team/app.mjs"), /teamAccess/);
  assert.match(read("web/team/app.mjs"), /submitWord/);
  assert.match(read("web/control-center/app.mjs"), /publicSnapshot/);
  assert.match(read("web/control-center/app.mjs"), /word_validated/);
  assert.match(read("web/control-center/index.html"), /assets\/logo\.svg/);
  assert.match(read("web/control-center/index.html"), /Le mot secret/);
  assert.match(read("web/control-center/index.html"), /La course des traîneaux/);
  assert.match(read("web/control-center/index.html"), /Illumine Noël/);
  assert.doesNotMatch(read("web/team/app.mjs") + read("web/control-center/app.mjs"),
    /SAPIN|FLOCON|LUMIERE|hardware_id|assignment\.letter|innerHTML|outerHTML|insertAdjacentHTML/);
});

test("image and stack expose only Web with runtime public configuration, no secrets or backend volumes", () => {
  const dockerfile = read("web/Dockerfile"), stack = read("web/deploy/portainer.stack.yaml");
  assert.match(dockerfile, /COPY team\/\*\.html team\/\*\.css team\/\*\.mjs/);
  assert.match(dockerfile, /COPY control-center\/\*\.html control-center\/\*\.css control-center\/\*\.mjs/);
  assert.match(dockerfile, /COPY control-center\/assets\/team-qr\.png/);
  assert.match(dockerfile, /COPY control-center\/assets\/logo\.svg/);
  assert.match(dockerfile, /COPY control-center\/symbol-registry-v2\.json/);
  assert.match(nginx, /location = \/control-center\/assets\/team-qr\.png/);
  assert.match(nginx, /location = \/control-center\/assets\/logo\.svg/);
  assert.match(nginx, /location = \/control-center\/symbol-registry-v2\.json/);
  assert.match(dockerfile, /POCKETBASE_URL=https:\/\/pocketbase\.example\.invalid\//);
  assert.match(dockerfile, /EXPOSE 8080/);
  assert.doesNotMatch(dockerfile, /COPY \. |COPY \.\/|backend|password|TOKEN|SECRET/);
  assert.match(stack, /QUEST_WEB_IMAGE:\?Set .*digest/);
  assert.match(stack, /QUEST_WEB_BIND_ADDRESS:-127\.0\.0\.1/);
  assert.match(stack, /QUEST_WEB_PORT:-8088/);
  assert.doesNotMatch(stack, /pb_data|pb_public|docker\.sock|privileged:|REGISTRY_TOKEN/);
  const script = read("web/deploy/40-quest-config.sh");
  assert.ok(!script.includes("\r"), "Docker entrypoint must use LF");
  assert.match(script, /set -eu/);
  assert.match(script, /envsubst '\$\{QUEST_CONNECT_SOURCE\}'/);
  assert.match(script, /exit 1/);
});

test("Admin rendering avoids HTML injection and keeps authentication separate from the durable queue", () => {
  for (const file of readdirSync(new URL("../../web/admin/", import.meta.url)).filter((file) => file.endsWith(".mjs"))) {
    assert.doesNotMatch(read(`web/admin/${file}`), /innerHTML|outerHTML|insertAdjacentHTML|\beval\(/, file);
  }
  const access = read("web/admin/access.mjs");
  assert.doesNotMatch(access, /indexedDB|deleteDatabase/);
  assert.doesNotMatch(access, /setItem\([^)]*password/);
  assert.match(read("web/admin/app.mjs"), /await access\.restore\(\)/);
  assert.match(read("web/admin/index.html"), /id="forget"/);
  assert.equal((read("web/admin/index.html").match(/name="remember"/g) || []).length, 2);
});

test("runtime URL validation rejects configuration injection before any file write",
  { skip: process.platform === "win32" ? "POSIX shell check runs on the Linux CI runner" : false }, () => {
    const validation = read("web/deploy/40-quest-config.sh").split("export QUEST_CONNECT_SOURCE")[0];
    for (const value of ["https://pocketbase.example.invalid/", "https://custom.invalid:8443/pb/",
      "https://host.invalid", "https://127.0.0.1:443/"]) {
      const result = spawnSync("sh", ["-s"], { input: validation, encoding: "utf8",
        env: { ...process.env, POCKETBASE_URL: value } });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    }
    for (const value of ["", "http://localhost", "https://user:pass@host.invalid", "https://host.invalid/?x=1",
      "https://host.invalid/#x", 'https://host.invalid/";alert(1)', "https://good.invalid\nhttps://evil.invalid",
      "https://good.invalid/\n\";alert(1)", "https://host.invalid:99999", "https://host.invalid:0"]) {
      const result = spawnSync("sh", ["-s"], { input: validation, encoding: "utf8",
        env: { ...process.env, POCKETBASE_URL: value } });
      assert.ifError(result.error);
      assert.notEqual(result.status, 0, `unsafe URL accepted: ${JSON.stringify(value)}`);
      assert.match(result.stderr, /POCKETBASE_URL must/);
    }
  });
