migrate((app) => {
  const collection = app.findCollectionByNameOrId("quest_sessions");
  collection.fields.add(new TextField({ name: "lifecycle_json", max: 16384 }));
  app.save(collection);
  app.db().newQuery("UPDATE quest_sessions SET phase = 'ARCHIVED' WHERE active = false").execute();
}, (app) => {
  const collection = app.findCollectionByNameOrId("quest_sessions");
  collection.fields.removeByName("lifecycle_json");
  app.save(collection);
});
