migrate((app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  sessions.fields.add(new BoolField({ name: "teams_revealed" }));
  app.save(sessions);
  app.db().newQuery("UPDATE quest_sessions SET teams_revealed = 1 WHERE qr_visible = 1 OR EXISTS (" +
    "SELECT 1 FROM quest_operations WHERE quest_operations.session_uuid = quest_sessions.session_uuid" +
    " AND quest_operations.action = 'set_qr_visibility' AND json_extract(" +
    "CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END, '$.qr_visible') = 1)").execute();
}, (app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  sessions.fields.removeByName("teams_revealed");
  app.save(sessions);
});