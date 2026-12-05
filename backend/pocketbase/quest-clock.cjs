const fs = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");

async function runClock({ base, identity, password, signal, onTick = () => {}, log = console.error }) {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]", "pocketbase"].includes(url.hostname)))) {
    throw new Error("Clock requires TLS, loopback, or the private pocketbase service");
  }
  if (!identity || !password) throw new Error("Clock credentials are required");
  let token, failures = 0;
  const post = async (route, body, authenticated) => {
    const response = await fetch(new URL(route, url), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(authenticated ? { Authorization: token } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    });
    if (!response.ok) {
      if (response.status === 401) token = null;
      throw new Error(`Clock HTTP ${response.status}`);
    }
    return response.json();
  };
  while (!signal.aborted) {
    const began = Date.now();
    try {
      if (!token) {
        const auth = await post("/api/collections/quest_users/auth-with-password", { identity, password });
        if (auth.record.role !== "quest_clock") throw new Error("Clock account has the wrong role");
        token = auth.token;
      }
      const result = await post("/api/quest/race/clock/tick", {}, true);
      if (!Number.isInteger(result.expired) || !Number.isFinite(Date.parse(result.server_now))) {
        throw new Error("Invalid clock response");
      }
      onTick(result);
      failures = 0;
    } catch (error) {
      if (signal.aborted) break;
      log(`quest-clock: ${error.message}`);
      if (++failures >= 5) throw new Error("Clock unavailable after five attempts; supervisor must restart");
    }
    const wait = failures ? Math.min(1000, 100 * 2 ** (failures - 1)) + Math.floor(Math.random() * 100) :
      Math.max(0, 500 - (Date.now() - began));
    try { await delay(wait, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}

if (require.main === module) {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort());
  const passwordFile = process.env.QUEST_CLOCK_PASSWORD_FILE;
  Promise.resolve().then(() => {
    if (!passwordFile) throw new Error("QUEST_CLOCK_PASSWORD_FILE is required");
    return runClock({
      base: process.env.QUEST_CLOCK_URL || "http://127.0.0.1:8090",
      identity: process.env.QUEST_CLOCK_IDENTITY,
      password: fs.readFileSync(passwordFile, "utf8").trim(),
      signal: controller.signal,
      onTick: () => fs.writeFileSync(process.env.QUEST_CLOCK_HEALTH_FILE || "/tmp/quest-clock-health", String(Date.now())),
    });
  }).catch((error) => { console.error(`quest-clock: ${error.message}`); process.exitCode = 1; });
}

module.exports = { runClock };
