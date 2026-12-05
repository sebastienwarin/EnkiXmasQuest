// Local, deterministic visual review of the Control Center. Never packaged or deployed:
// it serves web/ on loopback and fakes the public PocketBase snapshot + SSE invalidation.
// Usage: node tools/Preview-ControlCenter.cjs [port]
//   open http://127.0.0.1:<port>/control-center/
//   switch scene: http://127.0.0.1:<port>/__preview/scenario?name=victory-1
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { raceFixture, raceSceneFixture, raceNextFixture } = require("../test/fixtures/control-center-race.cjs");
const { finalFixture } = require("../test/fixtures/control-center-final.cjs");
const { createCaptureFixtures, raceProgress } = require("../test/fixtures/control-center-capture.cjs");

const root = path.resolve(__dirname, "..", "web");
const port = Number(process.argv[2] || 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port invalide");
const origin = `http://127.0.0.1:${port}`;
const types = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".json": "application/json; charset=utf-8" };
const served = /^\/(control-center\/[\w./-]*|team\/quest-client\.mjs|admin\/team-identity\.(mjs|css))$/;
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const identities = [
  ["T01", "Rouge", "FF0000", "circle"], ["T02", "Orange", "FF3200", "square"],
  ["T03", "Jaune", "FF9600", "diamond"], ["T04", "Verte", "00FF00", "circle"],
  ["T05", "Turquoise", "00FFFF", "square"], ["T06", "Bleue", "0000FF", "diamond"],
  ["T07", "Violette", "C000FF", "circle"], ["T08", "Rose", "FF006F", "square"],
  ["T09", "Émeraude", "00B060", "diamond"], ["T10", "Grise", "8E8E93", "circle"],
];
// Validation order used for ranks: Turquoise, Rouge, Émeraude, then the others.
const finishOrder = ["T05", "T01", "T09", "T03", "T07", "T02", "T10", "T04", "T08", "T06"];

function teams(count, validated) {
  const winners = finishOrder.filter((id) => identities.slice(0, count).some(([teamId]) => teamId === id))
    .slice(0, validated);
  return identities.slice(0, count).map(([team_id, name, color, team_shape]) => {
    const rank = winners.indexOf(team_id) + 1 || null;
    return { team_id, team_name: `Équipe ${name}`, color, team_shape, members: 7, progress: 0,
      state: rank ? "WORD_VALIDATED" : "WORD_OPEN", word_validated: Boolean(rank), rank };
  });
}

function state(phase, { registered = 65, online = registered, revealed = false, qr = false,
  count = 10, validated = 0, id = "00000000-0000-4000-8000-00000000c0de" } = {}) {
  return {
    session: { session_id: id, phase, phase_rev: 4, assignment_rev: 1, registration_open: phase === "REGISTRATION",
      qr_visible: qr, teams_revealed: revealed, ending: null },
    counts: { registered, online, assigned: phase === "REGISTRATION" ? 0 : registered },
    teams: phase === "REGISTRATION" ? [] : teams(count, validated),
  };
}

const scenarios = {
  idle: () => ({ session: null }),
  "waiting-4": () => state("REGISTRATION", { registered: 4 }),
  "waiting-65": () => state("REGISTRATION", { registered: 65, online: 63 }),
  assignment: () => state("ASSIGNMENT", { registered: 65, online: 65 }),
  mystery: () => state("WORD", { online: 64 }),
  "qr-10": () => state("WORD", { revealed: true, qr: true }),
  "victory-1": () => state("WORD", { revealed: true, qr: true, validated: 1 }),
  "victory-2": () => state("WORD", { revealed: true, qr: true, validated: 2 }),
  "victory-3": () => state("WORD", { revealed: true, qr: true, validated: 3 }),
  "victory-5": () => state("WORD", { revealed: true, qr: true, validated: 5 }),
  "hidden-10": () => state("WORD", { revealed: true, validated: 3 }),
  "victory-4-hidden": () => state("WORD", { revealed: true, validated: 4 }),
  "all-done": () => state("WORD", { revealed: true, qr: true, validated: 10 }),
  "all-done-hidden": () => state("WORD", { revealed: true, validated: 10 }),
  "teams-1": () => state("WORD", { registered: 4, revealed: true, qr: true, count: 1 }),
  "teams-4": () => state("WORD", { registered: 20, revealed: true, qr: true, count: 4, validated: 1 }),
  "teams-7": () => state("WORD", { registered: 45, revealed: true, qr: true, count: 7, validated: 2 }),
  "teams-4-hidden": () => state("WORD", { registered: 20, revealed: true, count: 4, validated: 1 }),
  "teams-7-hidden": () => state("WORD", { registered: 45, revealed: true, count: 7, validated: 2 }),
};
for (const count of [3, 7, 10]) {
  for (const phase of ["PREPARING", "READY", "RUNNING", "FINISHED"]) {
    scenarios[`race-${count}-${phase.toLowerCase()}`] = () => raceFixture({ count, phase });
  }
}
for (const progress of [0, 1, 3, 4, 5, 7, 9, 10]) {
  scenarios[`race-progress-${progress}`] = () => raceFixture({ progress, otherProgress: 3 });
}
// 06.4b scenes from the shared public design fixtures (race:null, inter-duels with 10 teams, final podium…).
for (const name of ["preparing", "ready", "start", "running", "near", "reload", "ten", "timeout", "tie",
  "cancel", "waiting", "unopened", "final"]) {
  scenarios[`race-scene-${name}`] = () => raceSceneFixture(name);
}
scenarios["race-freeze"] = () => raceFixture({ progress: 4, freeze: 1000 });
scenarios["race-timeout"] = () => raceFixture({ phase: "FINISHED", progress: 9, reason: "TIMEOUT" });
scenarios["race-tie"] = () => raceFixture({ phase: "FINISHED", progress: 4, otherProgress: 4, reason: "TIMEOUT", winner: null });
scenarios["race-cancel"] = () => raceFixture({ phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" });
scenarios["race-replay"] = () => raceFixture({ phase: "PREPARING", duelId: "replay-duel" });
scenarios["race-next-preparing"] = () => raceNextFixture();
scenarios["race-new-session"] = () => raceFixture({ sessionId: "00000000-0000-4000-8000-00000000beef" });
scenarios["race-expired"] = () => raceFixture({ remaining: 0 });
for (const stage of ["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"]) {
  scenarios[`final-${stage.toLowerCase()}`] = () =>
    finalFixture({ stage, ...(stage === "TREE" ? { climaxStartedAt: Date.now() } : {}) });
}
for (const [name, validated] of [["0", 0], ["25", 18], ["50", 35], ["75", 53]]) {
  scenarios[`final-orientation-${name}`] = () => finalFixture({ validated });
}
scenarios["final-orientation-34-65"] = () => finalFixture({ expected: 65, validated: 34 });
scenarios["final-countdown-resolved"] = () => finalFixture({ stage: "COUNTDOWN", validated: 60, resolved: 10 });
scenarios["final-photo-replay"] = () => finalFixture({ stage: "PHOTO", replay: 1 });
scenarios["final-tree-early"] = () => finalFixture({ stage: "TREE", validated: 12, climaxStartedAt: null });
scenarios["final-tree-replay"] = () => finalFixture({ stage: "TREE", replay: 1, climaxStartedAt: Date.now() });
const captureFixtures = createCaptureFixtures();
scenarios["capture-race-preparing"] = () => captureFixtures.race("PREPARING");
scenarios["capture-race-ready"] = () => captureFixtures.race("READY");
raceProgress.forEach((_, step) => {
  scenarios[`capture-race-${step}`] = () => captureFixtures.race("RUNNING", step);
});
scenarios["capture-race-finished"] = () => captureFixtures.race("FINISHED", raceProgress.length - 1);
for (const stage of ["ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"]) {
  scenarios[`capture-final-${stage.toLowerCase()}`] = () => captureFixtures.final(stage);
}
let current = process.env.PREVIEW_SCENARIO in scenarios ? process.env.PREVIEW_SCENARIO : "waiting-4";
let previewSnapshot = scenarios[current]();
const streams = new Set();

function publicPreview() {
  const value = structuredClone(previewSnapshot);
  if (value.race) {
    const elapsed = Math.max(0, Date.now() - Date.parse(value.race.server_now));
    value.race.server_now = new Date().toISOString();
    for (const lane of value.race.duel?.lanes || []) {
      lane.freeze_remaining_ms = Math.max(0, lane.freeze_remaining_ms - elapsed);
    }
    if (value.final) value.final.server_now = new Date().toISOString();
  }
  return value;
}

function send(response, status, body, type = "application/json; charset=utf-8") {
  response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": csp, "Referrer-Policy": "no-referrer" });
  response.end(body);
}

http.createServer((request, response) => {
  const url = new URL(request.url, origin);
  if (url.pathname === "/") { response.writeHead(302, { Location: "/control-center/" }); response.end(); return; }
  if (url.pathname === "/admin/runtime-config.json") { send(response, 200, JSON.stringify({ POCKETBASE_URL: origin })); return; }
  if (url.pathname === "/api/quest/public/snapshot") { send(response, 200, JSON.stringify(publicPreview())); return; }
  if (url.pathname === "/__preview/final-visual.mjs" && request.method === "GET") {
    fs.readFile(path.resolve(__dirname, "..", "test", "web", "control-center-final.visual.mjs"),
      (error, content) => error ? send(response, 404, "") : send(response, 200, content, types[".mjs"]));
    return;
  }
  if (url.pathname === "/__preview/race-visual.mjs" && request.method === "GET") {
    fs.readFile(path.resolve(__dirname, "..", "test", "web", "control-center-race.visual.mjs"),
      (error, content) => error ? send(response, 404, "") : send(response, 200, content, types[".mjs"]));
    return;
  }
  if (url.pathname === "/api/realtime" && request.method === "POST") { request.resume(); send(response, 204, ""); return; }
  if (url.pathname === "/api/realtime") {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    response.write(`event: PB_CONNECT\ndata: ${JSON.stringify({ clientId: "preview" })}\n\n`);
    streams.add(response);
    request.on("close", () => streams.delete(response));
    return;
  }
  if (url.pathname === "/__preview/disconnect" && request.method === "POST") {
    const active = [...streams];
    streams.clear();
    active.forEach((stream) => stream.end("retry: 1500\n\n"));
    send(response, 200, JSON.stringify({ disconnected: active.length }));
    return;
  }
  if (url.pathname === "/__preview/scenario") {
    const name = url.searchParams.get("name");
    if (name && !(name in scenarios)) { send(response, 404, JSON.stringify({ error: "unknown scenario", scenarios: Object.keys(scenarios) })); return; }
    if (name) {
      let next;
      try {
        next = scenarios[name]();
      } catch (error) {
        send(response, 409, JSON.stringify({ error: error.message }));
        return;
      }
      current = name;
      if (previewSnapshot.final && next.final && previewSnapshot.session.session_id === next.session.session_id) {
        const sameStage = previewSnapshot.final.stage === next.final.stage;
        if (["PHOTO", "TREE"].includes(next.final.stage) && previewSnapshot.final.climax_started_at != null) {
          next.final.climax_started_at = previewSnapshot.final.climax_started_at;
        }
        next.final.cc_replay_rev = sameStage && name.endsWith("-replay")
          ? previewSnapshot.final.cc_replay_rev + 1
          : Math.max(previewSnapshot.final.cc_replay_rev, next.final.cc_replay_rev);
        if (sameStage) {
          next.final.stage_started_at = previewSnapshot.final.stage_started_at;
          next.final.deadline_at = previewSnapshot.final.deadline_at;
        }
      }
      previewSnapshot = next;
      for (const stream of streams) stream.write("event: update\ndata: {}\n\n");
    }
    send(response, 200, JSON.stringify({ current, scenarios: Object.keys(scenarios) }));
    return;
  }
  const pathname = url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname;
  if (!served.test(pathname) || !["GET", "HEAD"].includes(request.method)) { send(response, 404, ""); return; }
  const file = path.resolve(root, `.${pathname}`);
  if (path.relative(root, file).startsWith("..") || !types[path.extname(file)]) { send(response, 404, ""); return; }
  fs.readFile(file, (error, content) => error ? send(response, 404, "") : send(response, 200, content, types[path.extname(file)]));
}).listen(port, "127.0.0.1", () => console.log(`Recette Control Center : ${origin}/control-center/ (scenario ${current})`));
