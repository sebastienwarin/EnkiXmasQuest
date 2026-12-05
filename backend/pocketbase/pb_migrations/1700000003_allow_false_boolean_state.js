migrate((app) => {
  const optionalFields = {
    quest_sessions: ["registration_open", "active"],
    quest_devices: ["enrolled", "retained", "online"],
    quest_assignments: ["active"],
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
    quest_sessions: ["registration_open", "active"],
    quest_devices: ["enrolled", "retained", "online"],
    quest_assignments: ["active"],
  };

  for (const [collectionName, fieldNames] of Object.entries(optionalFields)) {
    const collection = app.findCollectionByNameOrId(collectionName);
    for (const fieldName of fieldNames) {
      collection.fields.getByName(fieldName).required = true;
    }
    app.save(collection);
  }
});
