migrate((app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  sessions.fields.add(new TextField({ name: "final_json", max: 32768 }));
  app.save(sessions);
}, (app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  sessions.fields.removeByName("final_json");
  app.save(sessions);
});