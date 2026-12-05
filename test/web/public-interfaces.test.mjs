import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { QuestApi, baseUrl } from "../../web/team/quest-client.mjs";
import quest from "../../backend/pocketbase/pb_hooks/quest_domain.js";
import { teamOptionLabel, teamMark } from "../../web/admin/team-identity.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const sessionId = "00000000-0000-4000-8000-000000000001";

function simulatedSnapshot() {
  const sizes = [7, 7, 7, 7, 7, 6, 6, 6, 6, 6];
  return {
    session: {
      session_id: sessionId, phase: "WORD", phase_rev: 4,
      assignment_rev: 1, registration_open: false,
    },
    counts: { registered: 65, online: 65, assigned: 65 },
    teams: sizes.map((members, index) => ({
      team_id: `T${String(index + 1).padStart(2, "0")}`,
      team_name: `Équipe ${quest.TEAM_IDENTITIES[index].name}`,
      color: quest.TEAM_IDENTITIES[index].color,
      team_shape: quest.TEAM_IDENTITIES[index].team_shape,
      members,
      progress: 0,
      state: index < 3 ? "WORD_VALIDATED" : "WORD_OPEN",
      word_validated: index < 3,
      rank: index < 3 ? index + 1 : null,
    })),
  };
}

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    FakeEventSource.instance = this;
  }
  addEventListener(name, callback) {
    const listeners = this.listeners.get(name) || [];
    listeners.push(callback);
    this.listeners.set(name, listeners);
  }
  emit(name, data = {}) {
    for (const listener of this.listeners.get(name) || []) listener({ data: JSON.stringify(data) });
  }
  close() { this.closed = true; }
}

test("runtime URL validation allows a reserved example URL but rejects URL credentials", () => {
  assert.equal(baseUrl("https://pocketbase.example.invalid/"), "https://pocketbase.example.invalid");
  assert.throws(() => baseUrl("https://user:pass@pb.invalid"), /URL PocketBase invalide/);
});

test("configured fetch is invoked without a PocketBase instance receiver", async () => {
  const fetcher = async function (url) {
    assert.equal(this, undefined);
    assert.equal(String(url), "https://pb.invalid/api/quest/public/snapshot");
    return new Response(JSON.stringify({ session: null }), { status: 200 });
  };
  const api = new QuestApi("https://pb.invalid", fetcher);
  assert.deepEqual(await api.publicSnapshot(), { session: null });
});

test("simulated 65-person session exposes ten balanced, sanitized public teams", async () => {
  const snapshot = simulatedSnapshot();
  const api = new QuestApi("https://pb.invalid", async () =>
    new Response(JSON.stringify(snapshot), { status: 200 }));
  const result = await api.publicSnapshot();
  assert.equal(result.counts.registered, 65);
  assert.equal(result.teams.length, 10);
  assert.deepEqual(result.teams.map((team) => team.members), [7, 7, 7, 7, 7, 6, 6, 6, 6, 6]);
  assert.equal(result.teams.filter((team) => team.word_validated).length, 3);
  assert.deepEqual(result.teams.map((team) => team.team_shape),
    quest.TEAM_IDENTITIES.map((team) => team.team_shape));
  assert.doesNotMatch(JSON.stringify(result), /"word"\s*:|"hardware_id"\s*:|"letter"\s*:|"token"\s*:/i);
});

test("shared team labels cover every server shape and safely handle older snapshots", () => {
  for (const team of simulatedSnapshot().teams) {
    assert.match(teamOptionLabel(team), / · (rond|carré|losange)$/);
  }
  assert.equal(teamOptionLabel({ team_id: "T01" }), "Équipe T01");
  assert.equal(teamMark({ color: 'FF0000\" onload=\"alert(1)', team_shape: "circle" }), null);
  assert.equal(teamMark({ color: "FF0000", team_shape: "unknown" }), null);
  assert.equal(teamMark(undefined), null);
  for (const app of ["team", "control-center", "admin"]) {
    assert.match(read(`web/${app}/index.html`), /team-identity\.css/);
    assert.match(read(`web/${app}/app.mjs`), /team-identity\.mjs/);
  }
});

test("PocketBase realtime resubscribes and invalidates to force REST snapshot after reconnect", async () => {
  let subscriptions = 0;
  let snapshots = 0;
  const api = new QuestApi("https://pb.invalid", async (url, options) => {
    if (url.endsWith("/api/realtime") && options.method === "POST") {
      subscriptions += 1;
      assert.deepEqual(JSON.parse(options.body).subscriptions, ["quest/public"]);
      return new Response(null, { status: 204 });
    }
    snapshots += 1;
    return new Response(JSON.stringify(simulatedSnapshot()), { status: 200 });
  });
  const statuses = [];
  const close = api.subscribe(() => api.publicSnapshot(), (status) => statuses.push(status),
    (url) => new FakeEventSource(url));
  const source = FakeEventSource.instance;
  assert.equal(source.url, "https://pb.invalid/api/realtime");
  source.emit("PB_CONNECT", { clientId: "sse-client" });
  await new Promise((resolve) => setImmediate(resolve));
  source.emit("update");
  await new Promise((resolve) => setImmediate(resolve));
  source.onerror();
  source.emit("PB_CONNECT", { clientId: "sse-reconnected" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(subscriptions, 2);
  assert.equal(snapshots, 3);
  assert.ok(statuses.some((status) => status.includes("reconnexion")));
  close();
  assert.equal(source.closed, true);
});

test("public pages contain no answer bank, hardware identity, unsafe HTML sinks, or game simulation", () => {
  const team = read("web/team/app.mjs") + read("web/team/quest-client.mjs");
  const control = read("web/control-center/app.mjs");
  assert.doesNotMatch(team + control, /SAPIN|FLOCON|LUMIERE|hardware_id|innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(team + control, /\.style\.|setAttribute\(["']style|style="/);
  assert.match(team, /submitWord/);
  assert.doesNotMatch(team, /Active ta guirlande ! La prochaine étape sera activée/);
  assert.match(read("web/team/index.html"), /LE MOT SECRET EST TROUVÉ/);
  assert.match(control, /publicSnapshot/);
  assert.match(control, /word_validated/);
  assert.match(read("web/team/index.html"), /name="word"/);
  assert.match(read("web/control-center/index.html"), /id="teams"/);
});
