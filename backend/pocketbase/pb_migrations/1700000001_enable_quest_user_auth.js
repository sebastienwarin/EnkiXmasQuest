migrate((app) => {
  const collection = app.findCollectionByNameOrId("quest_users");
  collection.authRule = "";
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("quest_users");
  collection.authRule = null;
  app.save(collection);
});
