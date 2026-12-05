const stages = ["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"];
const timedStages = new Set(["PODIUM", "REVEAL", "COUNTDOWN"]);

function finalError(message, name = "FinalSnapshotInvalid") {
  const error = new Error(message);
  error.name = name;
  return error;
}

export function finalProjection(value) {
  if (value?.session?.phase !== "FINAL") return null;
  const final = value.final;
  const timestamp = (item) => typeof item === "string" && Number.isFinite(Date.parse(item));
  const integer = (item, min, max) => Number.isSafeInteger(item) && item >= min && item <= max;
  if (typeof value.session.session_id !== "string" || !value.session.session_id ||
      !integer(value.session.phase_rev, 0, 0x7fffffff) || !final || typeof final !== "object" ||
      !stages.includes(final.stage) || !integer(final.final_rev, 1, 0x7fffffff) ||
      !integer(final.cc_replay_rev, 0, 0x7fffffff) ||
      !integer(final.expected, 0, 70) || !integer(final.validated, 0, final.expected) ||
      !integer(final.resolved_count, 0, final.expected - final.validated) ||
      !integer(final.bulbs, 0, 70) ||
      !timestamp(final.stage_started_at) || !timestamp(final.server_now) ||
      (final.climax_started_at !== undefined && final.climax_started_at !== null &&
        (!timestamp(final.climax_started_at) || !["PHOTO", "TREE"].includes(final.stage))) ||
      (timedStages.has(final.stage)
        ? !timestamp(final.deadline_at) || Date.parse(final.deadline_at) <= Date.parse(final.stage_started_at)
        : final.deadline_at !== null) ||
      (["COUNTDOWN", "PHOTO"].includes(final.stage) &&
        final.validated + final.resolved_count !== final.expected)) {
    throw finalError("Final indisponible : projection publique incomplète ou incohérente.");
  }
  return final;
}

export function createFinalPresentation() {
  let previous;
  let continuous = false;
  return {
    breakContinuity() { continuous = false; },
    accept(value, now, { visible = true, connected = true } = {}) {
      const final = finalProjection(value);
      const session = value?.session;
      const sessionId = session?.session_id;
      const sameSession = Boolean(sessionId && previous?.sessionId === sessionId);
      const old = sameSession ? previous.final : null;
      const phaseRev = session?.phase_rev;
      let stale = sameSession && Number.isSafeInteger(previous.phaseRev) &&
        Number.isSafeInteger(phaseRev) && phaseRev < previous.phaseRev;
      if (sameSession && old && !final) {
        stale ||= !Number.isSafeInteger(phaseRev) || phaseRev <= previous.phaseRev ||
          ["REGISTRATION", "ASSIGNMENT", "STARTED", "WORD", "SEQUENCE"].includes(session?.phase);
      }
      if (old && final) {
        const sameRevision = final.final_rev === old.final_rev;
        stale ||= final.final_rev < old.final_rev ||
          stages.indexOf(final.stage) < stages.indexOf(old.stage) ||
          (sameRevision && (final.stage !== old.stage ||
            final.stage_started_at !== old.stage_started_at || final.deadline_at !== old.deadline_at)) ||
          (!sameRevision && final.stage === old.stage) ||
          final.expected !== old.expected || final.validated < old.validated ||
          final.resolved_count < old.resolved_count || final.bulbs < old.bulbs ||
          (old.climax_started_at != null && final.climax_started_at !== old.climax_started_at) ||
          final.cc_replay_rev < old.cc_replay_rev ||
          Date.parse(final.server_now) < Date.parse(old.server_now);
      }
      if (stale) {
        continuous = false;
        throw finalError("Synchronisation du final : snapshot périmé ou incohérent écarté.", "FinalSnapshotStale");
      }

      const healthy = sameSession && continuous && now >= previous.receivedAt &&
        now - previous.receivedAt <= 12000 && visible && connected;
      const sameClock = old && final && old.server_now === final.server_now;
      const clockAt = sameClock ? previous.clockAt : now;
      const stageChanged = Boolean(old && final && old.final_rev !== final.final_rev);
      const age = final ? Math.max(0, Date.parse(final.server_now) - Date.parse(final.stage_started_at)) : 0;
      const climax = healthy && stageChanged && old.stage === "COUNTDOWN" &&
        final.stage === "PHOTO" && age <= 3000;
      const replay = healthy && old && final && !stageChanged &&
        final.cc_replay_rev > old.cc_replay_rev;
      previous = {
        sessionId, phaseRev, final: final ? { ...final } : null,
        receivedAt: now, clockAt,
      };
      continuous = visible && connected;
      return { final, sessionId, clockAt, healthy, stageChanged, sessionChanged: !sameSession, climax, replay };
    },
  };
}

export function finalMoment(final, receivedAt, now) {
  const elapsed = Math.max(0, Date.parse(final.server_now) - Date.parse(final.stage_started_at) +
    Math.max(0, now - receivedAt));
  const duration = final.deadline_at === null ? null :
    Date.parse(final.deadline_at) - Date.parse(final.stage_started_at);
  const remaining = duration === null ? null : Math.max(0, duration - elapsed);
  const fraction = duration === null ? 0 : Math.min(1, elapsed / duration);
  let message = 0;
  let countdown = null;
  if (final.stage === "REVEAL") message = fraction >= 0.5 ? 1 : 0;
  if (final.stage === "COUNTDOWN") {
    const countdownWindow = Math.min(3000, duration * 0.6);
    const narrativeWindow = duration - countdownWindow;
    message = elapsed >= narrativeWindow / 2 ? 1 : 0;
    if (remaining > 0 && remaining <= countdownWindow) {
      countdown = Math.min(3, Math.ceil(3 * remaining / countdownWindow));
    } else if (remaining === 0) {
      countdown = 0;
    }
  }
  return { elapsed, duration, remaining, fraction, message, countdown };
}

export function finalVisualTarget(final) {
  const completed = final.validated + final.resolved_count === final.expected;
  return completed && ["COUNTDOWN", "PHOTO", "TREE"].includes(final.stage) ? 70 : final.bulbs;
}

export function finalGarlandLevel(final, visualB) {
  const completing = finalVisualTarget(final) === 70 && final.stage !== "ORIENTATION";
  return [1, 2, 3].filter((level) =>
    visualB >= Math.floor(70 * level / 4) &&
    (completing || final.validated * 4 >= final.expected * level)).length;
}
