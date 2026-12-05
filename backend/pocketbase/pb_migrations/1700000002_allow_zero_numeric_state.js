migrate((app) => {
  const optionalFields = {
    quest_sessions: ["phase_rev", "assignment_rev"],
    quest_devices: ["assignment_ack_rev", "game_start_ack_rev"],
    quest_teams: ["progress"],
    quest_rounds: ["current_index", "attempts"],
    quest_command_outbox: ["transport_attempt", "offer_count"],
  };

  for (const [collectionName, fieldNames] of Object.entries(optionalFields)) {
    const collection = app.findCollectionByNameOrId(collectionName);
    for (const fieldName of fieldNames) {
      collection.fields.getByName(fieldName).required = false;
    }
    app.save(collection);
  }
}, (app) => {
  const optionalFields = {
    quest_sessions: ["phase_rev", "assignment_rev"],
    quest_devices: ["assignment_ack_rev", "game_start_ack_rev"],
    quest_teams: ["progress"],
    quest_rounds: ["current_index", "attempts"],
    quest_command_outbox: ["transport_attempt", "offer_count"],
  };

  for (const [collectionName, fieldNames] of Object.entries(optionalFields)) {
    const collection = app.findCollectionByNameOrId(collectionName);
    for (const fieldName of fieldNames) {
      collection.fields.getByName(fieldName).required = true;
    }
    app.save(collection);
  }
});
