const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HARDWARE_RE = /^[0-9a-f]{16}$/;
const DIRECTIONS = ["UP", "DOWN", "LEFT", "RIGHT"];
const TEAM_IDENTITIES = [
  { team_id: "T01", color: "FF0000", name: "Rouge", team_shape: "circle" },
  { team_id: "T02", color: "FF3200", name: "Orange", team_shape: "square" },
  { team_id: "T03", color: "FF9600", name: "Jaune", team_shape: "diamond" },
  { team_id: "T04", color: "00FF00", name: "Verte", team_shape: "circle" },
  { team_id: "T05", color: "00FFFF", name: "Turquoise", team_shape: "square" },
  { team_id: "T06", color: "0000FF", name: "Bleue", team_shape: "diamond" },
  { team_id: "T07", color: "C000FF", name: "Violette", team_shape: "circle" },
  { team_id: "T08", color: "FF006F", name: "Rose", team_shape: "square" },
  { team_id: "T09", color: "00B060", name: "Émeraude", team_shape: "diamond" },
  { team_id: "T10", color: "8E8E93", name: "Grise", team_shape: "circle" },
];
const COLORS = TEAM_IDENTITIES.map((team) => team.color);
const COLOR_NAMES = {};
TEAM_IDENTITIES.forEach((team) => { COLOR_NAMES[team.color] = team.name; });
const WORDS = {
  4: ["NOEL", "ANGE", "JOIE", "LUGE", "HOUX", "FEES", "VOEU", "DOUX", "FEUX", "OURS"],
  5: ["SAPIN", "NEIGE", "HIVER", "LUTIN", "BOULE", "RUBAN", "RENNE", "GIVRE", "JOUET", "LUEUR"],
  6: ["FLOCON", "CADEAU", "ETOILE", "GRELOT", "BOUGIE", "RENARD", "ORANGE", "BONNET", "SAISON", "SAPINS"],
  7: ["LUMIERE", "BOUGIES", "ETOILES", "CADEAUX", "CHALEUR", "CLOCHES", "GRELOTS", "BONNETS", "FLOCONS", "SANTONS"],
};

class QuestError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(" ") === keys.slice().sort().join(" ");
}

function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

function validateFrame(frame) {
  if (!frame || frame.v !== 1 || typeof frame.t !== "string") {
    throw new QuestError(422, "INVALID_EVENT");
  }

  const schemas = {
    HELLO: "v t s h b q fw",
    PRESENCE: "v t s h b q",
    ASSIGN_ACK: "v t s h b q rev",
    GAME_START_ACK: "v t s h b q rev",
    CELEBRATE_ACK: "v t s h b q rev id",
    ORIENTATION_LOCKED: "v t s h b q rev final_rev",
    SYNC_REQUEST: "v t s h b q rev",
    SESSION_END_ACK: "v t s h b q id",
  };
  const fields = schemas[frame.t];
  if (!fields || !exactKeys(frame, fields.split(" "))) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if (!isUuid(frame.s) || !HARDWARE_RE.test(frame.h) || !HARDWARE_RE.test(frame.b) ||
      !Number.isInteger(frame.q) || frame.q < 1 || frame.q > 0xffffffff) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if ((frame.t === "ASSIGN_ACK" || frame.t === "GAME_START_ACK") &&
      (!Number.isInteger(frame.rev) || frame.rev < 1 || frame.rev > 0x7fffffff)) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if (frame.t === "CELEBRATE_ACK" &&
      (!Number.isInteger(frame.rev) || frame.rev < 1 || frame.rev > 0x7fffffff ||
       !isUuid(frame.id))) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if (frame.t === "ORIENTATION_LOCKED" &&
      (!Number.isInteger(frame.rev) || frame.rev < 1 || frame.rev > 0x7fffffff ||
       !Number.isInteger(frame.final_rev) || frame.final_rev < 1 || frame.final_rev > 0x7fffffff)) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if (frame.t === "SYNC_REQUEST" &&
      (!Number.isInteger(frame.rev) || frame.rev < 0 || frame.rev > 0x7fffffff)) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if (frame.t === "HELLO" &&
      (typeof frame.fw !== "string" || frame.fw.length < 1 || frame.fw.length > 32)) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  if (frame.t === "SESSION_END_ACK" && !isUuid(frame.id)) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  return frame;
}

function participantCount(count) {
  if (!Number.isInteger(count) || count < 4 || count > 70) {
    throw new QuestError(422, "UNSUPPORTED_PARTICIPANT_COUNT");
  }
}

function helloAccepted(phase, registrationOpen, enrolled) {
  return enrolled || (phase === "REGISTRATION" && registrationOpen);
}

function assignmentAckAccepted(frame, state) {
  return state.enrolled && state.retained && state.hasAssignment &&
    ["ASSIGNMENT", "STARTED", "WORD", "SEQUENCE", "FINAL"].includes(state.phase) && frame.rev === state.assignmentRev;
}

function gameStartAckAccepted(frame, state) {
  return state.enrolled && state.retained && ["STARTED", "WORD"].includes(state.phase) &&
    frame.rev === state.assignmentRev && state.assignmentAckRev === frame.rev;
}

function assignmentsReady(total, acknowledged) {
  return total > 0 && total === acknowledged;
}

function finalBulbs(validated, expected) {
  if (!Number.isInteger(validated) || validated < 0 || !Number.isInteger(expected) || expected < 0) {
    throw new QuestError(422, "INVALID_FINAL_PROGRESS");
  }
  return expected === 0 ? 0 : Math.min(70, Math.floor(70 * validated / expected));
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hash32(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function makeAssignmentPlan(sessionUuid, hardwareIds) {
  if (!isUuid(sessionUuid) || !Array.isArray(hardwareIds)) {
    throw new QuestError(400, "BAD_REQUEST");
  }
  const ids = hardwareIds.slice().sort();
  if (new Set(ids).size !== ids.length || ids.some((id) => !HARDWARE_RE.test(id))) {
    throw new QuestError(422, "INVALID_EVENT");
  }
  participantCount(ids.length);

  const teamCount = ids.length <= 7 ? 1 : Math.ceil(ids.length / 7);
  const baseSize = Math.floor(ids.length / teamCount);
  const remainder = ids.length % teamCount;
  const teams = [];
  const assignments = [];
  let cursor = 0;

  for (let teamIndex = 0; teamIndex < teamCount; teamIndex += 1) {
    const size = baseSize + (teamIndex < remainder ? 1 : 0);
    const teamId = `T${String(teamIndex + 1).padStart(2, "0")}`;
    const members = ids.slice(cursor, cursor + size);
    cursor += size;
    const candidates = WORDS[size].slice().sort((a, b) =>
      hash32(`${sessionUuid}:${teamId}:${a}`) - hash32(`${sessionUuid}:${teamId}:${b}`) ||
      a.localeCompare(b));
    const usedWords = new Set(teams.filter((team) => team.size === size).map((team) => team.word));
    const word = candidates.find((candidate) => !usedWords.has(candidate));
    if (!word) {
      throw new QuestError(422, "WORD_BANK_EXHAUSTED");
    }

    const team = {
      team_id: teamId,
      color: COLORS[teamIndex],
      size,
      word,
      members: [],
    };
    for (let position = 1; position <= size; position += 1) {
      const hardwareId = members[position - 1];
      const assignment = {
        hardware_id: hardwareId,
        team_id: teamId,
        position,
        size,
        color: team.color,
        letter: word[position - 1],
        symbol: position,
        direction: DIRECTIONS[(teamIndex + position - 1) % DIRECTIONS.length],
      };
      team.members.push(hardwareId);
      assignments.push(assignment);
    }
    teams.push(team);
  }

  return { teams, assignments };
}

function makeHelloAck(frame, accepted, id) {
  return {
    v: 1, t: "HELLO_ACK", id, s: frame.s, to: frame.h,
    b: frame.b, q: frame.q, accepted,
  };
}

function makeAssignmentFrame(sessionUuid, revision, assignment, commandId) {
  return {
    v: 1, t: "ASSIGN", id: commandId, s: sessionUuid, to: assignment.hardware_id,
    rev: revision, team: assignment.team_id, pos: assignment.position, size: assignment.size,
    color: assignment.color, letter: assignment.letter, symbol: assignment.symbol,
    dir: assignment.direction,
  };
}

function makeGameStartFrame(sessionUuid, revision, commandId) {
  return { v: 1, t: "GAME_START", id: commandId, s: sessionUuid, to: "*", rev: revision };
}

function colorName(color) {
  const identity = TEAM_IDENTITIES.find((team) => team.color === color);
  return identity ? identity.name : null;
}

function teamShape(teamId) {
  const identity = TEAM_IDENTITIES.find((team) => team.team_id === teamId);
  return identity ? identity.team_shape : null;
}

function rankTeams(teams) {
  const validated = teams.filter((team) => team.word_validated && team.word_completed_at)
    .slice().sort((left, right) => {
      const timeDifference = Date.parse(left.word_completed_at) - Date.parse(right.word_completed_at);
      if (Number.isFinite(timeDifference) && timeDifference !== 0) return timeDifference;
      return left.team_id < right.team_id ? -1 : left.team_id > right.team_id ? 1 : 0;
    });
  return new Map(validated.map((team, index) => [team.team_id, index + 1]));
}

function challengeOneResults(teams) {
  const ranks = rankTeams(teams);
  return teams.map((team) => {
    const rank = ranks.get(team.team_id) || null;
    return {
      team_id: team.team_id,
      word_validated: !!team.word_validated,
      word_completed_at: team.word_completed_at || "",
      rank,
      bonus: rank === 1 ? 2 : rank === 2 || rank === 3 ? 1 : 0,
    };
  });
}

function makeCelebrateFrame(sessionUuid, revision, hardwareId, color, commandId) {
  return {
    v: 1, t: "CELEBRATE", id: commandId, s: sessionUuid,
    to: hardwareId, rev: revision, color, duration_ms: 5000,
  };
}

function makeEventAck(frame, accepted) {
  return {
    v: 1, t: "EVENT_ACK", s: frame.s, h: frame.h, b: frame.b,
    q: frame.q, accepted,
  };
}

function syncState(session, frame, commandId) {
  let phase = "REGISTRATION";
  let mode = "WAIT";
  if (session.phase === "ASSIGNMENT") {
    phase = "ASSIGNMENT";
  } else if (session.phase === "WORD" && session.word_validated) {
    phase = "WORD";
  } else if (session.phase === "SEQUENCE") {
    phase = "SEQUENCE";
  } else if (["STARTED", "WORD"].includes(session.phase)) {
    phase = "STARTED";
    mode = "BALL";
  }
  const rev = session.assignment_rev;
  return {
    v: 1, t: "SYNC_STATE", id: commandId, s: session.session_uuid,
    to: frame.h, rev, phase, mode,
  };
}

function eventKey(frame) {
  return `${frame.s}:${frame.h}:${frame.b}:${frame.q}`;
}

module.exports = {
  TEAM_IDENTITIES,
  teamShape,
  COLORS,
  COLOR_NAMES,
  DIRECTIONS,
  WORDS,
  QuestError,
  eventKey,
  finalBulbs,
  colorName,
  rankTeams,
  challengeOneResults,
  exactKeys,
  assignmentAckAccepted,
  assignmentsReady,
  gameStartAckAccepted,
  helloAccepted,
  isUuid,
  makeAssignmentPlan,
  makeAssignmentFrame,
  makeCelebrateFrame,
  makeEventAck,
  makeGameStartFrame,
  makeHelloAck,
  participantCount,
  stableStringify,
  syncState,
  validateFrame,
};
