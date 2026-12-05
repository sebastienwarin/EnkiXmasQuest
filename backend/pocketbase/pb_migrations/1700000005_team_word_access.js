migrate((app) => {
  app.save(new Collection({
    type: "base",
    name: "quest_team_capabilities",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      { name: "session_uuid", type: "text", required: true, max: 36 },
      { name: "team_id", type: "text", required: true, max: 8 },
      { name: "token_hash", type: "text", required: true, max: 64 },
      { name: "expires_at", type: "date", required: true },
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_quest_team_capabilities_hash ON quest_team_capabilities (token_hash)",
      "CREATE INDEX idx_quest_team_capabilities_session_team ON quest_team_capabilities (session_uuid, team_id)",
    ],
  }));
  app.save(new Collection({
    type: "base",
    name: "quest_team_rate_limits",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      { name: "session_uuid", type: "text", required: true, max: 36 },
      { name: "team_id", type: "text", required: true, max: 8 },
      { name: "attempt_count", type: "number", required: true },
      { name: "window_started_at", type: "date", required: true },
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_quest_team_rate_limits_session_team ON quest_team_rate_limits (session_uuid, team_id)",
    ],
  }));
}, (app) => {
  app.delete(app.findCollectionByNameOrId("quest_team_rate_limits"));
  app.delete(app.findCollectionByNameOrId("quest_team_capabilities"));
});
