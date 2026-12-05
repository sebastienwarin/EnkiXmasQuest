migrate((app) => {
  const collection = app.findCollectionByNameOrId("quest_command_outbox");
  collection.indexes.push(
    "CREATE INDEX idx_quest_outbox_replay ON quest_command_outbox (session_uuid) WHERE business_status != 'acknowledged'",
    "CREATE INDEX idx_quest_outbox_eligible ON quest_command_outbox (session_uuid) WHERE business_status != 'acknowledged' AND offer_count < 3 AND transport_status NOT IN ('queued', 'driver_accepted')",
  );
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("quest_command_outbox");
  collection.indexes = collection.indexes.filter((index) =>
    !index.includes("idx_quest_outbox_replay") && !index.includes("idx_quest_outbox_eligible"));
  app.save(collection);
});
