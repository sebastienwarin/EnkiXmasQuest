migrate((app) => {
  const operations = app.findCollectionByNameOrId("quest_operations");
  operations.fields.getByName("result_json").max = 32768;
  app.save(operations);
}, (app) => {
  const large = new DynamicModel({ count: 0 });
  app.db().newQuery("SELECT COUNT(*) AS count FROM quest_operations WHERE length(result_json) > 4096").one(large);
  if (large.count) throw new Error("Firmware qualification audits exceed 4096; restore the pre-upgrade backup.");
  const operations = app.findCollectionByNameOrId("quest_operations");
  operations.fields.getByName("result_json").max = 4096;
  app.save(operations);
});
