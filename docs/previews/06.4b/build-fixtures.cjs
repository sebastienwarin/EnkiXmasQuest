// Generation locale uniquement : aucune connexion PocketBase.
const { readFileSync, writeFileSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { raceFixture } = require("../../../test/fixtures/control-center-race.cjs");
const domain = require("../../../backend/pocketbase/pb_hooks/quest_race_domain.js");

async function build() {
  const { symbolSvg } = await import(pathToFileURL(path.resolve(__dirname,
    "../../../web/control-center/symbols.mjs")).href);
  const registry = JSON.parse(readFileSync(path.resolve(__dirname,
    "../../../web/control-center/symbol-registry-v2.json"), "utf8"));
  const definitions = [
    ["preparing", "A · Préparation", { phase: "PREPARING" }],
    ["ready", "A · Prêts pour le départ", { phase: "READY" }],
    ["start", "B · Départ · 0 / 0", { progress: 0 }],
    ["running", "B · Course · 7 / 5", { progress: 7, otherProgress: 5, remaining: 38000 }],
    ["reload-six", "B · Reprise · 6 / 4", { progress: 6, otherProgress: 4, remaining: 42000 }],
    ["freeze", "B · Gel observé · 4 / 3", { progress: 4, otherProgress: 3, freeze: 650 }],
    ["near", "B · Dernière ligne · 9 / 8", { progress: 9, otherProgress: 8, remaining: 12000 }],
    ["arrival", "C · Victoire à l'arrivée · 10 / 7", { phase: "FINISHED", progress: 10, otherProgress: 7 }],
    ["timeout", "C · Victoire au temps · 1 / 0", { phase: "FINISHED", progress: 1, reason: "TIMEOUT" }],
    ["tie", "C · Match nul · 4 / 4", { phase: "FINISHED", progress: 4, otherProgress: 4, winner: null, reason: "TIMEOUT" }],
    ["cancel", "C · Tentative annulée · 3 / 2", { phase: "FINISHED", progress: 3, otherProgress: 2, valid: false, winner: null, reason: "ADMIN_CANCELLED" }],
    ["standings", "D · Classement · dix équipes", { phase: "FINISHED", progress: 10, otherProgress: 7 }],
    ["final", "D · Championnat terminé", { phase: "FINISHED", progress: 10, otherProgress: 7 }],
    ["waiting", "D · Calendrier ouvert · aucun duel", { phase: "PREPARING" }],
    ["unopened", "Attente · championnat non ouvert", { phase: "PREPARING" }],
  ];
  const scenes = definitions.map(([id, label, options]) => {
    const snapshot = raceFixture(options);
    // Horodatage fixe pour des captures reproductibles ; le navigateur ne fait pas tourner cette horloge.
    const originalNow = Date.parse(snapshot.race.server_now);
    const fixedNow = Date.parse("2026-12-18T18:00:00Z");
    for (const key of ["started_at", "deadline_at"]) {
      if (snapshot.race.duel[key]) {
        snapshot.race.duel[key] = new Date(Date.parse(snapshot.race.duel[key]) - originalNow + fixedNow).toISOString();
      }
    }
    snapshot.race.server_now = new Date(fixedNow).toISOString();
    if (id === "waiting") {
      snapshot.race.duel = null;
      snapshot.race.calendar[0].status = "SCHEDULED";
    }
    if (id === "unopened") snapshot.race = null;
    if (id === "final") {
      const results = snapshot.race.calendar.map((fixture, index) => domain.finish({
        id: `design-finished-${index}`, state: "RUNNING", result_revision: 0,
        lanes: [{ team_id: fixture.team_a, progress: 10 }, { team_id: fixture.team_b, progress: index % 8 }],
      }, fixedNow, "TEN", true));
      snapshot.race.calendar.forEach((fixture, index) => {
        fixture.status = "FINISHED";
        fixture.result_duel_id = results[index].id;
      });
      snapshot.race.standings = domain.standings(snapshot.race.standings.map(({ team_id, bonus }) => ({
        team_id, bonus,
      })), results);
      snapshot.race.duel = null;
      snapshot.race.championship_state = "FINISHED";
    }
    return { id, label, snapshot };
  });
  const glyphs = Object.fromEntries(registry.symbols.map((symbol) => [
    symbol.id, symbolSvg(symbol, "fff4d6"),
  ]));
  const payload = JSON.stringify({ fixture: "CONCEPTION 06.4b.0 — JAMAIS DES RESULTATS REELS",
    registryVersion: registry.registry, glyphs, scenes }, null, 2);
  writeFileSync(path.join(__dirname, "fixtures.js"),
    `// Genere par build-fixtures.cjs depuis les fixtures serveur et symbols.mjs.\n"use strict";\nconst RACE_DESIGN = ${payload};\n`);
  console.log(`${scenes.length} maquettes generees ; glyphes issus de symbols.mjs.`);
}

build().catch((error) => { console.error(error); process.exitCode = 1; });
