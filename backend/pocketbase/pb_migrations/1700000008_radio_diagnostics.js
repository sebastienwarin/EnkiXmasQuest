migrate((app) => {
  const collection = app.findCollectionByNameOrId("quest_command_outbox");
  collection.fields.add(new DateField({ name: "created_at" }));
  collection.fields.add(new NumberField({ name: "offer_total", min: 0, onlyInt: true }));
  collection.fields.add(new BoolField({ name: "delivery_requested" }));
  collection.fields.add(new TextField({ name: "predecessor_usb_id", max: 36 }));
  collection.indexes.push(
    "CREATE INDEX idx_quest_outbox_event_response ON quest_command_outbox (session_uuid, command_type, frame_json)"
  );
  app.save(collection);
  app.db().newQuery("UPDATE quest_command_outbox SET predecessor_usb_id = COALESCE((" +
    " SELECT p.usb_id FROM quest_command_outbox p WHERE p.session_uuid = quest_command_outbox.session_uuid" +
    " AND p.hardware_id = quest_command_outbox.hardware_id AND p.command_type = 'ASSIGN'" +
    " AND p.rowid < quest_command_outbox.rowid ORDER BY p.rowid DESC LIMIT 1), '')" +
    " WHERE command_type = 'SYNC_STATE'").execute();
}, (app) => {
  const collection = app.findCollectionByNameOrId("quest_command_outbox");
  collection.fields.removeByName("created_at");
  collection.fields.removeByName("offer_total");
  collection.fields.removeByName("delivery_requested");
  collection.fields.removeByName("predecessor_usb_id");
  collection.indexes = collection.indexes.filter((index) => !index.includes("idx_quest_outbox_event_response"));
  app.save(collection);
});
