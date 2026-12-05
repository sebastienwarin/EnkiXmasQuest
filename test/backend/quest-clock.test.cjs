const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { runClock } = require("../../backend/pocketbase/quest-clock.cjs");

async function server(handler) {
  const instance = http.createServer(handler);
  await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${instance.address().port}`,
    close: () => new Promise((resolve) => instance.close(resolve)) };
}

test("clock refuses remote plaintext, missing credentials and credentials in URLs", async () => {
  for (const base of ["http://untrusted.invalid", "https://user:password@example.invalid",
    "https://example.invalid/path", "https://example.invalid/?timestamp=1"]) {
    await assert.rejects(runClock({ base, identity: "clock", password: "secret", signal: new AbortController().signal }),
      /Clock requires/);
  }
  await assert.rejects(runClock({ base: "http://localhost", signal: new AbortController().signal }),
    /credentials are required/);
});

test("clock authenticates, sends no client timestamp, runs a single request and reauthenticates on 401", async () => {
  const controller = new AbortController();
  let inflight = 0, maxInflight = 0, authentications = 0, ticks = 0, accepted = 0;
  const errors = [];
  const local = await server(async (req, res) => {
    maxInflight = Math.max(maxInflight, ++inflight);
    let text = "";
    for await (const chunk of req) text += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("auth-with-password")) {
      authentications++;
      res.end(JSON.stringify({ token: "local-clock-token", record: { role: "quest_clock" } }));
    } else {
      assert.equal(req.url, "/api/quest/race/clock/tick");
      assert.deepEqual(JSON.parse(text), {});
      assert.equal(req.headers.authorization, "local-clock-token");
      await delay(20);
      if (++ticks === 1) { res.statusCode = 401; res.end("{}"); }
      else res.end(JSON.stringify({ expired: 0, server_now: new Date().toISOString() }));
    }
    inflight--;
  });
  try {
    await runClock({ base: local.url, identity: "clock", password: "secret", signal: controller.signal,
      log: (message) => errors.push(message),
      onTick: () => { if (++accepted === 2) controller.abort(); } });
    assert.equal(maxInflight, 1);
    assert.equal(authentications, 2);
    assert.equal(accepted, 2);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /HTTP 401/);
    assert.ok(!errors[0].includes("secret"));
  } finally { controller.abort(); await local.close(); }
});

test("clock retries are bounded, errors explicit and wrong roles never reach tick", async () => {
  let requests = 0;
  const errors = [];
  const local = await server((req, res) => {
    requests++;
    assert.ok(req.url.endsWith("auth-with-password"));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ token: "not-clock", record: { role: "quest_admin" } }));
  });
  try {
    await assert.rejects(runClock({
      base: local.url, identity: "clock", password: "secret", signal: new AbortController().signal,
      log: (message) => errors.push(message),
    }), /after five attempts/);
    assert.equal(requests, 5);
    assert.equal(errors.length, 5);
    errors.forEach((message) => assert.match(message, /wrong role/));
  } finally { await local.close(); }
});
