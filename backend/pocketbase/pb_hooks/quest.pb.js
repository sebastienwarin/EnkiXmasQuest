routerAdd("POST", "/api/quest/admin/session",
  (e) => require(`${__hooks}/quest_routes.js`).createSession(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/admin/transition",
  (e) => require(`${__hooks}/quest_routes.js`).transition(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/admin/command",
  (e) => require(`${__hooks}/quest_routes.js`).adminCommand(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/final/admin/command",
  (e) => require(`${__hooks}/quest_routes.js`).finalCommand(e), $apis.requireAuth());
routerAdd("GET", "/api/quest/admin/snapshot",
  (e) => require(`${__hooks}/quest_routes.js`).adminSnapshot(e), $apis.requireAuth());
routerAdd("GET", "/api/quest/admin/assignment-preview",
  (e) => require(`${__hooks}/quest_routes.js`).assignmentPreview(e), $apis.requireAuth());
routerAdd("GET", "/api/quest/public/snapshot",
  (e) => require(`${__hooks}/quest_routes.js`).publicSnapshot(e));
routerAdd("POST", "/api/quest/team/access",
  (e) => require(`${__hooks}/quest_routes.js`).teamAccess(e));
routerAdd("GET", "/api/quest/team/snapshot",
  (e) => require(`${__hooks}/quest_routes.js`).teamSnapshot(e));
routerAdd("POST", "/api/quest/team/word",
  (e) => require(`${__hooks}/quest_routes.js`).submitTeamWord(e));
routerAdd("GET", "/api/quest/bridge/snapshot",
  (e) => require(`${__hooks}/quest_routes.js`).bridgeSnapshot(e), $apis.requireAuth());
routerAdd("GET", "/api/quest/bridge/outbox",
  (e) => require(`${__hooks}/quest_routes.js`).bridgeOutbox(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/bridge/transport",
  (e) => require(`${__hooks}/quest_routes.js`).bridgeTransport(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/ingest/event",
  (e) => require(`${__hooks}/quest_routes.js`).processEvent(e), $apis.requireAuth());

onRealtimeSubscribeRequest((e) => e.next());

routerAdd("POST", "/api/quest/race/admin/championship",
  (e) => require(`${__hooks}/quest_race.js`).adminMutation(e, true), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/admin/duel",
  (e) => require(`${__hooks}/quest_race.js`).adminMutation(e, false), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/admin/firmware",
  (e) => require(`${__hooks}/quest_race.js`).qualifyFirmware(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/admin/firmware-catalog",
  (e) => require(`${__hooks}/quest_firmware.js`).applyToSession(e), $apis.requireAuth());
routerAdd("GET", "/api/quest/admin/firmware-catalog",
  (e) => require(`${__hooks}/quest_firmware.js`).catalogSnapshot(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/admin/firmware-catalog",
  (e) => require(`${__hooks}/quest_firmware.js`).mutateCatalog(e), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/epoch",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "epoch"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/probe",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "probe"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/clock",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "clock"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/health",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "health"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/events",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "events"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/cursor",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "cursor"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/gap",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "gap"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/bridge/retire",
  (e) => require(`${__hooks}/quest_race.js`).bridgeControl(e, "retire"), $apis.requireAuth());
routerAdd("POST", "/api/quest/race/clock/tick", (e) => {
  const base = require(`${__hooks}/quest_routes.js`).internal;
  return base.run(e, () => {
    base.actor(e, "quest_clock");
    if (!require(`${__hooks}/quest_domain.js`).exactKeys(base.body(e), [])) {
      throw new (require(`${__hooks}/quest_domain.js`).QuestError)(400, "BAD_REQUEST");
    }
    const race = require(`${__hooks}/quest_race.js`).tick();
    const final = require(`${__hooks}/quest_final.js`).tick();
    return e.json(200, { ...race, final_advanced: final.advanced });
  });
}, $apis.requireAuth());

onBootstrap((e) => {
  e.next();
  if (e.app.findAllCollections().some((c) => c.name === "quest_duels")) {
    require(`${__hooks}/quest_race.js`).expireDueDuels(e.app, Date.now(), true);
  }
});
cronAdd("quest-race-recovery", "* * * * *", () => {
  require(`${__hooks}/quest_race.js`).expireDueDuels($app, Date.now());
});
