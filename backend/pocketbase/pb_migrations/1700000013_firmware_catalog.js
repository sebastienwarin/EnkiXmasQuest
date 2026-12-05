// Additive: global operator catalog of qualified firmware version strings (lot 06.5a.3).
// Hooks only; no public/team/bridge rule. Session allowlists remain in quest_sessions.config.
migrate((app) => {
  app.save(new Collection({
    name: "quest_firmware_catalog",
    type: "base",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      { name: "firmware", type: "text", required: true, max: 32 },
      { name: "usage", type: "text", required: true, max: 16 },
      { name: "status", type: "text", required: true, max: 16 },
      { name: "reason", type: "text", max: 240 },
      { name: "qualified_by", type: "text", max: 15 },
      { name: "qualified_at", type: "date" },
      { name: "revoked_by", type: "text", max: 15 },
      { name: "revoked_at", type: "date" },
      { name: "revoke_reason", type: "text", max: 240 },
      { name: "rev", type: "number", onlyInt: true, min: 1 },
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_quest_firmware_catalog_version ON quest_firmware_catalog (firmware)",
    ],
  }));
}, (app) => {
  // Rollback drops the catalog; session allowlists already applied are preserved.
  app.delete(app.findCollectionByNameOrId("quest_firmware_catalog"));
});
