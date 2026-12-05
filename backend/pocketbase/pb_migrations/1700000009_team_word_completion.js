migrate((app) => {
  const teams = app.findCollectionByNameOrId("quest_teams");
  teams.fields.add(new DateField({ name: "word_completed_at" }));
  app.save(teams);
  const anchor = Date.now();
  app.db().newQuery("UPDATE quest_teams SET word_completed_at = COALESCE((" +
    " SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ({:anchor} -" +
    " ((SELECT MAX(rowid) FROM quest_operations) - quest_operations.rowid)) / 1000.0, 'unixepoch')" +
    " FROM quest_operations WHERE quest_operations.session_uuid = quest_teams.session_uuid" +
    " AND quest_operations.actor_id = quest_teams.id AND quest_operations.action = 'submit_team_word'" +
    " AND json_extract(quest_operations.result_json, '$.accepted') = 1 ORDER BY rowid LIMIT 1)," +
    " {:fallback}) WHERE state = 'WORD_VALIDATED' AND word_completed_at = ''")
    .bind({ anchor, fallback: new Date(anchor).toISOString() }).execute();
}, (app) => {
  const teams = app.findCollectionByNameOrId("quest_teams");
  teams.fields.removeByName("word_completed_at");
  app.save(teams);
});
