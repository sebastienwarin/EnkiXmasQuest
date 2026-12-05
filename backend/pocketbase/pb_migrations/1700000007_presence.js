migrate((app) => {
  const devices = app.findCollectionByNameOrId("quest_devices");
  devices.fields.add(new NumberField({ name: "presence_q", onlyInt: true, min: 0, max: 4294967295 }));
  app.save(devices);
}, (app) => {
  const devices = app.findCollectionByNameOrId("quest_devices");
  devices.fields.removeByName("presence_q");
  app.save(devices);
});