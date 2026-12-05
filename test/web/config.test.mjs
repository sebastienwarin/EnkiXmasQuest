import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { loadConfig, configuredUrl } from "../../web/admin/config.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const pb = "http://127.0.0.1:8090/";
const web = "https://quest.example.invalid/";
const deploymentPb = "https://pocketbase.example.invalid/";

test("local and deployment URL examples live in configuration, never in JavaScript modules", async () => {
  assert.equal(JSON.parse(read("web/admin/runtime-config.json")).POCKETBASE_URL, pb);
  assert.ok(read("web/Dockerfile").includes(`ENV POCKETBASE_URL=${deploymentPb}`));
  assert.ok(read("web/deploy/portainer.stack.yaml").includes(`POCKETBASE_URL:-${deploymentPb}`));
  assert.ok(read("web/deploy/.env.example").includes(`POCKETBASE_URL=${deploymentPb}`));
  assert.ok(read("web/deploy/.env.example").includes(web));
  assert.ok(read("web/DEPLOYMENT.md").includes(web));
  const configuredUrls = [pb, web, deploymentPb];
  for (const name of readdirSync(new URL("../../web/admin/", import.meta.url)).filter((name) => name.endsWith(".mjs"))) {
    const source = read(`web/admin/${name}`);
    for (const url of configuredUrls) assert.ok(!source.includes(url), `${name} embeds ${url}`);
  }
  const value = await loadConfig(async (url, options) => {
    assert.ok(url.pathname.endsWith("/runtime-config.json"));
    assert.equal(options.cache, "no-store");
    return Response.json({ POCKETBASE_URL: pb });
  });
  assert.equal(value, pb.slice(0, -1));
  assert.doesNotMatch(read("web/admin/index.html"), /http-equiv="Content-Security-Policy"|value="https:/);
});

test("runtime overrides are validated, invalid or unavailable config never silently falls back", async () => {
  assert.equal(await loadConfig(async () => Response.json({ POCKETBASE_URL: "https://override.invalid/pb/" })),
    "https://override.invalid/pb");
  for (const value of ["http://remote.invalid", "https://user:password@host.invalid", "https://host.invalid/?token=x", undefined]) {
    await assert.rejects(loadConfig(async () => Response.json({ POCKETBASE_URL: value })));
  }
  await assert.rejects(loadConfig(async () => Response.json({}, { status: 404 })), /HTTP 404/);
  await assert.rejects(loadConfig(async () => new Response("not JSON")));
  await assert.rejects(loadConfig(async () => { throw new TypeError("offline"); }), /reseau\/CSP/);
  const notices = [];
  assert.equal(configuredUrl(pb.slice(0, -1), "https://previous.invalid",
    (message) => notices.push(message)), pb.slice(0, -1));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /sans migration/);
});

async function withServer(override, check) {
  const reserve = net.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const env = { ...process.env };
  delete env.POCKETBASE_URL;
  if (override) env.POCKETBASE_URL = override;
  const child = spawn(process.execPath, ["tools/Serve-Admin.cjs", String(port)],
    { cwd: new URL("../../", import.meta.url), env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  const exit = once(child, "exit");
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`Server startup failed: ${output}`);
      if (output.includes("Regie locale")) { ready = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(ready, `local server readiness timeout: ${output}`);
    await check(`http://127.0.0.1:${port}`, output);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
}

test("real local server aligns CSP and JSON on default/new root paths and runtime overrides", async () => {
  for (const override of [undefined, "https://override.invalid/pb/", "http://localhost:8090"]) {
    const expected = (override || pb).replace(/\/$/, "");
    await withServer(override, async (base, output) => {
      assert.ok(output.includes(expected));
      for (const prefix of ["", "/admin"]) {
        const page = await fetch(`${base}${prefix}/`);
        assert.equal(page.status, 200);
        const csp = page.headers.get("content-security-policy");
        assert.ok(csp.includes(`connect-src 'self' ${new URL(expected).origin};`));
        assert.doesNotMatch(csp, /connect-src https:|localhost:\*|unsafe-inline/);
        assert.match(page.headers.get("permissions-policy"), /serial=\(self\)/);
        const config = await fetch(`${base}${prefix}/runtime-config.json`);
        assert.equal(config.headers.get("cache-control"), "no-store");
        assert.equal((await config.json()).POCKETBASE_URL, expected);
        assert.equal((await fetch(`${base}${prefix}/config.mjs`)).status, 200);
      }
      assert.equal((await fetch(`${base}/enki-xmas/admin/`)).status, 404);
    });
  }
});
