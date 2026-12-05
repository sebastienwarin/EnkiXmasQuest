migrate((app) => {
  const operations = app.findCollectionByNameOrId("quest_operations");
  const result = operations.fields.getByName("result_json");
  if (result.max < 131072) {
    result.max = 131072;
    app.save(operations);
  }
}, () => {
  // Keep the larger limit so previously stored idempotent responses remain valid.
});
