// Loopback-only publication preview for the real Team and Admin applications.
// Team word validation and Admin snapshots are deterministic, disposable fixtures.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { adminRaceFixture } = require("../test/fixtures/control-center-race.cjs");

const root = path.resolve(__dirname, "..", "web");
const port = Number(process.argv[2] || 8791);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port invalide");
const origin = `http://127.0.0.1:${port}`;
const types = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".json": "application/json; charset=utf-8" };
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const teams = [
  ["T01", "Rouge", "FF0000", "circle"], ["T02", "Orange", "FF3200", "square"],
  ["T03", "Jaune", "FF9600", "diamond"], ["T04", "Verte", "00FF00", "circle"],
];
const sessionId = "00000000-0000-4000-8000-00000000c0de";
const accessTokens = new Map();
const teamTokens = new Set(["team-fixture-token"]);
let adminMode = "live";
let wordValidated = false;
let rank = null;
const liveAdmin = adminRaceFixture({ count: 3, phase: "RUNNING", progress: 7, otherProgress: 5 });
liveAdmin.phase = "SEQUENCE";
liveAdmin.teams.forEach((team) => { team.word = "NOEL"; team.word_validated = true; });
liveAdmin.session_id = sessionId;

function publicSnapshot() {
  if (adminMode === "setup") {
    return { session: null, counts: { registered: 0, online: 0, assigned: 0 }, teams: [] };
  }
  const liveTeams = teams.map(([team_id, name, color, team_shape], index) => ({
    team_id, team_name: `Équipe ${name}`, color, team_shape, members: 5, progress: 0,
    state: wordValidated && index === 0 ? "WORD_VALIDATED" : "WORD_OPEN",
    word_validated: wordValidated && index === 0, rank: wordValidated && index === 0 ? rank : null,
  }));
  return {
    session: { session_id: sessionId, phase: "WORD", phase_rev: 4, assignment_rev: 1,
      registration_open: false, qr_visible: true, teams_revealed: true, start_chapter: "CHALLENGE_1" },
    counts: { registered: 20, online: 19, assigned: 20 },
    teams: liveTeams,
  };
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": csp, "Referrer-Policy": "no-referrer" });
  response.end(value === null ? "" : JSON.stringify(value));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; if (body.length > 16384) reject(new Error("Body trop grand")); });
    request.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error("JSON invalide")); }
    });
    request.on("error", reject);
  });
}

function bearer(request) {
  const value = request.headers.authorization || "";
  return value.startsWith("Bearer ") ? value.slice(7) : value;
}

http.createServer(async (request, response) => {
  const url = new URL(request.url, origin);
  if (!["GET", "HEAD", "POST"].includes(request.method)) { json(response, 405, { error: "METHOD_NOT_ALLOWED" }); return; }
  if (url.pathname === "/") { response.writeHead(302, { Location: "/team/" }); response.end(); return; }
  if (url.pathname === "/admin/runtime-config.json") {
    json(response, 200, { POCKETBASE_URL: origin });
    return;
  }
  if (url.pathname === "/api/quest/public/snapshot" && request.method === "GET") {
    json(response, 200, publicSnapshot());
    return;
  }
  if (url.pathname === "/api/quest/team/access" && request.method === "POST") {
    try {
      const body = await readBody(request);
      if (body.session_id !== sessionId || !teams.some((team) => team[2] === body.color)) {
        json(response, 404, { error: "NOT_FOUND" }); return;
      }
      json(response, 200, { token: "team-fixture-token",
        expires_at: new Date(Date.now() + 3600000).toISOString() });
    } catch (error) { json(response, 400, { error: error.message }); }
    return;
  }
  if (url.pathname === "/api/quest/team/snapshot" && request.method === "GET") {
    if (!teamTokens.has(bearer(request))) { json(response, 401, { error: "UNAUTHENTICATED" }); return; }
    const snapshot = publicSnapshot();
    json(response, 200, { session_id: sessionId, phase_rev: 4,
      team: snapshot.teams[0] });
    return;
  }
  if (url.pathname === "/api/quest/team/word" && request.method === "POST") {
    if (!teamTokens.has(bearer(request))) { json(response, 401, { error: "UNAUTHENTICATED" }); return; }
    try {
      const body = await readBody(request);
      if (body.session_id !== sessionId || body.expected_phase_rev !== 4) {
        json(response, 409, { error: "STALE_REVISION" }); return;
      }
      if (body.word !== "NOEL") {
        json(response, 422, { error: "INVALID_WORD", attempts_remaining: 4 }); return;
      }
      if (!wordValidated) { wordValidated = true; rank = 1; }
      json(response, 200, { accepted: true, state: "WORD_VALIDATED", rank });
    } catch (error) { json(response, 400, { error: error.message }); }
    return;
  }
  if (url.pathname === "/api/collections/quest_users/auth-with-password" && request.method === "POST") {
    try {
      const body = await readBody(request);
      const role = body.identity === "fixture-bridge" ? "quest_bridge" : "quest_admin";
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, role }))
        .toString("base64url");
      const token = `fixture.${payload}.local`;
      accessTokens.set(token, role);
      json(response, 200, { token, record: { collectionName: "quest_users", role } });
    } catch (error) { json(response, 400, { error: error.message }); }
    return;
  }
  if (url.pathname === "/api/quest/admin/snapshot" && request.method === "GET") {
    if (accessTokens.get(bearer(request)) !== "quest_admin") { json(response, 401, { error: "UNAUTHENTICATED" }); return; }
    json(response, 200, liveAdmin);
    return;
  }
  if (url.pathname === "/api/quest/admin/firmware-catalog" && request.method === "GET") {
    if (accessTokens.get(bearer(request)) !== "quest_admin") { json(response, 401, { error: "UNAUTHENTICATED" }); return; }
    json(response, 200, { entries: [], history: [], max_entries: 100 });
    return;
  }
  if (url.pathname === "/api/quest/bridge/snapshot" && request.method === "GET") {
    if (accessTokens.get(bearer(request)) !== "quest_bridge") { json(response, 401, { error: "UNAUTHENTICATED" }); return; }
    json(response, 200, { session: adminMode === "setup" ? null : { session_id: sessionId, phase: "SEQUENCE" },
      host_sync: null,
      diagnostics: { unique_waiting_transport: 0, unique_total: 0, logical_unique_total: 0,
        business_waiting: 0, offers_total: 0, reoffers_total: 0, oldest_pending_age_ms: null } });
    return;
  }
  if (url.pathname === "/api/quest/bridge/outbox" && request.method === "GET") {
    if (accessTokens.get(bearer(request)) !== "quest_bridge") { json(response, 401, { error: "UNAUTHENTICATED" }); return; }
    json(response, 200, { commands: [] });
    return;
  }
  if (url.pathname === "/api/realtime" && request.method === "POST") { request.resume(); json(response, 204, null); return; }
  if (url.pathname === "/api/realtime" && request.method === "GET") {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store",
      "Connection": "keep-alive", "Content-Security-Policy": csp });
    response.write(`event: PB_CONNECT\ndata: ${JSON.stringify({ clientId: "publication-fixture" })}\n\n`);
    request.on("close", () => response.end());
    return;
  }
  if (url.pathname === "/__preview/reset" && request.method === "POST") {
    wordValidated = false;
    rank = null;
    request.resume();
    json(response, 200, { reset: true });
    return;
  }
  if (url.pathname === "/__preview/admin-mode" && request.method === "POST") {
    try {
      const body = await readBody(request);
      if (!["setup", "live"].includes(body.mode)) { json(response, 400, { error: "INVALID_MODE" }); return; }
      adminMode = body.mode;
      json(response, 200, { mode: adminMode });
    } catch (error) { json(response, 400, { error: error.message }); }
    return;
  }

  const pathname = url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname;
  if (!/^\/(?:team\/[\w./-]*|admin\/[\w./-]*)$/.test(pathname) || !["GET", "HEAD"].includes(request.method)) {
    json(response, 404, { error: "NOT_FOUND" }); return;
  }
  const file = path.resolve(root, `.${pathname}`);
  if (path.relative(root, file).startsWith("..") || !types[path.extname(file)]) { json(response, 404, { error: "NOT_FOUND" }); return; }
  fs.readFile(file, (error, content) => {
    if (error) { json(response, 404, { error: "NOT_FOUND" }); return; }
    response.writeHead(200, { "Content-Type": types[path.extname(file)], "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": csp, "Referrer-Policy": "no-referrer" });
    response.end(content);
  });
}).listen(port, "127.0.0.1", () => console.log(`Preview local Team/Admin prêt sur ${origin}`));
