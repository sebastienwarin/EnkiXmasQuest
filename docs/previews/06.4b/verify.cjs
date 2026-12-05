const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

async function verify() {
  const root = path.resolve(__dirname, "../../..");
  const data = runInNewContext(`${readFileSync(path.join(__dirname, "fixtures.js"), "utf8")}\nJSON.stringify(RACE_DESIGN);`);
  const design = JSON.parse(data);
  const { raceProjection } = await import(pathToFileURL(path.join(root, "web\\control-center\\race-view.mjs")).href);
  const { symbolSvg } = await import(pathToFileURL(path.join(root, "web\\control-center\\symbols.mjs")).href);
  const registry = JSON.parse(readFileSync(path.join(root, "web\\control-center\\symbol-registry-v2.json"), "utf8"));
  for (const symbol of registry.symbols) assert.equal(design.glyphs[symbol.id], symbolSvg(symbol, "fff4d6"));
  for (const scene of design.scenes) {
    const projection = raceProjection(scene.snapshot);
    if (!projection.race) continue;
    assert.equal(projection.race.standings.length, 10);
    for (const lane of projection.duel?.lanes || []) {
      assert.equal(lane.revealed.length, 10);
      if (["PREPARING", "READY"].includes(projection.duel.state)) {
        assert.equal(lane.progress, 0);
        assert(lane.revealed.every((id) => id === null));
      }
      if (projection.duel.reason === "TIMEOUT") assert(lane.progress < 10);
      assert(!Object.hasOwn(lane, "sequence"));
    }
    assert(!Object.hasOwn(projection.race, "private"));
  }
  const byId = (id) => design.scenes.find((scene) => scene.id === id).snapshot.race;
  assert.deepEqual(byId("running").duel.lanes.map((lane) => lane.progress), [7, 5]);
  assert.deepEqual(byId("running").duel.lanes.map((lane) => lane.revealed.filter((id) => id !== null).length), [8, 6]);
  assert.deepEqual(byId("timeout").duel.lanes.map((lane) => lane.progress), [1, 0]);
  assert(byId("timeout").duel.lanes.every((lane) => lane.revealed.filter((id) => id !== null).length === 4));
  assert.equal(byId("cancel").duel.valid, false);
  assert.equal(byId("cancel").calendar.filter((fixture) => fixture.status === "FINISHED").length, 0);
  assert.equal(byId("tie").duel.winner, null);
  assert.equal(byId("final").championship_state, "FINISHED");
  assert(byId("final").standings.every((row) => row.played === 2));
  assert(byId("final").calendar.every((fixture) => fixture.status === "FINISHED"));
  assert.equal(byId("final").duel, null);
  const browserCode = readFileSync(path.join(__dirname, "preview.js"), "utf8");
  assert(!/\b(fetch|EventSource|WebSocket|setInterval|setTimeout)\s*\(/.test(browserCode));
  assert(!/\bimport\s/.test(browserCode));
  const html = readFileSync(path.join(__dirname, "index.html"), "utf8");
  assert.match(html, /src="\.\.\/\.\.\/\.\.\/web\/control-center\/assets\/logo\.svg"/);
  assert.match(html, /ENKI · CHRISTMAS QUEST/);
  assert.match(html, /Le grand sapin connecté/);
  assert.equal((html.match(/data-phase="(?:WORD|SEQUENCE|FINAL)"/g) || []).length, 3);
  assert.match(readFileSync(path.join(__dirname, "style.css"), "utf8"), /prefers-reduced-motion/);
  console.log(`PASS : ${design.scenes.length} fixtures publiques, 7 glyphes exacts, aucun backend ou timer dans la galerie.`);
}

verify().catch((error) => { console.error(error); process.exitCode = 1; });
