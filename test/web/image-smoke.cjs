// HTTP checks run inside the disposable container: no host port or runner networking assumption.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");

function docker(args, allowFailure = false) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 30000 });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) throw new Error(`Docker failed: ${result.stderr || result.stdout}`);
  return result;
}
const image = process.argv[process.argv.indexOf("--image") + 1];
assert.ok(process.argv.includes("--image") && image, "Usage: node test/web/image-smoke.cjs --image IMAGE");
const name = `quest-web-smoke-${randomUUID()}`;
const configured = "https://configured.example.invalid/pb/";
function get(route) {
  return docker(["exec", name, "wget", "-S", "-O", "-", `http://127.0.0.1:8080${route}`], true);
}
async function ready() {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (get("/healthz").status === 0) return;
    const state = docker(["inspect", "-f", "{{.State.Running}}", name]).stdout.trim();
    if (state !== "true") throw new Error("Web container stopped: " + docker(["logs", name]).stderr);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("HTTP readiness timeout");
}
async function main() {
  try {
    docker(["run", "-d", "--name", name, "-e", `POCKETBASE_URL=${configured}`, image]);
    await ready();
    docker(["exec", name, "nginx", "-t"]);
    for (const app of ["admin", "team", "control-center", "ble-test"]) {
      const response = get(`/${app}/`);
      assert.equal(response.status, 0, response.stderr);
      assert.match(response.stderr, /HTTP\/1\.1 200/);
      assert.match(response.stderr, /Content-Type: text\/html/i);
      assert.match(response.stderr, /Permissions-Policy: serial=\(self\), bluetooth=\(self\)/i);
      assert.match(response.stderr, /X-Content-Type-Options: nosniff/i);
      assert.match(response.stderr, /Referrer-Policy: no-referrer/i);
      assert.match(response.stderr, /Cache-Control: no-store/i);
      assert.match(response.stderr, /frame-ancestors 'none'/);
      assert.match(response.stderr, /connect-src 'self' https:\/\/configured\.example\.invalid/);
      assert.match(response.stdout, /<!doctype html>/i);
      const redirect = get(`/${app}`);
      assert.match(redirect.stderr, /HTTP\/1\.1 301/);
      assert.match(redirect.stderr, new RegExp(`Location: /${app}/\\s`, "i"));
      assert.equal(redirect.status, 0);
    }
    for (const route of ["/admin/app.mjs", "/admin/access.mjs", "/admin/config.mjs", "/admin/race.mjs",
      "/team/app.mjs", "/team/quest-client.mjs", "/control-center/app.mjs",
      "/control-center/audio-ui.mjs", "/control-center/audio-core.mjs",
      "/control-center/audio-config.mjs", "/control-center/audio-media.mjs",
      "/control-center/race-view.mjs", "/control-center/symbols.mjs",
      "/ble-test/app.js", "/ble-test/lucide.min.js"]) {
      const response = get(route);
      assert.equal(response.status, 0, response.stderr);
      assert.match(response.stderr, /Content-Type: (text|application)\/javascript/i);
    }
    for (const route of ["/admin/style.css", "/team/style.css", "/control-center/style.css", "/ble-test/styles.css"]) {
      assert.match(get(route).stderr, /Content-Type: text\/css/i);
    }
    const qr = get("/control-center/assets/team-qr.png");
    assert.equal(qr.status, 0, qr.stderr);
    assert.match(qr.stderr, /HTTP\/1\.1 200/);
    assert.match(qr.stderr, /Content-Type: image\/png/i);
    assert.match(qr.stderr, /Cache-Control: no-store/i);
    const registry = get("/control-center/symbol-registry-v2.json");
    assert.equal(registry.status, 0, registry.stderr);
    assert.match(registry.stderr, /Content-Type: application\/json/i);
    assert.equal(JSON.parse(registry.stdout).symbols.length, 7);
    const audioManifest = get("/control-center/audio.json");
    assert.equal(audioManifest.status, 0, audioManifest.stderr);
    assert.match(audioManifest.stderr, /Content-Type: application\/json/i);
    assert.match(audioManifest.stderr, /Cache-Control: no-store/i);
    assert.equal(JSON.parse(audioManifest.stdout).schemaVersion, 1);
    for (const route of ["/admin/README.md", "/deploy/portainer.stack.yaml", "/Dockerfile",
      "/api/health", "/admin/missing.mjs", "/admin/.env",
      "/control-center/assets/audio/.gitkeep", "/control-center/assets/audio/missing.mp3"]) {
      assert.match(get(route).stderr, /HTTP\/1\.1 404/, route);
    }
    assert.match(get("/team/").stdout, /id="word-form"/);
    assert.match(get("/control-center/").stdout, /id="teams"/);
    assert.equal(JSON.parse(get("/admin/runtime-config.json").stdout).POCKETBASE_URL, configured);
    const defaults = docker(["run", "--rm", "--entrypoint", "/bin/sh", image, "-c",
      "/docker-entrypoint.d/40-quest-config.sh && cat /usr/share/nginx/html/admin/runtime-config.json"]);
    assert.equal(JSON.parse(defaults.stdout).POCKETBASE_URL, "https://pocketbase.example.invalid/");
    docker(["restart", name]);
    await ready();
    assert.equal(JSON.parse(get("/admin/runtime-config.json").stdout).POCKETBASE_URL, configured);
    const config = get("/admin/runtime-config.json");
    assert.match(config.stderr, /Content-Type: application\/json/i);
    assert.match(config.stderr, /Cache-Control: no-store/i);
    // Invalid public configuration must stop startup, never inject script/config.
    for (const invalid of ['https://bad.invalid/";alert(1)', "http://remote.invalid",
      "https://user:pass@host.invalid", "https://good.invalid/\n\";alert(1)", "https://good.invalid\nhttps://bad.invalid"]) {
      const result = docker(["run", "--rm", "-e", `POCKETBASE_URL=${invalid}`,
        "--entrypoint", "/docker-entrypoint.d/40-quest-config.sh", image], true);
      assert.notEqual(result.status, 0, "unsafe runtime URL accepted");
      assert.match(result.stderr, /must be an HTTPS URL/);
    }
    const invalidPort = docker(["run", "--rm", "-e", "POCKETBASE_URL=https://host.invalid:99999",
      "--entrypoint", "/docker-entrypoint.d/40-quest-config.sh", image], true);
    assert.notEqual(invalidPort.status, 0);
    assert.match(invalidPort.stderr, /port between 1 and 65535/);
    console.log("PASS: four apps, public UI assets, redirects, CSP/WebSerial headers, runtime config, 404s and restart");
  } finally {
    const result = docker(["rm", "-f", name], true);
    if (result.status !== 0) throw new Error(`Smoke cleanup failed: ${result.stderr}`);
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
