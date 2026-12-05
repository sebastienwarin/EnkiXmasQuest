migrate((app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  for (const name of ["race_contract", "glyph_registry", "championship_rev", "race_activation_rev"]) {
    sessions.fields.add(new NumberField({ name, onlyInt: true, min: 0 }));
  }
  sessions.fields.add(new TextField({ name: "active_duel_id", max: 16 }));
  sessions.fields.add(new TextField({ name: "race_json", max: 10000 }));
  app.save(sessions);
  const rounds = app.findCollectionByNameOrId("quest_rounds");
  rounds.fields.add(new TextField({ name: "duel_id", max: 16 }));
  rounds.fields.add(new TextField({ name: "race_json", max: 4096 }));
  rounds.indexes = [...rounds.indexes, "CREATE UNIQUE INDEX idx_quest_race_lane ON quest_rounds(session_uuid,duel_id,team_id) WHERE duel_id != ''"];
  app.save(rounds);
  const definitions = [
    ["quest_race_fixtures", [
      { name: "ordinal", type: "number", onlyInt: true },
      { name: "team_a", type: "text", max: 8 }, { name: "team_b", type: "text", max: 8 },
      { name: "pair_key", type: "text", max: 17 },
      { name: "result_duel_id", type: "text", max: 16 },
    ], [
      "CREATE UNIQUE INDEX idx_race_fixture_order ON quest_race_fixtures(session_uuid,ordinal)",
      "CREATE UNIQUE INDEX idx_race_fixture_pair ON quest_race_fixtures(session_uuid,pair_key)",
    ]],
    ["quest_duels", [
      { name: "duel_id", type: "text", max: 16, required: true },
      { name: "fixture_id", type: "text", max: 15, required: true },
      { name: "state", type: "text", max: 16, required: true },
      { name: "valid", type: "bool" },
      { name: "rev", type: "number", onlyInt: true },
      { name: "data_json", type: "text", max: 20000, required: true },
    ], [
      "CREATE UNIQUE INDEX idx_race_duel_id ON quest_duels(session_uuid,duel_id)",
      "CREATE UNIQUE INDEX idx_race_active_duel ON quest_duels(session_uuid) WHERE state != 'FINISHED'",
      "CREATE UNIQUE INDEX idx_race_valid_result ON quest_duels(session_uuid,fixture_id) WHERE state = 'FINISHED' AND valid = 1",
    ]],
    ["quest_race_ingress", [
      { name: "gb", type: "text", max: 16, required: true },
      { name: "data_json", type: "text", max: 10000, required: true },
    ], ["CREATE UNIQUE INDEX idx_race_ingress ON quest_race_ingress(session_uuid,gb)"]],
    ["quest_race_receipts", [
      { name: "gb", type: "text", max: 16, required: true },
      { name: "r", type: "number", onlyInt: true, required: true },
      { name: "payload_hash", type: "text", max: 64, required: true },
      { name: "event_key", type: "text", max: 128, required: true },
      { name: "received_at", type: "date", required: true },
      { name: "result_json", type: "text", max: 4096, required: true },
    ], ["CREATE UNIQUE INDEX idx_race_receipt ON quest_race_receipts(session_uuid,gb,r)"]],
    ["quest_race_standings", [
      { name: "team_id", type: "text", max: 8, required: true },
      { name: "data_json", type: "text", max: 4096, required: true },
    ], ["CREATE UNIQUE INDEX idx_race_standing ON quest_race_standings(session_uuid,team_id)"]],
    ["quest_race_clock", [
      { name: "last_tick", type: "number" },
    ], []],
  ];
  for (const [name, fields, indexes] of definitions) {
    app.save(new Collection({
      name, type: "base", listRule: null, viewRule: null, createRule: null,
      updateRule: null, deleteRule: null,
      fields: [{ name: "session_uuid", type: "text", max: 36 }, ...fields], indexes,
    }));
  }
  const clock = new Record(app.findCollectionByNameOrId("quest_race_clock"));
  clock.set("id", "questclock00001");
  app.save(clock);
}, (app) => {
  for (const name of ["quest_race_clock", "quest_race_standings", "quest_race_receipts",
    "quest_race_ingress", "quest_duels", "quest_race_fixtures"]) {
    app.delete(app.findCollectionByNameOrId(name));
  }
  const rounds = app.findCollectionByNameOrId("quest_rounds");
  rounds.indexes = rounds.indexes.filter((index) => !index.includes("idx_quest_race_lane"));
  for (const name of ["duel_id", "race_json"]) rounds.fields.removeByName(name);
  app.save(rounds);
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  for (const name of ["race_contract", "glyph_registry", "championship_rev",
    "race_activation_rev", "active_duel_id", "race_json"]) sessions.fields.removeByName(name);
  app.save(sessions);
});
