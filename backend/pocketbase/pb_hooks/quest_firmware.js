// Global firmware catalog (lot 06.5a.3). A catalog entry is an explicit operator decision about
// an exact HELLO.fw string; HELLO itself never qualifies anything and is not a binary attestation.
// Session creation and applyToSession() write the existing READY contract
// quest_sessions.config.race_firmware_allowlist; later catalog changes never rewrite it.
const quest = require(`${__hooks}/quest_domain.js`);
const domain = require(`${__hooks}/quest_race_domain.js`);
const base = require(`${__hooks}/quest_routes.js`).internal;
const { fail } = domain;

const TABLE = "quest_firmware_catalog";
// Audit scope for global catalog operations in quest_operations (never a session UUID).
const CATALOG_SCOPE = "global:firmware-catalog";
const MAX_ENTRIES = 100;
const USAGES = ["physical", "virtual_test"];
const PROFILES = { physical_event: ["physical"], virtual_rehearsal: ["physical", "virtual_test"] };
const APPLY_PHASES = ["REGISTRATION", "ASSIGNMENT", "STARTED", "WORD", "SEQUENCE"];
const isProfile = (value) => typeof value === "string" && Object.prototype.hasOwnProperty.call(PROFILES, value);
const race = () => require(`${__hooks}/quest_race.js`).internal;
const hash = (value) => $security.sha256(quest.stableStringify(value));

function validVersion(fw) {
  return typeof fw === "string" && fw.length >= 1 && fw.length <= 32 && !fw.includes("*");
}

function validReason(reason) {
  return typeof reason === "string" && reason.trim().length >= 8 && reason.trim().length <= 240;
}

function entryView(row) {
  return {
    firmware: row.getString("firmware"), usage: row.getString("usage"), status: row.getString("status"),
    reason: row.getString("reason"), qualified_by: row.getString("qualified_by"),
    qualified_at: row.getString("qualified_at") || null, revoked_by: row.getString("revoked_by") || null,
    revoked_at: row.getString("revoked_at") || null, revoke_reason: row.getString("revoke_reason") || null,
    rev: row.getInt("rev"),
  };
}

function entries(app) {
  return base.all(app, TABLE, "id != ''", {}, "+firmware", MAX_ENTRIES).map(entryView);
}

function profileOf(config) {
  const value = config && typeof config === "object" ? config.race_firmware_profile : undefined;
  return isProfile(value) ? value : null;
}

// Per allowlisted version: catalog verdict. Conflicts never rewrite the session; they ask the operator.
function catalogStatus(catalog, allowlist, profile) {
  const byVersion = new Map(catalog.map((entry) => [entry.firmware, entry]));
  return (allowlist || []).map((firmware) => {
    const entry = byVersion.get(firmware);
    const status = !entry ? "ABSENT" : entry.status !== "qualified" ? "REVOKED" :
      profile && !PROFILES[profile].includes(entry.usage) ? "PROFILE_MISMATCH" : "QUALIFIED";
    return { firmware, catalog: status, usage: entry ? entry.usage : null };
  });
}

function profileEntries(catalog, profile) {
  return catalog.filter((entry) => entry.status === "qualified" && !entry.revoked_at &&
    PROFILES[profile].includes(entry.usage));
}

function eligible(catalog) {
  const result = {};
  for (const profile of Object.keys(PROFILES)) {
    result[profile] = profileEntries(catalog, profile)
      .map(({ firmware, usage, rev }) => ({ firmware, usage, rev }));
  }
  return result;
}

function applyAtCreation(app, session, profile, user, creationKey) {
  if (!isProfile(profile)) fail(400, "BAD_REQUEST");
  const selected = profileEntries(entries(app), profile);
  const allowlist = selected.map((entry) => entry.firmware);
  if (allowlist.length > 70) fail(422, "CATALOG_ALLOWLIST_TOO_LARGE");
  if (!race().validFirmwareAllowlist(allowlist) ||
      selected.some((entry) => !entry.qualified_by || !entry.qualified_at || entry.rev < 1)) {
    fail(422, "INVALID_FIRMWARE_CATALOG");
  }
  const application = { automatic: true, provenance: "qualified_firmware_catalog",
    actor_id: user.id, profile, previous_profile: null, previous_allowlist: [], allowlist,
    replaced: false, applied_at: new Date().toISOString(), creation_idempotency_key: creationKey,
    warning: allowlist.length ? null : "NO_QUALIFIED_FIRMWARE",
    catalog: selected.map(({ firmware, usage, rev, qualified_at, qualified_by }) =>
      ({ firmware, usage, rev, qualified_at, qualified_by })) };
  session.set("config", { ...base.sessionConfig(session), race_firmware_profile: profile,
    race_firmware_allowlist: allowlist });
  app.save(session);
  const result = { session_id: session.getString("session_uuid"), phase: session.getString("phase"),
    phase_rev: session.getInt("phase_rev"), championship_rev: session.getInt("championship_rev"),
    duel_id: null, application };
  const op = base.newOperation(app, base.randomUuid(), result.session_id, user.id,
    "race_apply_firmware_catalog", hash({ actor: user.id, automatic: true, creationKey, profile }));
  op.set("result_json", JSON.stringify(result));
  app.save(op);
  return application;
}

function applicable(session, duel) {
  return session.getBool("active") && APPLY_PHASES.includes(session.getString("phase")) &&
    (!duel || ["PREPARING", "READY"].includes(duel.state));
}

// Private admin snapshot extension; read inside the caller's transaction.
function sessionView(app, session, settings, duel) {
  const catalog = entries(app);
  const profile = profileOf(settings.config);
  const status = catalogStatus(catalog, settings.allowlist, profile);
  return {
    profile, catalog_eligible: eligible(catalog), catalog_status: status,
    catalog_conflicts: status.filter((item) => item.catalog === "REVOKED" || item.catalog === "PROFILE_MISMATCH"),
    applicable: settings.valid && applicable(session, duel),
  };
}

function affectedSessions(app, firmware) {
  return base.all(app, "quest_sessions", "active = true", {}, "", 10)
    .filter((session) => {
      const settings = race().firmwareSettings(session);
      return settings.valid && settings.allowlist.includes(firmware);
    })
    .map((session) => ({ session_id: session.getString("session_uuid"), phase: session.getString("phase") }));
}

function history(app) {
  const rows = arrayOf(new Record);
  app.recordQuery("quest_operations").andWhere($dbx.exp("session_uuid = {:scope}", { scope: CATALOG_SCOPE }))
    .orderBy("quest_operations.rowid DESC").limit(50).all(rows);
  return rows.map((row) => {
    const result = JSON.parse(row.getString("result_json"));
    return { action: row.getString("action"), actor_id: row.getString("actor_id"), at: result.at,
      firmware: result.entry.firmware, usage: result.entry.usage, status: result.entry.status,
      reason: result.reason, affected_sessions: result.affected_sessions };
  });
}

function catalogSnapshot(e) {
  return base.run(e, () => {
    base.actor(e, "quest_admin");
    let response;
    $app.runInTransaction((tx) => {
      const catalog = entries(tx);
      const active = base.first(tx, "quest_sessions", "active = true", {});
      let session = null;
      if (active) {
        const settings = race().firmwareSettings(active);
        const profile = profileOf(settings.config);
        session = { session_id: active.getString("session_uuid"), phase: active.getString("phase"),
          config_valid: settings.valid, profile, allowlist: settings.allowlist,
          catalog_status: catalogStatus(catalog, settings.allowlist, profile) };
      }
      response = { entries: catalog, max_entries: MAX_ENTRIES, usages: USAGES,
        profiles: PROFILES, active_session: session, history: history(tx) };
      return null;
    });
    return e.json(200, response);
  });
}

function mutateCatalog(e) {
  return base.run(e, () => {
    const user = base.actor(e, "quest_admin"), input = base.body(e), key = base.idempotencyKey(e);
    const keys = ["action", "firmware", "expected_rev", "reason", "confirmed",
      ...(input.action === "qualify" ? ["usage"] : [])];
    if (!quest.exactKeys(input, keys) || !["qualify", "revoke"].includes(input.action) ||
        !validVersion(input.firmware) || !domain.uint(input.expected_rev, 0x7fffffff) ||
        (input.action === "qualify" && !USAGES.includes(input.usage)) ||
        input.confirmed !== true || !validReason(input.reason)) fail(400, "BAD_REQUEST");
    let response;
    $app.runInTransaction((tx) => {
      const requestHash = hash({ actor: user.id, ...input });
      const prior = base.priorOperation(tx, key, requestHash);
      if (prior) { response = prior; return null; }
      let row = base.first(tx, TABLE, "firmware = {:fw}", { fw: input.firmware });
      if (row ? row.getInt("rev") !== input.expected_rev : input.expected_rev !== 0) fail(409, "STALE_REVISION");
      const previous = row ? entryView(row) : null;
      const at = new Date().toISOString(), reason = input.reason.trim();
      if (input.action === "qualify") {
        if (row && row.getString("status") === "qualified") fail(409, "ALREADY_QUALIFIED");
        if (!row) {
          if (base.all(tx, TABLE, "id != ''", {}, "", MAX_ENTRIES).length >= MAX_ENTRIES) fail(422, "CATALOG_FULL");
          row = base.record(tx, TABLE);
          row.set("firmware", input.firmware);
        }
        row.set("usage", input.usage);
        row.set("status", "qualified");
        row.set("reason", reason);
        row.set("qualified_by", user.id);
        row.set("qualified_at", at);
        row.set("revoked_by", "");
        row.set("revoked_at", "");
        row.set("revoke_reason", "");
      } else {
        if (!row || row.getString("status") !== "qualified") fail(409, "NOT_QUALIFIED");
        row.set("status", "revoked");
        row.set("revoked_by", user.id);
        row.set("revoked_at", at);
        row.set("revoke_reason", reason);
      }
      row.set("rev", (previous ? previous.rev : 0) + 1);
      tx.save(row);
      response = { at, reason, previous, entry: entryView(row),
        affected_sessions: input.action === "revoke" ? affectedSessions(tx, input.firmware) : [] };
      const op = base.newOperation(tx, key, CATALOG_SCOPE, user.id, `firmware_catalog_${input.action}`, requestHash);
      op.set("result_json", JSON.stringify(response));
      tx.save(op);
      return null;
    });
    return e.json(200, response);
  });
}

function sameSet(a, b) {
  return a.length === b.length && a.every((item) => b.includes(item));
}

function applyToSession(e) {
  return base.run(e, () => {
    const user = base.actor(e, "quest_admin"), input = base.body(e), key = base.idempotencyKey(e);
    const r = race();
    if (!quest.exactKeys(input, ["session_id", "expected_phase_rev", "expected_championship_rev",
      "expected_duel_rev", "duel_id", "profile", "allowlist", "replace_existing", "reason", "confirmed"]) ||
      !quest.isUuid(input.session_id) || !domain.uint(input.expected_phase_rev, 0x7fffffff) ||
      !domain.uint(input.expected_championship_rev, 0x7fffffff) ||
      !domain.uint(input.expected_duel_rev, 0x7fffffff) ||
      !(input.duel_id === null || domain.hex(input.duel_id)) || !isProfile(input.profile) ||
      !r.validFirmwareAllowlist(input.allowlist) || typeof input.replace_existing !== "boolean" ||
      input.confirmed !== true || !validReason(input.reason)) fail(400, "BAD_REQUEST");
    let response, changed;
    $app.runInTransaction((tx) => {
      const requestHash = hash({ actor: user.id, ...input });
      const prior = base.priorOperation(tx, key, requestHash);
      if (prior) { response = prior; return null; }
      const session = base.sessionByUuid(tx, input.session_id);
      base.checkPhase(session, input.expected_phase_rev);
      const row = r.currentDuel(tx, session), duel = row ? r.parse(row) : null;
      if (session.getInt("championship_rev") !== input.expected_championship_rev ||
        (duel ? duel.id : null) !== input.duel_id || (duel ? duel.rev : 0) !== input.expected_duel_rev) {
        fail(409, "STALE_REVISION");
      }
      if (!applicable(session, duel)) fail(409, "QUALIFICATION_LOCKED");
      const settings = r.firmwareSettings(session);
      if (!settings.valid) fail(422, "INVALID_FIRMWARE_CONFIG");
      const catalog = new Map(entries(tx).map((entry) => [entry.firmware, entry]));
      const selected = input.allowlist.map((fw) => catalog.get(fw));
      if (selected.some((entry) => !entry || entry.status !== "qualified")) fail(422, "FIRMWARE_NOT_IN_CATALOG");
      if (selected.some((entry) => !PROFILES[input.profile].includes(entry.usage))) {
        fail(422, "FIRMWARE_PROFILE_MISMATCH");
      }
      const previousProfile = profileOf(settings.config);
      const replacing = settings.allowlist.length > 0 &&
        (!sameSet(settings.allowlist, input.allowlist) || previousProfile !== input.profile);
      if (replacing && !input.replace_existing) fail(409, "REPLACE_CONFIRMATION_REQUIRED");
      session.set("config", { ...settings.config, race_firmware_allowlist: input.allowlist,
        race_firmware_profile: input.profile });
      r.bump(tx, session);
      response = { session_id: input.session_id, phase: session.getString("phase"),
        phase_rev: session.getInt("phase_rev"), championship_rev: session.getInt("championship_rev"),
        duel_id: duel ? duel.id : null,
        application: { profile: input.profile, previous_profile: previousProfile,
          previous_allowlist: settings.allowlist, allowlist: input.allowlist, replaced: replacing,
          reason: input.reason.trim(), confirmed_at: new Date().toISOString(),
          catalog: selected.map(({ firmware, usage, rev, qualified_at, qualified_by }) =>
            ({ firmware, usage, rev, qualified_at, qualified_by })) } };
      const op = base.newOperation(tx, key, input.session_id, user.id, "race_apply_firmware_catalog", requestHash);
      op.set("result_json", JSON.stringify(response)); tx.save(op); changed = session;
      return null;
    });
    if (changed) r.notify(changed);
    return e.json(200, response);
  });
}

// Session-only fallback qualification must not admit a catalogued virtual_test build into a
// physical event session. Fail closed: a session without an explicit profile (legacy or not yet
// applied) is treated as physical_event; virtual rehearsal requires the explicit catalog action.
function assertProfileCompatible(app, config, allowlist) {
  const profile = profileOf(config) || "physical_event";
  const catalog = new Map(entries(app).map((entry) => [entry.firmware, entry]));
  if (allowlist.some((fw) => catalog.has(fw) && !PROFILES[profile].includes(catalog.get(fw).usage))) {
    fail(422, "FIRMWARE_PROFILE_MISMATCH");
  }
}

module.exports = { catalogSnapshot, mutateCatalog, applyToSession, applyAtCreation, isProfile,
  sessionView, assertProfileCompatible,
  CATALOG_SCOPE, PROFILES };
