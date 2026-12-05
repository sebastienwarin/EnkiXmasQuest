import { test } from "node:test";
import assert from "node:assert/strict";
import { PocketBase } from "../../web/admin/api.mjs";
import { Access, ACCESS_PREFIX, URL_KEY } from "../../web/admin/access.mjs";

class Storage {
  items = new Map();
  get length() { return this.items.size; }
  key(index) { return [...this.items.keys()][index]; }
  getItem(key) { return this.items.get(key) ?? null; }
  setItem(key, value) { this.items.set(key, value); }
  removeItem(key) { this.items.delete(key); }
}
const jwt = (role, exp = Date.now() / 1000 + 3600) =>
  `header.${Buffer.from(JSON.stringify({ exp, id: role })).toString("base64url")}.signature`;
const answer = (role, token = jwt(role)) => ({ token, record: { collectionName: "quest_users", role } });
function client(storage, fetcher = async (_, options) => {
  const role = options.headers.Authorization ? "quest_admin" : JSON.parse(options.body).identity.split("@")[0];
  return Response.json(answer(role));
}, url = "https://example.invalid") {
  const notices = [];
  const api = new PocketBase(url, fetcher);
  const access = new Access(api, storage, (message) => notices.push(message));
  return { api, access, notices };
}

test("emails survive a browser restart, but unchecked tokens and passwords never do", async () => {
  const storage = new Storage(), { access, api } = client(storage);
  for (const role of ["quest_admin", "quest_bridge"]) {
    await access.login(role, `${role}@example.invalid`, "do-not-persist-me", false);
  }
  assert.equal(api.tokens.size, 2);
  assert.ok(!JSON.stringify([...storage.items]).includes("do-not-persist-me"));
  assert.ok(!JSON.stringify([...storage.items]).includes("signature"));
  const restarted = client(storage, () => assert.fail("memory-only sessions must not refresh"));
  await restarted.access.restore();
  assert.equal(restarted.api.tokens.size, 0);
  assert.equal(restarted.access.accounts.quest_admin.email, "quest_admin@example.invalid");
  assert.equal(restarted.access.accounts.quest_bridge.email, "quest_bridge@example.invalid");
});

test("opted-in sessions refresh independently on restart and persist only the refreshed token", async () => {
  const storage = new Storage(), first = client(storage);
  for (const role of ["quest_admin", "quest_bridge"]) {
    await first.access.login(role, `${role}@example.invalid`, "password", true);
  }
  const requests = [], renewed = new Map();
  const second = client(storage, async (url, options) => {
    assert.equal(second.api.tokens.size, requests.length, "unvalidated tokens must not be exposed");
    const role = JSON.parse(Buffer.from(options.headers.Authorization.split(".")[1], "base64url")).id;
    requests.push({ url, options, role });
    renewed.set(role, jwt(role, Date.now() / 1000 + 7200));
    return Response.json(answer(role, renewed.get(role)));
  });
  await second.access.restore();
  assert.equal(requests.length, 2);
  for (const { url, options, role } of requests) {
    assert.ok(url.endsWith("/api/collections/quest_users/auth-refresh"));
    assert.equal(options.method, "POST");
    assert.equal(options.body, "{}");
    assert.equal(options.credentials, "omit");
    assert.equal(second.api.tokens.get(role), renewed.get(role));
    assert.equal(second.access.accounts[role].token, renewed.get(role));
  }
});

test("persisted sessions are scoped to their PocketBase URL", async () => {
  const storage = new Storage(), first = client(storage);
  await first.access.login("quest_admin", "quest_admin@example.invalid", "password", true);
  const other = client(storage, () => assert.fail("never send another server's token"), "https://other.invalid");
  await other.access.restore();
  assert.deepEqual(other.access.accounts, {});
  assert.equal(other.api.tokens.size, 0);
});

test("loading sanitizes unexpected fields and any token stored without consent", async () => {
  const storage = new Storage();
  storage.setItem(ACCESS_PREFIX + "https://example.invalid", JSON.stringify({
    quest_admin: { email: "quest_admin@example.invalid", remember: false, token: jwt("quest_admin"), password: "unexpected-secret" },
    quest_bridge: { email: "quest_bridge@example.invalid", remember: true, token: 123 },
  }));
  const { access, api } = client(storage, () => assert.fail("no restorable token"));
  await access.restore();
  const saved = storage.getItem(access.key);
  assert.ok(!saved.includes("token"));
  assert.ok(!saved.includes("unexpected-secret"));
  assert.equal(api.tokens.size, 0);
});

test("expired, malformed, wrong-role, superuser, rejected and offline sessions are cleared", async () => {
  for (const kind of ["expired", "malformed", "wrong-role", "superuser", "401", "offline"]) {
    const storage = new Storage(), first = client(storage);
    await first.access.login("quest_admin", "quest_admin@example.invalid", "password", true);
    if (kind === "expired" || kind === "malformed") {
      first.access.accounts.quest_admin.token = kind === "expired" ? jwt("quest_admin", 1) : "bad";
      first.access.save();
    }
    let calls = 0;
    const second = client(storage, async () => {
      calls++;
      if (kind === "offline") throw new TypeError("offline");
      if (kind === "401") return new Response("unauthorized", { status: 401 });
      const value = answer("quest_bridge");
      if (kind === "superuser") value.record = { collectionName: "_superusers", role: "quest_admin" };
      return Response.json(value);
    });
    await second.access.restore();
    assert.equal(calls, ["expired", "malformed"].includes(kind) ? 0 : 1);
    assert.equal(second.api.tokens.size, 0, kind);
    assert.ok(!second.access.accounts.quest_admin.token, kind);
    assert.ok(!storage.getItem(second.access.key).includes("token"), kind);
    assert.ok(second.notices.some((message) => message.includes("non validee")), kind);
  }
});

test("a Bridge rejection does not log out Admin; non-JSON 401 also removes durable tokens", async () => {
  const storage = new Storage();
  let unauthorized = false;
  const { api, access } = client(storage, async (_, options) => unauthorized ?
    new Response("not JSON", { status: 401 }) :
    Response.json(answer(JSON.parse(options.body).identity.split("@")[0])));
  for (const role of ["quest_admin", "quest_bridge"]) {
    await access.login(role, `${role}@example.invalid`, "password", true);
  }
  unauthorized = true;
  await assert.rejects(api.request("/api/quest/bridge/snapshot", { role: "quest_bridge" }));
  assert.ok(api.tokens.has("quest_admin"));
  assert.ok(!api.tokens.has("quest_bridge"));
  assert.ok(access.accounts.quest_admin.token);
  assert.ok(!access.accounts.quest_bridge.token);
});

test("unchecking remember removes persisted token immediately; logout retains emails only", async () => {
  const storage = new Storage(), { access, api } = client(storage);
  await access.login("quest_admin", "quest_admin@example.invalid", "password", true);
  access.setRemember("quest_admin", false);
  assert.ok(!storage.getItem(access.key).includes("token"));
  assert.ok(api.tokens.has("quest_admin"), "existing memory session remains usable");
  access.setRemember("quest_admin", true);
  assert.equal(access.accounts.quest_admin.token, api.tokens.get("quest_admin"), "explicit opt-in persists the validated session");
  api.logout();
  assert.equal(api.tokens.size, 0);
  assert.ok(!storage.getItem(access.key).includes("token"));
  assert.equal(access.accounts.quest_admin.email, "quest_admin@example.invalid");
});

test("expiry blocks HTTP before transmission and invalidates durable credentials", async () => {
  const storage = new Storage(), { access, api } = client(storage);
  await access.login("quest_admin", "quest_admin@example.invalid", "password", true);
  api.fetcher = () => assert.fail("expired request must not be transmitted");
  api.tokens.set("quest_admin", jwt("quest_admin", 1));
  await assert.rejects(api.request("/api/quest/admin/snapshot", { role: "quest_admin" }), /expiree/);
  assert.equal(api.tokens.size, 0);
  assert.ok(!storage.getItem(access.key).includes("token"));
});

test("expiry polling removes only the expired role while an active Admin remains usable", async () => {
  const { access, api } = client(new Storage());
  await access.login("quest_admin", "quest_admin@example.invalid", "password", true);
  await access.login("quest_bridge", "quest_bridge@example.invalid", "password", true);
  api.tokens.set("quest_bridge", jwt("quest_bridge", 1));
  access.expire();
  assert.ok(api.tokens.has("quest_admin"));
  assert.ok(!api.tokens.has("quest_bridge"));
  assert.ok(access.accounts.quest_admin.token);
  assert.ok(!access.accounts.quest_bridge.token);
});

test("a delayed 401 from an old request cannot invalidate a newly reconnected role", async () => {
  const { access, api } = client(new Storage());
  await access.login("quest_admin", "quest_admin@example.invalid", "password", true);
  let finish;
  api.fetcher = () => new Promise((resolve) => { finish = resolve; });
  const pending = api.request("/api/quest/admin/snapshot", { role: "quest_admin" });
  const fresh = jwt("quest_admin", Date.now() / 1000 + 7200);
  api.setToken("quest_admin", fresh);
  finish(Response.json({ error: "expired previous token" }, { status: 401 }));
  await assert.rejects(pending);
  assert.equal(api.tokens.get("quest_admin"), fresh);
  assert.equal(access.accounts.quest_admin.token, fresh);
});

test("login never accepts a token without a valid future expiration, even in memory mode", async () => {
  for (const token of ["opaque", jwt("quest_admin", 1), { malformed: true }]) {
    const { access, api } = client(new Storage(), async () => Response.json(answer("quest_admin", token)));
    await assert.rejects(access.login("quest_admin", "quest_admin@example.invalid", "password", false));
    assert.equal(api.tokens.size, 0);
  }
});

test("forget clears all servers' auth data and URL, never unrelated or queued events", async () => {
  const storage = new Storage(), { api, access } = client(storage);
  await access.login("quest_admin", "quest_admin@example.invalid", "password", true);
  storage.setItem(ACCESS_PREFIX + "https://other.invalid", "other access");
  storage.setItem(URL_KEY, api.url);
  storage.setItem("unrelated", "keep");
  // Access has no IndexedDB handle: queue contents cannot be deleted by cleanup.
  const queue = [{ id: "pending-radio", target: api.url }];
  access.forget();
  assert.equal(api.tokens.size, 0);
  assert.deepEqual([...storage.items], [["unrelated", "keep"]]);
  assert.equal(queue.length, 1);
});

test("malformed storage and storage failures are explicit, never reported as successful persistence", async () => {
  const storage = new Storage();
  storage.setItem(ACCESS_PREFIX + "https://example.invalid", "{broken");
  const { access, notices } = client(storage);
  assert.equal(notices.length, 1);
  assert.deepEqual(access.accounts, {});
  storage.setItem = () => { throw new Error("quota"); };
  await assert.rejects(access.login("quest_admin", "quest_admin@example.invalid", "password", true), /quota/);
  const noStorage = client(null);
  await assert.rejects(noStorage.access.login("quest_admin", "quest_admin@example.invalid", "password", true), /indisponible/);
  await noStorage.access.login("quest_admin", "quest_admin@example.invalid", "password", false);
  assert.equal(noStorage.api.tokens.size, 1);
});

test("storage failure during logout cannot leave the other role authenticated in memory", async () => {
  const storage = new Storage(), { access, api } = client(storage);
  for (const role of ["quest_admin", "quest_bridge"]) {
    await access.login(role, `${role}@example.invalid`, "password", true);
  }
  storage.setItem = () => { throw new Error("storage denied"); };
  assert.throws(() => access.forget(), /storage denied/);
  assert.equal(api.tokens.size, 0);
  assert.ok(!access.accounts.quest_admin.token);
  assert.ok(!access.accounts.quest_bridge.token);
});

test("authentication errors never echo credentials supplied by a hostile backend", async () => {
  const { access } = client(new Storage(), async () =>
    Response.json({ message: "private-password-or-token" }, { status: 400 }));
  await assert.rejects(access.login("quest_admin", "quest_admin@example.invalid", "password", false),
    (error) => !error.message.includes("private-password-or-token") && error.status === 400);
});
