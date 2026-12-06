const quest = require("./quest_domain.js");
const fail = (status, code, detail) => { throw new quest.QuestError(status, code, detail); };
const hex = (value) => typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
const uint = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const copy = (value) => JSON.parse(JSON.stringify(value));

function schedule(teamIds) {
  const ids = teamIds.slice().sort();
  if (ids.length < 3) fail(422, "INSUFFICIENT_TEAMS");
  if (ids.length > 10 || new Set(ids).size !== ids.length) fail(422, "INVALID_TEAMS");
  return ids.map((id, i) => ({
    ordinal: i + 1, team_a: id, team_b: ids[(i + 1) % ids.length],
  }));
}

function sequence(symbols, random) {
  if (symbols.length < 4 || symbols.length > 7 || new Set(symbols).size !== symbols.length ||
      symbols.some((s) => !Number.isInteger(s) || s < 1 || s > 7)) fail(422, "INVALID_SYMBOLS");
  for (let attempt = 0; attempt < 10000; attempt++) {
    const candidate = Array.from({ length: 10 }, () => {
      const sample = random();
      if (!Number.isFinite(sample) || sample < 0 || sample >= 1) fail(500, "INVALID_RANDOM");
      return symbols[Math.floor(sample * symbols.length)];
    });
    if (new Set(candidate).size === symbols.length &&
        candidate.every((s, i) => i === 0 || s !== candidate[i - 1])) return candidate;
  }
  fail(503, "SEQUENCE_GENERATION_EXHAUSTED");
}

function validateShake(frame) {
  if (!quest.exactKeys(frame, ["v", "t", "s", "d", "h", "b", "q", "n"]) ||
      frame.v !== 2 || frame.t !== "SHAKE" || !quest.isUuid(frame.s) ||
      ![frame.d, frame.h, frame.b].every(hex) || !uint(frame.q, 0xffffffff) || frame.q === 0 ||
      !uint(frame.n, 0x7fffffff) || frame.n === 0) fail(422, "INVALID_EVENT");
  return frame;
}

function validateEnvelope(line) {
  if (!quest.exactKeys(line, ["v", "t", "source", "duplicate", "gb", "r", "ms", "frame"]) ||
      line.v !== 2 || line.t !== "RADIO_RX" || typeof line.source !== "string" ||
      !/^[0-9a-f]{12}$/.test(line.source) ||
      typeof line.duplicate !== "boolean" || !hex(line.gb) ||
      !uint(line.r, 0xffffffff) || line.r === 0 || !uint(line.ms, 0xffffffff)) {
    fail(422, "INVALID_EVENT");
  }
  validateShake(line.frame);
  return line;
}

function activationFrame(duel, participant, on) {
  return {
    v: 2, t: "RACE_SET", id: participant.command_id, s: duel.session_id,
    to: participant.hardware_id, rev: duel.assignment_rev, d: duel.id, n: participant.n, on,
  };
}

function finish(duel, now, reason, valid) {
  if (duel.state === "FINISHED") return duel;
  const result = copy(duel);
  result.state = "FINISHED";
  result.valid = valid;
  result.reason = reason;
  result.finished_at = now;
  result.result_revision = (duel.result_revision || 0) + 1;
  result.winner = null;
  if (valid) {
    const [a, b] = result.lanes;
    result.winner = a.progress === b.progress ? null :
      (a.progress > b.progress ? a.team_id : b.team_id);
  }
  return result;
}

function expire(duel, now) {
  return duel.state === "RUNNING" && now >= duel.deadline_at ?
    finish(duel, duel.deadline_at, "TIMEOUT", true) : duel;
}

// Context bounds are computed by the server adapter from a persisted clock probe.
function progress(duel, frame, context) {
  validateShake(frame);
  const state = expire(duel, context.now);
  const ignored = (disposition) => ({ duel: state, disposition, before: null, after: null });
  if (state.state !== "RUNNING") return ignored("NOT_RUNNING");
  if (frame.s !== state.session_id || frame.d !== state.id) return ignored("OUTSIDE_DUEL");
  const participant = state.participants.find((p) => p.hardware_id === frame.h);
  if (!participant) return ignored("SPECTATOR");
  if (participant.boot_id !== frame.b) {
    return { ...ignored("BOOT_CHANGED"),
      duel: finish(state, context.now, "PARTICIPANT_REBOOT", false) };
  }
  if (participant.n !== frame.n || !participant.acknowledged ||
      !participant.assignment_confirmed) return ignored("STALE_ACTIVATION");
  if (!context.clock_valid) {
    return { ...ignored("CLOCK_INVALID"), duel: finish(state, context.now, "CLOCK_INVALID", false) };
  }
  const { lower, upper, ms, now } = context;
  if (upper < state.started_at) return ignored("EARLY");
  if (lower < state.started_at) return ignored("AMBIGUOUS");
  if (lower > now || upper >= state.deadline_at) return ignored("AMBIGUOUS");
  if (now - upper > 1500) return ignored("STALE");
  if (now - lower > 1500) return ignored("AMBIGUOUS");
  const lane = state.lanes.find((l) => l.team_id === participant.team_id);
  if (!lane || lane.progress >= 10) return ignored("COMPLETE");
  const last = state.last_gesture[`${frame.h}:${frame.b}`];
  if (last !== undefined && ms - last < 450) return ignored("DEBOUNCED");
  if (ms < lane.freeze_until_ms) return ignored("FROZEN");
  if (ms < lane.next_eligible_ms) return ignored("TOO_EARLY");
  const next = copy(state);
  const target = next.lanes.find((l) => l.team_id === participant.team_id);
  const before = target.progress;
  next.last_gesture[`${frame.h}:${frame.b}`] = ms;
  let disposition;
  if (target.sequence[target.progress] === participant.symbol) {
    target.progress++;
    target.next_eligible_ms = ms + 300;
    disposition = "ADVANCED";
  } else {
    target.freeze_until_ms = ms + 1000;
    target.next_eligible_ms = ms + 1000;
    disposition = "WRONG_FROZEN";
  }
  return {
    duel: target.progress === 10 ? finish(next, now, "TEN", true) : next,
    disposition, before, after: target.progress,
  };
}

function standings(bonuses, duels) {
  const rows = bonuses.map((b) => ({
    team_id: b.team_id, bonus: b.bonus, played: 0, wins: 0, draws: 0, losses: 0,
    duel_points: 0, progress_sum: 0, total: b.bonus,
  }));
  for (const duel of duels.filter((d) => d.state === "FINISHED" && d.valid)) {
    for (const lane of duel.lanes) {
      const row = rows.find((r) => r.team_id === lane.team_id);
      row.played++;
      row.progress_sum += lane.progress;
      if (!duel.winner) { row.draws++; row.duel_points++; }
      else if (duel.winner === row.team_id) { row.wins++; row.duel_points += 3; }
      else row.losses++;
      row.total = row.bonus + row.duel_points;
    }
  }
  rows.sort((a, b) => b.total - a.total || b.duel_points - a.duel_points ||
    b.progress_sum - a.progress_sum || (a.team_id < b.team_id ? -1 : a.team_id > b.team_id ? 1 : 0));
  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}

function publicDuel(duel, now, gatewayMs) {
  if (!duel) return null;
  const started = duel.started_at !== null;
  return {
    id: duel.id, state: duel.state, rev: duel.rev, valid: duel.valid,
    reason: duel.reason, winner: duel.winner, result_revision: duel.result_revision,
    started_at: started ? new Date(duel.started_at).toISOString() : null,
    deadline_at: started ? new Date(duel.deadline_at).toISOString() : null,
    lanes: duel.lanes.map((l) => ({
      team_id: l.team_id, progress: l.progress,
      last_wrong_answer_ms: l.freeze_until_ms > 0 ? l.freeze_until_ms - 1000 : null,
      revealed: l.sequence.map((s, i) => started &&
        i < Math.min(10, 4 + Math.max(0, l.progress - 3)) ? s : null),
      expected_index: started && l.progress < 10 ? l.progress + 1 : null,
      freeze_remaining_ms: duel.state === "RUNNING" && gatewayMs !== null ?
        Math.max(0, Math.min(1000, l.freeze_until_ms - gatewayMs)) : 0,
    })),
  };
}

// Exclusive ownership of a Gateway epoch. Transport qualification keeps its own
// 3 s health freshness, so a longer lease never relaxes duel readiness.
const LEASE_TTL_MS = 30000;

// existing: ingress of (session, input.gb) or null; current: ingress of championship.gb or null.
function epochDecision({ existing, current, currentGb, activeDuel, otherLeaseValid = false, input, now }) {
  if (otherLeaseValid || (currentGb !== input.gb && current && current.lease_until > now)) {
    fail(409, "BRIDGE_LEASE_CONFLICT");
  }
  const sameInstance = !!existing && existing.owner === input.owner &&
    existing.instance_id === input.instance_id;
  if (sameInstance && existing.lease_until > now) {
    if (input.last_r < existing.last_r) fail(409, "CURSOR_CONFLICT");
    return "resume";
  }
  // Only the expired current epoch of the very same owner/instance/Gateway boot,
  // between duels, may be re-armed; every other expired epoch stays retired.
  if (sameInstance && !activeDuel && currentGb === input.gb) {
    if (input.last_r < existing.last_r) fail(409, "CURSOR_CONFLICT");
    return "rearm";
  }
  if (activeDuel || (currentGb && current && current.lease_until > now)) fail(409, "BRIDGE_LEASE_CONFLICT");
  if (existing) fail(409, "EPOCH_REUSE_FORBIDDEN");
  return "create";
}

module.exports = {
  fail, hex, uint, copy, schedule, sequence, validateShake, validateEnvelope,
  activationFrame, finish, expire, progress, standings, publicDuel,
  LEASE_TTL_MS, epochDecision,
};
