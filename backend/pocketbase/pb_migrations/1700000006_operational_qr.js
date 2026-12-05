migrate((app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  sessions.fields.add(new BoolField({ name: "qr_visible" }));
  app.save(sessions);
}, (app) => {
  const sessions = app.findCollectionByNameOrId("quest_sessions");
  sessions.fields.removeByName("qr_visible");
  app.save(sessions);
});
