import { test } from "node:test";
import assert from "node:assert/strict";
import { PocketBase, ApiError } from "../../web/admin/api.mjs";
import { Access } from "../../web/admin/access.mjs";

const origin = "https://pocketbase.example.invalid";
const route = "/api/collections/quest_users/auth-with-password";
function setup(fetcher, options = {}) {
  const entries = [];
  const api = new PocketBase(origin, fetcher, { ...options,
    diagnostic: (level, message) => entries.push({ level, message }) });
  return { api, entries };
}
test("fetch is invoked as a standalone function, never with a PocketBase receiver", async () => {
  let receiver;
  const { api } = setup(async function () {
    receiver = this;
    if (this !== undefined) throw new TypeError("Illegal invocation");
    return Response.json({ ok: true });
  });
  assert.deepEqual(await api.request("/api/health"), { ok: true });
  assert.equal(receiver, undefined);
});

test("client invocation errors are not reported as network failures", async () => {
  const { api } = setup(async () => { throw new TypeError("Illegal invocation"); });
  await assert.rejects(api.request("/api/health"), (error) => error.details.kind === "client");
});

test("HTTP authentication failures preserve status, URL and method without echoing payloads or credentials", async () => {
  for (const status of [400, 401, 403, 404, 429, 500]) {
    const calls = [];
    const { api, entries } = setup(async (url, options) => {
      calls.push({ url, options });
      return Response.json({ message: "private-password", error: "private-token",
        data: { password: "private-password" } }, { status });
    });
    await assert.rejects(api.login("quest_admin", "private-email", "private-password"), (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, status);
      assert.equal(error.details.httpStatus, status);
      assert.equal(error.details.kind, "http");
      assert.equal(error.details.method, "POST");
      assert.equal(error.details.url, origin + route);
      return true;
    });
    assert.equal(calls[0].url, origin + route);
    assert.equal(calls[0].options.redirect, "error");
    assert.match(entries.at(-1).message, new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(JSON.stringify(entries), /private-password|private-token|private-email|Authorization/);
  }
});

test("fetch rejection is not falsely diagnosed as an authentication failure or confirmed CORS", async () => {
  const { api, entries } = setup(async () => { throw new TypeError("private-secret"); });
  await assert.rejects(api.login("quest_bridge", "private-email", "private-password"), (error) => {
    assert.equal(error.status, 0);
    assert.equal(error.details.kind, "network");
    assert.equal(error.details.httpStatus, null);
    assert.match(error.message, /reseau ou CORS/);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(entries), /private-secret|private-password|private-email/);
});

test("observed fetch/body aborts are distinct from client timeouts and timing exports contain no native error text", async () => {
  for (const phase of ["fetch", "body"]) {
    const timings = [];
    const abort = () => { throw new DOMException("private-secret", "AbortError"); };
    const { api } = setup(async () => phase === "fetch" ? abort() :
      { ok: true, status: 200, json: abort });
    await assert.rejects(api.request("/api/health", { observe: (value) => timings.push(value) }), (error) => {
      assert.equal(error.details.kind, "abort");
      assert.equal(error.details.httpStatus, phase === "fetch" ? null : 200);
      assert.doesNotMatch(error.message, /private-secret/);
      return true;
    });
    assert.equal(timings.length, 1);
    assert.ok(timings[0].fetch_ms >= 0);
    assert.ok(timings[0].duration_ms >= timings[0].fetch_ms);
    assert.doesNotMatch(JSON.stringify(timings), /private-secret|Authorization|url/);
  }
});

test("a timeout reported by fetch is not attributed to the 8 s client timer", async () => {
  const { api } = setup(async () => { throw new DOMException("private-secret", "TimeoutError"); });
  await assert.rejects(api.request("/api/health"), (error) => {
    assert.equal(error.details.kind, "timeout");
    assert.equal(error.details.timeoutSource, "fetch");
    assert.doesNotMatch(error.message, /8000|private-secret/);
    return true;
  });
});

test("observed enforced CSP violation is distinct from unobservable CORS and report-only CSP", async () => {
  for (const disposition of ["enforce", "report"]) {
    const events = new EventTarget();
    const { api } = setup(async (url) => {
      const event = new Event("securitypolicyviolation");
      Object.assign(event, { effectiveDirective: "connect-src", blockedURI: url, disposition });
      events.dispatchEvent(event);
      throw new TypeError("Failed to fetch");
    }, { events });
    await assert.rejects(api.login("quest_bridge", "bridge", "password"), (error) =>
      error.details.kind === (disposition === "enforce" ? "csp" : "network"));
  }
});

test("timeout aborts fetch and response-body reads; HTTP status remains available when received", async () => {
  for (const phase of ["fetch", "body"]) {
    let aborted = false;
    const { api } = setup(async (_, options) => {
      const stall = () => new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
      if (phase === "fetch") return stall();
      return { ok: true, status: 200, json: stall };
    }, { timeoutMs: 15 });
    await assert.rejects(api.login("quest_admin", "admin", "password"), (error) => {
      assert.equal(error.details.kind, "timeout");
      assert.equal(error.details.httpStatus, phase === "fetch" ? null : 200);
      assert.match(error.message, /Timeout PocketBase \(15 ms\)/);
      return true;
    });
    assert.equal(aborted, true);
  }
});

test("non-JSON proxy errors preserve HTTP status and never log response HTML", async () => {
  for (const status of [200, 400, 401, 403, 404, 502]) {
    const { api, entries } = setup(async () => new Response("<html>private-secret</html>", { status }));
    await assert.rejects(api.login("quest_admin", "admin", "password"), (error) =>
      error.details.kind === "response" && error.details.httpStatus === status &&
      error.status === (status === 200 ? 502 : status));
    assert.doesNotMatch(JSON.stringify(entries), /private-secret/);
  }
});

test("native PocketBase realtime subscription accepts 204, but auth still requires JSON", async () => {
  const { api, entries } = setup(async () => new Response(null, { status: 204 }));
  assert.equal(await api.request("/api/realtime", { body: { clientId: "test", subscriptions: ["quest/public"] } }), null);
  assert.match(entries.at(-1).message, /HTTP 204 \(abonnement SSE\)/);
  await assert.rejects(api.login("quest_admin", "admin", "private-password"),
    (error) => error.details.kind === "response" && error.details.httpStatus === 204);
});

test("request diagnostics strip query values and Authorization; restoration retains the precise failure", async () => {
  const { api, entries } = setup(async () => Response.json({ message: "private-token" }, { status: 401 }));
  api.tokens.set("quest_admin", "private-token");
  await assert.rejects(api.request("/api/quest/admin/snapshot?secret=private-token", { role: "quest_admin" }));
  assert.doesNotMatch(JSON.stringify(entries), /private-token|secret=|Authorization/);
  const notices = [], access = new Access(api, null, (message) => notices.push(message));
  const token = `header.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url")}.signature`;
  access.accounts.quest_bridge = { email: "bridge", remember: true, token };
  await access.restore();
  assert.equal(api.tokens.size, 0);
  assert.equal(access.accounts.quest_bridge.token, undefined);
  assert.ok(notices.some((message) => message.includes("HTTP 401") && message.includes("/auth-refresh")));
});
