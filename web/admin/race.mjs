export const RACE_ERRORS = {
  BAD_REQUEST: "Corps ou confirmation refusé.",
  INVALID_PHASE: "Cette transition n'est pas autorisée dans l'état actuel.",
  STALE_REVISION: "Une autre commande ou un événement a changé la révision. Actualisez avant une nouvelle intention.",
  IDEMPOTENCY_CONFLICT: "Cette clé appartient déjà à une autre intention ou à un autre opérateur.",
  INCOMPATIBLE_RACE_CONTRACT: "Session incompatible V2 : aucune conversion des affectations existantes.",
  INSUFFICIENT_TEAMS: "Trois équipes minimum sont nécessaires (15 Buddies avec le répartiteur actuel).",
  CHALLENGE_ONE_INCOMPLETE: "Toutes les équipes doivent avoir validé le Challenge 1.",
  START_CHAPTER_ALREADY_SET: "Le chapitre de départ est déjà figé pour cette session : aucun second départ.",
  ASSIGNMENT_ACKS_PENDING: "ACK d’affectation courants incomplets : départ direct refusé par le serveur.",
  ASSIGNMENTS_UNAVAILABLE: "Affectations non figées : départ direct refusé par le serveur.",
  CLOSURE_SNAPSHOT_MISMATCH: "Le bilan Challenge 1 ne correspond plus aux équipes figées.",
  INVALID_TEAM_ROSTER: "Effectif, affectation ou symboles personnels incompatibles.",
  DUEL_ACTIVE: "Une tentative est déjà active.",
  INVALID_FIXTURE: "Rencontre absente de cette session ou déjà homologuée.",
  IDLE_ACKS_PENDING: "Désactivation précédente non confirmée : attendre les RACE_ACK IDLE ; si un ACK est perdu ou la Gateway a redémarré, « Réémettre les IDLE manquants ».",
  NO_PENDING_IDLE: "Aucun IDLE en attente : rien à réémettre.",
  INVALID_ARCHIVE: "Archivage d'epoch invalide : aucune ligne locale supprimée.",
  ATTEMPT_LIMIT: "Budget de 100 tentatives par session épuisé.",
  RESULT_IMMUTABLE: "Une tentative terminée ne peut pas être modifiée.",
  REVISION_EXHAUSTED: "Plafond de révisions atteint.",
  RACE_NOT_READY: "Préconditions de course non qualifiées. Consulter les preuves serveur, sans forcer READY.",
  TRANSPORT_NOT_READY: "Transport, curseur RX, horloge ou watchdog non qualifié.",
  PARTICIPANTS_NOT_READY: "ACK, affectation, boot, présence ou firmware d'un participant non qualifié.",
  INVALID_EPOCH: "Epoch ou propriétaire invalide.",
  BRIDGE_LEASE_CONFLICT: "Bail expiré ou détenu par une autre instance. Hors duel, la régie propriétaire le réarme automatiquement ; ne pas forcer une reprise en duel.",
  EPOCH_REUSE_FORBIDDEN: "Epoch détenue par une autre instance de régie : fermer l'autre onglet/poste ; sinon nouvelle epoch Gateway (redémarrage) hors duel.",
  CURSOR_CONFLICT: "Curseur incompatible avec les événements déjà acquis.",
  CLOCK_UNQUALIFIED: "Sonde horloge non qualifiée (réponse trop tardive ou non monotone).",
  INVALID_CLOCK: "Réponse horloge invalide.",
  RX_GAP: "Rang RX manquant : aucune secousse ne sera reconstruite.",
  RX_CONFLICT: "Un rang RX déjà acquis porte un contenu différent.",
  EVENT_CONFLICT: "Un événement déjà acquis porte un contenu différent.",
  NON_MONOTONE_HEALTH: "Statut transport non monotone.",
  INVALID_HEALTH: "Statut transport invalide.",
  FIRMWARE_NOT_OBSERVED: "Version absente des HELLO des Buddies retenus : actualiser et revoir la sélection.",
  INVALID_FIRMWARE_CONFIG: "Configuration firmware invalide : qualification bloquée, intervention serveur nécessaire.",
  QUALIFICATION_LOCKED: "Qualification verrouillée dans cette phase ou cet état de duel. Aucun passage forcé à READY.",
  FIRMWARE_NOT_IN_CATALOG: "Version absente ou révoquée dans le catalogue persistant : qualifier explicitement d'abord.",
  FIRMWARE_PROFILE_MISMATCH: "Version virtual_test refusée pour le profil Événement physique (appliqué aussi aux sessions sans profil). Pour une recette, appliquer le catalogue en profil Recette avec Hub virtuel.",
  REPLACE_CONFIRMATION_REQUIRED: "Une liste qualifiée existe déjà : confirmer explicitement son remplacement.",
  ALREADY_QUALIFIED: "Version déjà qualifiée : révoquer d'abord pour changer son usage.",
  NOT_QUALIFIED: "Version non qualifiée dans le catalogue : rien à révoquer.",
  CATALOG_FULL: "Catalogue plein (100 versions) : aucune entrée ajoutée.",
};

export const FIRMWARE_PROFILES = {
  physical_event: { label: "Événement physique", usages: ["physical"] },
  virtual_rehearsal: { label: "Recette avec Hub virtuel", usages: ["physical", "virtual_test"] },
};
export const FIRMWARE_USAGES = { physical: "Pixel Buddy physique", virtual_test: "Virtual Buddy Hub (recette)" };
const reasonValid = (reason) => typeof reason === "string" && reason.trim().length >= 8 && reason.trim().length <= 240;

export const READINESS_BLOCKERS = {
  RACE_ACK_MISSING: "ACK ACTIVE manquant",
  DEVICE_MISSING: "Buddy absent",
  ASSIGNMENT_MISSING: "affectation absente",
  ASSIGNMENT_REVISION_MISMATCH: "révision d'affectation incohérente",
  TEAM_MISMATCH: "équipe incohérente",
  SYMBOL_MISMATCH: "symbole incohérent",
  BOOT_MISMATCH: "Buddy rebooté",
  ASSIGNMENT_ACK_MISSING: "ACK d'affectation manquant",
  ASSIGNMENT_ACK_REVISION_MISMATCH: "révision ACK d'affectation incohérente",
  FIRMWARE_NOT_QUALIFIED: "firmware non qualifié par l'opérateur",
  PRESENCE_INVALID: "présence absente ou invalide",
  PRESENCE_IN_FUTURE: "présence datée dans le futur",
  PRESENCE_EXPIRED: "présence périmée",
  INVALID_FIRMWARE_ALLOWLIST: "allowlist firmware invalide",
};
export const readinessLabel = (code) => `${code} : ${READINESS_BLOCKERS[code] || "Blocage serveur"}`;
const firmwareVersionValid = (value) => typeof value === "string" &&
  value.length >= 1 && value.length <= 32 && value !== "*";
const firmwareAllowlistValid = (values) => Array.isArray(values) && values.length <= 70 &&
  values.every(firmwareVersionValid) && new Set(values).size === values.length;

export function firmwareQualificationModel(admin) {
  const qualification = admin?.firmware_qualification;
  const allowlist = Array.isArray(qualification?.allowlist) ? qualification.allowlist : [];
  const observed = qualification?.observed || [];
  const versions = [...new Set([...observed.map((item) => item.firmware).filter(firmwareVersionValid), ...allowlist])];
  return { qualification, allowlist, observed,
    editable: qualification?.editable === true && qualification.config_valid === true,
    versions: versions.map((firmware) => ({ firmware, qualified: allowlist.includes(firmware),
      observed: observed.some((item) => item.firmware === firmware),
      hardware_ids: observed.find((item) => item.firmware === firmware)?.hardware_ids || [] })) };
}

export function firmwareQualificationCommand(admin, allowlist, reason, confirmed) {
  const model = firmwareQualificationModel(admin), qualification = model.qualification;
  if (!qualification) throw new Error("Snapshot privé de qualification firmware requis");
  if (!qualification.config_valid) throw new Error(RACE_ERRORS.INVALID_FIRMWARE_CONFIG);
  if (!model.editable) throw new Error(RACE_ERRORS.QUALIFICATION_LOCKED);
  if (typeof reason !== "string" || reason.trim().length < 8 || reason.trim().length > 240) {
    throw new Error("Motif : 8 à 240 caractères");
  }
  if (confirmed !== true) throw new Error("Confirmer explicitement la qualification ou la révocation");
  if (!firmwareAllowlistValid(allowlist)) throw new Error("Sélection firmware invalide : versions exactes uniques, sans wildcard (1 à 32 caractères, 70 maximum)");
  if (allowlist.some((firmware) => !model.observed.some((item) => item.firmware === firmware))) {
    throw new Error(RACE_ERRORS.FIRMWARE_NOT_OBSERVED);
  }
  return { path: "/api/quest/race/admin/firmware", body: {
    session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
    expected_championship_rev: qualification.championship_rev,
    expected_duel_rev: qualification.duel_rev, duel_id: qualification.duel_id,
    allowlist: [...allowlist], reason: reason.trim(), confirmed: true,
  } };
}

export function firmwareQualificationResultMatches(result, body) {
  return result?.session_id === body.session_id && ["WORD", "SEQUENCE"].includes(result.phase) &&
    result.phase_rev === body.expected_phase_rev && result.championship_rev === body.expected_championship_rev + 1 &&
    result.duel_id === body.duel_id && firmwareAllowlistValid(result.qualification?.previous_allowlist) &&
    firmwareAllowlistValid(result.qualification?.allowlist) &&
    result.qualification.allowlist.length === body.allowlist.length &&
    result.qualification.allowlist.every((firmware) => body.allowlist.includes(firmware)) &&
    result.qualification?.reason === body.reason &&
    Number.isFinite(Date.parse(result.qualification?.confirmed_at)) &&
    Array.isArray(result.qualification?.observed);
}

const sameVersions = (a, b) => a.length === b.length && a.every((firmware) => b.includes(firmware));

// Compact cockpit verdict. Issues are never hidden: any READY firmware blocker is listed.
export function firmwareSummary(admin) {
  const qualification = admin?.firmware_qualification;
  if (!qualification) return null;
  const allowlist = Array.isArray(qualification.allowlist) ? qualification.allowlist : [];
  const unqualified = (qualification.observed || []).filter((item) => !allowlist.includes(item.firmware));
  const blocked = (admin.race?.private?.readiness_details?.participants || [])
    .filter((p) => (p.blockers || []).includes("FIRMWARE_NOT_QUALIFIED"));
  const conflicts = qualification.catalog_conflicts || [];
  const issues = [];
  if (qualification.config_valid !== true) issues.push("Firmware : configuration de session invalide, READY bloqué. Intervention serveur nécessaire.");
  if (blocked.length) issues.push(`Firmware non qualifié : READY bloqué pour ${blocked.length} participant(s) du duel (${blocked.map((p) => p.hardware_id).join(" · ")}).`);
  if (unqualified.length) issues.push(`Firmware : ${unqualified.length} version(s) HELLO non qualifiée(s) pour cette session — ${unqualified.map((item) =>
    `${item.firmware || "version absente"} (${item.hardware_ids.length} Buddy(s))`).join(" · ")}. Elles bloqueront READY.`);
  if (conflicts.length) issues.push(`Firmware : ${conflicts.map((c) => `${c.firmware} ${c.catalog === "REVOKED" ? "révoquée" : "incompatible avec le profil"}`).join(" · ")} au catalogue. Liste de session inchangée : action opérateur requise.`);
  const profile = FIRMWARE_PROFILES[qualification.profile]?.label;
  const ok = !issues.length && allowlist.length > 0;
  return { ok, blocking: qualification.config_valid !== true || blocked.length > 0, issues,
    text: ok ? `Firmwares qualifiés · ${profile || "qualification de session (secours)"} · ${allowlist.length} version(s)` :
      issues.length ? `Firmwares : ${issues.length} point(s) à traiter` : "Aucun firmware qualifié pour cette session : appliquer les firmwares qualifiés avant les duels." };
}

export function catalogMutationCommand(catalog, action, firmware, usage, reason, confirmed) {
  if (!Array.isArray(catalog?.entries)) throw new Error("Catalogue firmware non chargé : actualiser");
  if (!["qualify", "revoke"].includes(action)) throw new Error("Opération catalogue inconnue");
  if (!firmwareVersionValid(firmware) || firmware.includes("*") || firmware !== firmware.trim()) {
    throw new Error("Version HELLO exacte requise : 1 à 32 caractères, sans wildcard ni espace de bord");
  }
  if (action === "qualify" && !Object.hasOwn(FIRMWARE_USAGES, usage)) throw new Error("Usage explicite requis : physique ou virtual_test");
  if (!reasonValid(reason)) throw new Error("Motif : 8 à 240 caractères");
  if (confirmed !== true) throw new Error("Confirmer explicitement l'opération sur le catalogue");
  const entry = catalog.entries.find((item) => item.firmware === firmware);
  if (action === "qualify" && entry?.status === "qualified") throw new Error(RACE_ERRORS.ALREADY_QUALIFIED);
  if (action === "revoke" && entry?.status !== "qualified") throw new Error(RACE_ERRORS.NOT_QUALIFIED);
  return { path: "/api/quest/admin/firmware-catalog", body: { action, firmware, expected_rev: entry ? entry.rev : 0,
    ...(action === "qualify" ? { usage } : {}), reason: reason.trim(), confirmed: true } };
}

export function catalogMutationResultMatches(result, body) {
  return result?.entry?.firmware === body.firmware && result.entry.rev === body.expected_rev + 1 &&
    result.entry.status === (body.action === "qualify" ? "qualified" : "revoked") &&
    (body.action !== "qualify" || result.entry.usage === body.usage) && Array.isArray(result.affected_sessions);
}

export function catalogReplacementRequired(admin, profile, allowlist) {
  const qualification = admin?.firmware_qualification;
  const current = Array.isArray(qualification?.allowlist) ? qualification.allowlist : [];
  return current.length > 0 && (!sameVersions(current, allowlist) || qualification.profile !== profile);
}

export function catalogApplicationCommand(admin, profile, allowlist, replaceConfirmed, reason, confirmed) {
  const qualification = admin?.firmware_qualification;
  if (!qualification?.catalog_eligible) throw new Error("Snapshot privé du catalogue requis");
  if (qualification.config_valid !== true) throw new Error(RACE_ERRORS.INVALID_FIRMWARE_CONFIG);
  if (qualification.applicable !== true) throw new Error(RACE_ERRORS.QUALIFICATION_LOCKED);
  if (!Object.hasOwn(FIRMWARE_PROFILES, profile)) throw new Error("Choisir explicitement le profil de qualification");
  if (!firmwareAllowlistValid(allowlist)) throw new Error("Sélection firmware invalide : versions exactes uniques (70 maximum)");
  const eligible = qualification.catalog_eligible[profile] || [];
  if (allowlist.some((firmware) => !eligible.some((entry) => entry.firmware === firmware))) {
    throw new Error(RACE_ERRORS.FIRMWARE_NOT_IN_CATALOG);
  }
  const replacing = catalogReplacementRequired(admin, profile, allowlist);
  if (replacing && replaceConfirmed !== true) throw new Error(RACE_ERRORS.REPLACE_CONFIRMATION_REQUIRED);
  if (!reasonValid(reason)) throw new Error("Motif : 8 à 240 caractères");
  if (confirmed !== true) throw new Error("Confirmer explicitement l'application à la session");
  return { path: "/api/quest/race/admin/firmware-catalog", body: {
    session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
    expected_championship_rev: qualification.championship_rev, expected_duel_rev: qualification.duel_rev,
    duel_id: qualification.duel_id, profile, allowlist: [...allowlist], replace_existing: replacing,
    reason: reason.trim(), confirmed: true,
  } };
}

export function catalogApplicationResultMatches(result, body) {
  const application = result?.application;
  return result?.session_id === body.session_id && result.phase_rev === body.expected_phase_rev &&
    result.championship_rev === body.expected_championship_rev + 1 && result.duel_id === body.duel_id &&
    application?.profile === body.profile && firmwareAllowlistValid(application.allowlist) &&
    sameVersions(application.allowlist, body.allowlist) && firmwareAllowlistValid(application.previous_allowlist) &&
    application.reason === body.reason && Number.isFinite(Date.parse(application.confirmed_at)) &&
    Array.isArray(application.catalog);
}

export function raceModel(admin, snapshotAt, localNow = Date.now()) {
  const race = admin?.race, privateView = race?.private;
  const attempts = privateView?.duels || [];
  const duel = attempts.find((d) => d.id === race?.duel?.id);
  const active = duel && duel.state !== "FINISHED" ? duel : null;
  const pendingIdle = attempts.flatMap((d) => (d.idle || []).filter((p) => !p.acknowledged)
    .map((p) => ({ ...p, duel_id: d.id })));
  const fixtures = (race?.calendar || []).filter((f) => !f.result_duel_id);
  const now = Date.parse(race?.server_now) + Math.max(0, localNow - snapshotAt);
  const ingress = privateView?.ingress;
  const age = (at, limit) => Number.isFinite(at) && now >= at && now - at <= limit;
  const calibration = ingress?.calibration;
  const clockAge = now - calibration?.at;
  const clockWidth = calibration ? calibration.upper - calibration.lower + clockAge * 0.0002 : NaN;
  const health = [
    ["Gateway / ordered_rx", ingress ? `${ingress.gb} · ordered_rx=${ingress.ordered_rx === true}` : "Aucune epoch serveur"],
    ["Qualification transport", ingress?.compatible === true ? "Voie ordonnée qualifiée" : "Non qualifiée"],
    ["Bail / epoch", ingress ? `${now < ingress.lease_until ? "Bail valide" : "Bail expiré"} · ${ingress.instance_id}${ingress.rearm ? ` · réarmé hors duel ×${ingress.rearm.count}` : ""}${active && active.gb !== ingress.gb ? " · EPOCH INCOHÉRENTE" : ""}` : "Non établis"],
    ["Santé transport (3 s)", age(ingress?.health_at, 3000) ? "Récente" : "Absente ou périmée"],
    ["SHAKE ordonné / RX", ingress ? `Acquis ${ingress.last_r} / annoncé ${ingress.high_r} · ${lossText(ingress)}${ingress.last_r !== ingress.high_r ? " · TROU RX" : " · curseur contigu"}${ingress.incident ? ` · incident serveur ${ingress.incident.reason}` : ""}` : "Aucun curseur acquis"],
    ["Calibration horloge", age(calibration?.at, 5000) && clockWidth <= 100 ? `Qualifiée · intervalle ${Math.ceil(clockWidth)} ms` : "Absente ou non qualifiée (5 s / 100 ms)"],
    ["Watchdog", age(privateView?.watchdog_last_tick, 2000) ? "Récent (≤ 2 s)" : "Absent ou périmé"],
    ["Firmware / allowlist", admin?.firmware_qualification ?
      admin.firmware_qualification.config_valid ? `${admin.firmware_qualification.allowlist?.length || 0} version(s) qualifiée(s) explicitement ; HELLO détecté ≠ qualification.` :
        "Configuration invalide : aucune qualification." :
      "Qualification indisponible : aucune version automatiquement autorisée."],
  ];
  const details = privateView?.readiness_details;
  const diagnostics = details?.participants || [];
  const participants = [...(duel?.participants || []),
    ...diagnostics.filter((p) => !duel?.participants.some((item) => item.hardware_id === p.hardware_id))];
  const members = participants.map((p) => {
    const diagnostic = diagnostics.find((item) => item.hardware_id === p.hardware_id);
    const device = admin.devices.find((d) => d.hardware_id === p.hardware_id);
    const assignment = admin.assignments.find((a) => a.active && a.revision === duel?.assignment_rev &&
      a.hardware_id === p.hardware_id);
    const reasons = [];
    if (!p.acknowledged) reasons.push("ACK ACTIVE manquant");
    if (!p.assignment_confirmed || device?.assignment_ack_rev !== duel?.assignment_rev) reasons.push("affectation non confirmée");
    if (!device || !age(Date.parse(device.last_seen_at), 15000)) reasons.push("présence absente/périmée");
    if (device && device.boot_id !== p.boot_id) reasons.push("Buddy rebooté");
    if (!assignment || assignment.team_id !== p.team_id || assignment.symbol !== p.symbol) reasons.push("affectation incohérente");
    if (!duel?.lanes.some((l) => l.team_id === p.team_id)) reasons.push("participant hors duel");
    return { ...p, position: assignment?.position, diagnostic,
      ...(diagnostic ? { assignment_confirmed: diagnostic.assignment_confirmed,
        acknowledged: diagnostic.activation_acknowledged } : {}),
      reasons: diagnostic ? diagnostic.blockers.map(readinessLabel) : reasons };
  });
  const spectators = (admin?.assignments || []).filter((a) => a.active &&
    !duel?.participants.some((p) => p.hardware_id === a.hardware_id));
  const targeting = !!duel && members.length === admin.assignments.filter((a) => a.active &&
    duel.lanes.some((l) => l.team_id === a.team_id)).length &&
    members.every((p) => duel.lanes.some((l) => l.team_id === p.team_id) &&
      admin.assignments.some((a) => a.active && a.revision === duel.assignment_rev &&
        a.hardware_id === p.hardware_id && a.team_id === p.team_id && a.symbol === p.symbol)) &&
    new Set(members.map((p) => p.hardware_id)).size === members.length;
  return { race, duel, active, pendingIdle, fixtures, health, members, spectators, targeting, details,
    acknowledged: members.filter((p) => p.acknowledged).length,
    remaining: active?.state === "RUNNING" ? Math.max(0, Math.min(90, Math.ceil((active.deadline_at - now) / 1000))) : null };
}

export function raceRecommendation(model) {
  const { race, active, pendingIdle, duel, fixtures } = model;
  const secondary = [["race-details", "Preuves & participants"], ["race-calendar-panel", "Calendrier & classement"]];
  if (!race?.private) return { target: "refresh", title: "Rétablir le snapshot championnat", description: "Projection privée indisponible : aucune commande de course." };
  if (active?.state === "RUNNING") return { panel: "race-details", title: "Surveiller le duel", description: "Progressions et échéance officielles ci-dessous. Le Control Center reste l'affichage public principal.", secondary };
  if (active) return active.state === "READY" && race.private.readiness === null ?
    { target: "race-start", title: "Lancer la course", description: "READY confirmé par le serveur. Le départ recontrôle les preuves et fixe les 90 secondes.", secondary } :
    { target: "race-start", title: "Attendre les confirmations", description: `${model.acknowledged}/${model.members.length} ACK ACTIVE · ${race.private.readiness || "verdict READY en attente"}${race.private.preparation_timed_out ? " · préparation > 30 s : vérifier ou annuler avec motif" : ""}.`, secondary };
  if (pendingIdle.length) return { target: "race-prepare", title: "Attendre les IDLE", description: `${pendingIdle.length} désactivation(s) non confirmée(s). Aucun duel suivant ne sera activé.`, secondary };
  if (race.championship_state === "FINISHED") return { panel: "race-calendar-panel", title: "Afficher le classement final", description: "Championnat terminé. Aucune route de transition FINAL n'est livrée ; ne pas inventer de suite.", secondary };
  const transport = race.private.prepare_transport;
  return { target: "race-prepare", title: duel ? "Préparer la rencontre suivante" : "Préparer le duel",
    description: transport ? `Transport non qualifié par le serveur : ${PREPARE_TRANSPORT[transport] || transport}${race.private.prepare_transport_detail ? ` — ${transportDetailText(race.private.prepare_transport_detail)}` : ""}. Voir l'état du transport dans « Actions du championnat ».` :
      `${fixtures.length} rencontre(s) à jouer. Sélection limitée au calendrier serveur ; une tentative annulée sera rejouée sous un nouvel identifiant.`, secondary };
}

// Server verdict (snapshot private.prepare_transport) mirrored from prepare() preconditions.
// Gateway race-loss counter split into the frozen historical baseline and new losses.
export function lossText(ingress) {
  const baseline = ingress.lost_baseline || 0;
  return `pertes Gateway ${ingress.lost} (historiques ${baseline}, nouvelles ${Math.max(0, ingress.lost - baseline)})`;
}

export const PREPARE_TRANSPORT = {
  NO_EPOCH: "aucune epoch Gateway enregistrée",
  LEASE_EXPIRED: "bail Bridge expiré côté serveur",
  TRANSPORT_UNHEALTHY: "santé transport absente, périmée (> 3 s) ou voie non qualifiée",
  RX_GAP: "rang SHAKE manquant",
  RX_PENDING: "événements SHAKE ordonnés en cours d'acquisition",
  CLOCK_INVALID: "horloge Gateway non qualifiée",
  WATCHDOG_UNAVAILABLE: "watchdog serveur absent",
};

// Precise server diagnostic behind the stable coarse code.
export const TRANSPORT_DETAILS = {
  NO_EPOCH: "aucune epoch Gateway",
  LEASE_EXPIRED: "bail expiré",
  HEALTH_MISSING: "aucune santé RACE_RX_STATUS reçue depuis l'epoch/réarmement",
  HEALTH_STALE: "santé périmée (> 3 s)",
  LANE_INCOMPATIBLE: "voie ordonnée non compatible",
  TRANSPORT_INCIDENT: "incident transport serveur sur cette epoch (nouvelle epoch Gateway requise)",
  RX_LOSS: "nouvelles pertes Gateway au-delà de la baseline",
  RX_GAP: "rang SHAKE manquant > 2 s",
  RX_PENDING: "rangs SHAKE annoncés non acquis",
  CLOCK_MISSING: "aucune calibration horloge acceptée",
  CLOCK_STALE: "calibration horloge > 5 s",
  CLOCK_WIDE: "intervalle horloge > 100 ms",
  WATCHDOG_UNAVAILABLE: "watchdog serveur absent",
  WINDOW_TOO_WIDE: "aller-retour sonde > budget",
  PROBE_MISSING: "aucune sonde en cours côté serveur",
  PROBE_MISMATCH: "réponse à une sonde remplacée",
  PROBE_REVERSED: "horloge serveur non monotone",
  GATEWAY_MS_REVERSED: "horloge Gateway non monotone",
};

export function transportDetailText(detail) {
  if (!detail || typeof detail !== "object" || typeof detail.code !== "string") return "";
  const label = TRANSPORT_DETAILS[detail.code] || detail.code;
  const facts = [];
  if (detail.code === "RX_LOSS") facts.push(`pertes ${detail.lost}, baseline ${detail.baseline}`);
  if (Number.isFinite(detail.last_r) && Number.isFinite(detail.high_r)) facts.push(`acquis ${detail.last_r}/${detail.high_r}`);
  if (Number.isFinite(detail.age_ms)) facts.push(`âge ${Math.round(detail.age_ms)} ms`);
  if (Number.isFinite(detail.width_ms)) facts.push(`largeur ${detail.width_ms} ms`);
  if (Number.isFinite(detail.window_ms)) facts.push(`fenêtre ${Math.round(detail.window_ms)}/${detail.budget_ms} ms`);
  if (detail.incident?.reason) facts.push(`incident ${detail.incident.reason}${detail.incident.r ? ` r=${detail.incident.r}` : ""}`);
  return `${detail.code} : ${label}${facts.length ? ` (${facts.join(", ")})` : ""}`;
}

const LEASE_HINTS = {
  BRIDGE_LEASE_CONFLICT: "bail tenu par une autre régie, ou expiré pendant un duel : fermer l'autre onglet/poste, ou terminer/annuler le duel. Le serveur est réinterrogé automatiquement (~15 s).",
  EPOCH_REUSE_FORBIDDEN: "epoch détenue par une autre instance de régie : fermer l'autre onglet/poste ; à défaut, redémarrer la Gateway hors duel.",
  CURSOR_CONFLICT: "curseur SHAKE incompatible : exporter le diagnostic, ne pas réinitialiser la session.",
  INVALID_EPOCH: "epoch ou jeton bridge refusé : se reconnecter en bridge.",
};

// Operator-facing transport state: ok / automatic recovery / manual action, never inferred from a send.
export function raceTransport({ attached, lease, prepareTransport, now = Date.now() }) {
  if (!attached) return { level: "manual", text: "Gateway non connectée à cette régie : connecter la Gateway (un seul onglet bridge)." };
  const wait = lease?.next > now ? ` · prochain essai dans ${Math.ceil((lease.next - now) / 1000)} s` : "";
  if (lease?.state === "blocked") {
    return { level: "manual", text: `Intervention requise (${lease.code}) : ${LEASE_HINTS[lease.code] || lease.message || "refus serveur définitif"}${wait}` };
  }
  if (lease?.state !== "connected") {
    return { level: "auto", text: `${lease?.state === "recovering" ? "Récupération automatique en cours" : "Établissement du bail en cours"}${lease?.code ? ` (${lease.code}${lease.attempts ? `, essai ${lease.attempts}` : ""})` : ""}${wait}. Aucune action métier rejouée.` };
  }
  if (prepareTransport) {
    return { level: "auto", text: `Bail établi, requalification serveur en cours : ${PREPARE_TRANSPORT[prepareTransport] || prepareTransport}${lease.healthError ? ` · dernier échec santé ${lease.healthError}` : ""}.` };
  }
  return { level: "ok", text: "Transport opérationnel : bail et santé confirmés par le serveur." };
}

export function racePrepareBlockers({ canMutate, phase, model, optionsCount, prepareTransport }) {
  const blockers = [];
  if (!canMutate) blockers.push("commande admin indisponible (connexion, snapshot périmé ou opération incertaine à reprendre)");
  if (phase !== "SEQUENCE") blockers.push("phase SEQUENCE requise");
  if (!model.race?.private) return [...blockers, "snapshot privé championnat absent"];
  if (model.active) blockers.push(`tentative ${model.active.state} en cours`);
  if (model.pendingIdle.length) blockers.push(`${model.pendingIdle.length} ACK IDLE manquant(s)`);
  if (model.race.championship_state === "FINISHED") blockers.push("championnat terminé");
  else if (!optionsCount) blockers.push("aucune rencontre à jouer");
  if (prepareTransport && !model.active) blockers.push(`transport : ${PREPARE_TRANSPORT[prepareTransport] || prepareTransport}`);
  return blockers;
}

export function raceCommand(admin, action, fixtureId) {
  const model = raceModel(admin, Date.now());
  const body = { session_id: admin.session_id, expected_phase_rev: admin.phase_rev, action };
  if (action === "open") return { path: "/api/quest/race/admin/championship", body };
  if (!model.race?.private) throw new Error("Snapshot privé championnat requis");
  Object.assign(body, { expected_championship_rev: model.race.snapshot_revision, expected_duel_rev: 0 });
  if (action === "prepare") {
    if (model.active || model.pendingIdle.length) throw new Error("Tentative active ou ACK IDLE manquants");
    const fixture = model.fixtures.find((f) => f.fixture_id === fixtureId);
    if (!fixture) throw new Error("Choisir une rencontre du calendrier serveur non homologuée");
    body.fixture_id = fixture.fixture_id;
    body.action = model.race.private.duels.some((d) => d.fixture_id === fixtureId) ? "replay" : "prepare";
  } else if (action === "reissue_idle") {
    if (model.active || !model.pendingIdle.length) throw new Error("Aucun IDLE manquant hors tentative active");
    body.action = action;
  } else {
    if (!model.active) throw new Error("Aucune tentative active");
    if (action === "start" && (model.active.state !== "READY" || model.race.private.readiness !== null)) {
      throw new Error("READY non confirmé par le serveur");
    }
    if (!["start", "cancel"].includes(action)) throw new Error("Action de course inconnue");
    body.duel_id = model.active.id;
    body.expected_duel_rev = model.active.rev;
  }
  return { path: "/api/quest/race/admin/duel", body };
}

export function wordClosureCommand(admin, reason, confirmed) {
  const reasonText = typeof reason === "string" ? reason.trim() : "";
  if (!admin || admin.phase !== "WORD" || admin.active !== true || admin.registration_open !== false ||
      admin.assignment_rev < 1 || !admin.started_at || admin.race || admin.word_closure) {
    throw new Error("Clôture indisponible : la session doit être active en phase WORD, avec affectations figées.");
  }
  if (reasonText.length < 8 || reasonText.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (confirmed !== true) throw new Error("Confirmer explicitement la clôture du Challenge 1");
  return { path: "/api/quest/race/admin/championship", body: {
    session_id: admin.session_id,
    expected_phase_rev: admin.phase_rev,
    action: "close_word",
    reason: reasonText,
    confirmed: true,
  } };
}

export const START_CHAPTERS = {
  CHALLENGE_1: { title: "Challenge 1 : Le mot secret", button: "Démarrer le Challenge 1",
    effects: ["Parcours normal : bille, indices puis validation du mot.", "Le championnat suivra après le Challenge 1."] },
  CHALLENGE_2: { title: "Challenge 2 : La Course des Traîneaux", button: "Accéder au championnat",
    effects: ["Challenge 1 ignoré.", "Aucun mot validé.", "Bonus initiaux à zéro.", "Trois équipes minimum."] },
  FINAL: { title: "Chapitre 3 : Illumine Noël", button: "Préparer le final",
    effects: ["Challenge 1 ignoré.", "Championnat ignoré.", "Aucun podium ni classement fictif.", "Final possible dès quatre Buddies réellement affectés."] },
};
export const SKIPPED_LABELS = { CHALLENGE_1: "Challenge 1", CHALLENGE_2: "Championnat" };

// Availability is derived only from the private server snapshot; the server stays authoritative.
export function startChapterModel(admin) {
  const chosen = admin?.start_chapter || null;
  const retainedDevices = (admin?.devices || []).filter((device) => device.enrolled && device.retained);
  const current = (device) => (admin?.assignments || []).some((item) => item.active &&
    item.hardware_id === device.hardware_id && item.revision === admin.assignment_rev);
  const confirmedCount = retainedDevices.filter((device) => admin.assignment_rev > 0 &&
    device.assignment_ack_rev === admin.assignment_rev).length;
  const visible = !!admin && admin.phase === "ASSIGNMENT" && admin.assignment_rev > 0 && !chosen;
  let common = "";
  if (!admin) common = "Snapshot privé indisponible.";
  else if (chosen) common = "Chapitre de départ déjà figé par le serveur.";
  else if (admin.phase !== "ASSIGNMENT" || admin.active === false) common = "Session hors phase d’affectation.";
  else if (admin.registration_open === true) common = "Inscriptions encore ouvertes.";
  else if (!(admin.assignment_rev > 0)) common = "Affectations non figées.";
  else if (!retainedDevices.length) common = "Aucun Buddy retenu.";
  else if (confirmedCount !== retainedDevices.length) {
    common = `ACK d’affectation incomplets : ${confirmedCount}/${retainedDevices.length}.`;
  }
  const teams = admin?.teams || [];
  const assigned = retainedDevices.filter(current).length;
  const options = {
    CHALLENGE_1: { available: !common, reason: common },
    CHALLENGE_2: { available: !common && teams.length >= 3, reason: common ||
      (teams.length < 3 ? `Trois équipes minimum : ${teams.length} équipe(s) figée(s) avec ${retainedDevices.length} Buddies (15 Buddies requis avec le répartiteur actuel).` : "") },
    FINAL: { available: !common && assigned >= 4 && assigned === retainedDevices.length, reason: common ||
      (assigned < 4 ? `Quatre Buddies réellement affectés minimum : ${assigned}.` :
        assigned !== retainedDevices.length ? `Affectation courante absente pour ${retainedDevices.length - assigned} Buddy(s) retenu(s).` : "") },
  };
  return { visible, chosen, skipped: Array.isArray(admin?.skipped_chapters) ? admin.skipped_chapters : [],
    options, retained: retainedDevices.length, confirmed: confirmedCount, assigned, teams: teams.length };
}

export function startChapterCommand(admin, chapter, reason, confirmed) {
  const model = startChapterModel(admin);
  const option = model.options[chapter];
  if (!option) throw new Error("Chapitre de départ inconnu");
  if (!model.visible || !option.available) throw new Error(`Départ indisponible : ${option.reason || "état serveur incompatible"}`);
  if (chapter === "CHALLENGE_1") return { path: "/api/quest/admin/transition", body: {
    session_id: admin.session_id, expected_phase_rev: admin.phase_rev, action: "start_game",
  } };
  const reasonText = typeof reason === "string" ? reason.trim() : "";
  if (reasonText.length < 8 || reasonText.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (confirmed !== true) throw new Error("Confirmer explicitement le départ direct");
  const body = { session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
    action: chapter === "FINAL" ? "begin_final_direct" : "enter_championship", reason: reasonText, confirmed: true };
  return { path: chapter === "FINAL" ? "/api/quest/final/admin/command" : "/api/quest/race/admin/championship", body };
}

const operationKey = (url) => `quest.race.operation.v1:${url}`;
export function saveRaceOperation(storage, url, operation) {
  if (!storage) throw new Error("Stockage de reprise indisponible : commande de course non envoyée");
  storage.setItem(operationKey(url), JSON.stringify(operation));
}
export function loadRaceOperation(storage, url) {
  const value = storage?.getItem(operationKey(url));
  if (!value) return null;
  const operation = JSON.parse(value);
  if (!["/api/quest/race/admin/championship", "/api/quest/race/admin/duel", "/api/quest/race/admin/firmware",
    "/api/quest/race/admin/firmware-catalog", "/api/quest/final/admin/command"].includes(operation.path) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operation.key) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operation.body?.session_id)) {
    throw new Error("Intention de reprise invalide : aucune commande envoyée");
  }
  const body = operation.body;
  if (operation.path === "/api/quest/final/admin/command") {
    const schemas = {
      begin_final: ["session_id", "expected_phase_rev", "action"],
      begin_final_direct: ["session_id", "expected_phase_rev", "action", "reason", "confirmed"],
      advance_stage: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
      force_stage: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "stage", "reason", "confirmed"],
      resolve_missing: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "hardware_ids", "reason", "confirmed"],
      replay_cc_effect: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
      reemit_final_orient: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
      send_final_go: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "reason", "confirmed"],
      reemit_final_go: ["session_id", "expected_phase_rev", "expected_final_rev", "action"],
      final_tree: ["session_id", "expected_phase_rev", "expected_final_rev", "action", "reason", "confirmed"],
    };
    const keys = schemas[body.action];
    if (!keys || Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key)) ||
        keys.filter((key) => key.startsWith("expected_")).some((key) =>
          !Number.isInteger(body[key]) || body[key] < 0 || body[key] > 0x7fffffff) ||
        (!["begin_final", "begin_final_direct"].includes(body.action) && body.expected_final_rev < 1) ||
        (["begin_final_direct", "force_stage", "resolve_missing", "send_final_go", "final_tree"].includes(body.action) &&
          (body.confirmed !== true || typeof body.reason !== "string" ||
            body.reason.trim().length < 8 || body.reason.length > 240)) ||
        (body.action === "force_stage" && !["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"].includes(body.stage)) ||
        (body.action === "resolve_missing" && (!Array.isArray(body.hardware_ids) || !body.hardware_ids.length ||
          new Set(body.hardware_ids).size !== body.hardware_ids.length ||
          body.hardware_ids.some((id) => !/^[0-9a-f]{16}$/.test(id))))) {
      throw new Error("Corps de reprise FINAL invalide : aucune commande envoyée");
    }
    return operation;
  }
  const catalog = operation.path.endsWith("/firmware-catalog");
  const firmware = catalog || operation.path.endsWith("/firmware");
  const opening = operation.path.endsWith("/championship");
  const closingWord = opening && ["close_word", "enter_championship"].includes(body.action);
  const fixture = ["prepare", "replay"].includes(body.action);
  const reissue = body.action === "reissue_idle";
  const keys = firmware ? ["session_id", "expected_phase_rev", "expected_championship_rev", "expected_duel_rev",
    "duel_id", ...(catalog ? ["profile", "replace_existing"] : []), "allowlist", "reason", "confirmed"] : opening ?
    ["session_id", "expected_phase_rev", "action", ...(closingWord ? ["reason", "confirmed"] : [])] :
    ["session_id", "expected_phase_rev", "expected_championship_rev", "expected_duel_rev", "action",
      ...(fixture ? ["fixture_id"] : reissue ? [] : ["duel_id"]),
      ...(body.action === "cancel" || reissue ? ["reason", "confirmed"] : [])];
  if (Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key)) ||
      (!firmware && !(opening ? ["open", "close_word", "enter_championship"].includes(body.action) :
        ["prepare", "replay", "start", "cancel", "reissue_idle"].includes(body.action))) ||
      keys.filter((key) => key.startsWith("expected_")).some((key) =>
        !Number.isInteger(body[key]) || body[key] < 0 || body[key] > 0x7fffffff) ||
      ((fixture || reissue) && body.expected_duel_rev !== 0) || (fixture && typeof body.fixture_id !== "string") ||
      (!firmware && !opening && !fixture && !reissue && typeof body.duel_id !== "string") ||
      (firmware && (!firmwareAllowlistValid(body.allowlist) ||
        body.reason !== body.reason?.trim() ||
        (body.duel_id !== null && !/^[0-9a-f]{16}$/.test(body.duel_id)) ||
        (body.duel_id === null && body.expected_duel_rev !== 0) ||
        (catalog && (!Object.hasOwn(FIRMWARE_PROFILES, body.profile) || typeof body.replace_existing !== "boolean")))) ||
      ((firmware || closingWord || body.action === "cancel" || reissue) &&
        (body.confirmed !== true || typeof body.reason !== "string" ||
        body.reason.trim().length < 8 || body.reason.length > 240))) {
    throw new Error("Corps de reprise invalide : aucune commande envoyée");
  }
  return operation;
}
export function clearRaceOperation(storage, url) {
  storage?.removeItem(operationKey(url));
}
