migrate((app) => {
  const receipts = app.findCollectionByNameOrId("quest_race_receipts");
  receipts.fields.add(new TextField({ name: "envelope_json", max: 1024 }));
  app.save(receipts);
}, (app) => {
  const receipts = app.findCollectionByNameOrId("quest_race_receipts");
  receipts.fields.removeByName("envelope_json");
  app.save(receipts);
});
