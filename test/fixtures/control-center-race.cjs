const domain = require("../../backend/pocketbase/pb_hooks/quest_race_domain.js");
const quest = require("../../backend/pocketbase/pb_hooks/quest_domain.js");

function raceFixture({ count = 10, phase = "RUNNING", progress = phase === "FINISHED" ? 10 : 0,
  otherProgress = 0, freeze = 0, valid = phase === "FINISHED", reason = phase === "FINISHED" ? "TEN" : null,
  winner = phase === "FINISHED" ? "T01" : null, remaining = 90000,
  duelId = "fixture-duel", revision = 1, duelRevision = revision,
  sessionId = "00000000-0000-4000-8000-00000000c0de" } = {}) {
  const now = Date.now();
  const started = ["RUNNING", "FINISHED"].includes(phase);
  const teams = Array.from({ length: count }, (_, index) => {
    const team_id = `T${String(index + 1).padStart(2, "0")}`;
    const color = quest.COLORS[index];
    return { team_id, color, team_shape: quest.teamShape(team_id),
      team_name: `Équipe ${quest.colorName(color)}`, word_validated: true, rank: index + 1 };
  });
  const privateDuel = {
    id: duelId, state: phase, rev: duelRevision, valid, reason, winner, result_revision: phase === "FINISHED" ? 1 : 0,
    started_at: started ? now + remaining - 90000 : null, deadline_at: started ? now + remaining : null,
    lanes: teams.slice(0, 2).map((team, index) => ({
      team_id: team.team_id, progress: index === 0 ? progress : otherProgress,
      sequence: index === 0 ? [1, 2, 3, 4, 1, 2, 3, 4, 1, 2] : [4, 3, 2, 1, 4, 3, 2, 1, 4, 3],
      freeze_until_ms: now + (index === 0 ? freeze : 0),
    })),
  };
  const duel = domain.publicDuel(privateDuel, now, now);
  duel.lanes = duel.lanes.map((lane, index) => ({ ...lane, ...teams[index] }));
  const official = phase === "FINISHED" && valid;
  return {
    session: { session_id: sessionId, phase: "SEQUENCE", teams_revealed: true, qr_visible: false },
    counts: { registered: count * 5, online: count * 5 }, teams,
    race: {
      contract: 2, snapshot_revision: revision, server_now: new Date(now).toISOString(),
      championship_state: "IN_PROGRESS", duel,
      calendar: domain.schedule(teams.map((team) => team.team_id)).map((fixture, index) => ({
        ...fixture, fixture_id: `fixture-${index}`, result_duel_id: index === 0 && official ? duelId : null,
        status: index === 0 ? official ? "FINISHED" : phase === "FINISHED" ? "SCHEDULED" : phase : "SCHEDULED",
      })),
      standings: domain.standings(teams.map((team, index) => ({
        team_id: team.team_id, bonus: index === 0 ? 2 : index < 3 ? 1 : 0,
      })), [privateDuel]),
    },
  };
}

function raceSceneFixture(scene) {
  const options = {
    preparing: { phase: "PREPARING" }, ready: { phase: "READY" },
    start: { progress: 0, otherProgress: 0 }, running: { progress: 7, otherProgress: 5 },
    near: { progress: 9, otherProgress: 8 }, reload: { progress: 6, otherProgress: 4 },
    ten: { phase: "FINISHED", progress: 10, otherProgress: 7 },
    timeout: { phase: "FINISHED", progress: 1, otherProgress: 0, reason: "TIMEOUT" },
    tie: { phase: "FINISHED", progress: 4, otherProgress: 4, reason: "TIMEOUT", winner: null },
    cancel: { phase: "FINISHED", progress: 3, otherProgress: 2, valid: false, reason: "ADMIN_CANCELLED" },
    waiting: {}, unopened: {}, final: { phase: "FINISHED", progress: 10, otherProgress: 7 },
  };
  if (!(scene in options)) throw new Error(`Unknown public race scene: ${scene}`);
  const value = raceFixture(options[scene]);
  if (scene === "unopened") value.race = null;
  if (scene === "waiting") {
    value.race.duel = null;
    value.race.calendar[0].status = "SCHEDULED";
  }
  if (scene === "final") {
    const results = value.race.calendar.map((fixture, index) => {
      if (index === 0) return value.race.duel;
      return domain.finish({ id: `final-${index}`, state: "RUNNING", result_revision: 0,
        lanes: [{ team_id: fixture.team_a, progress: 4 }, { team_id: fixture.team_b, progress: 2 }] },
      Date.parse(value.race.server_now), "TIMEOUT", true);
    });
    value.race.calendar.forEach((fixture, index) => {
      fixture.status = "FINISHED";
      fixture.result_duel_id = results[index].id;
    });
    value.race.standings = domain.standings(value.race.standings.map(({ team_id, bonus }) => ({ team_id, bonus })), results);
    value.race.championship_state = "FINISHED";
  }
  return value;
}

function raceNextFixture() {
  const value = raceSceneFixture("ten");
  const next = value.race.calendar.find((fixture) => fixture.status === "SCHEDULED");
  const preparing = raceFixture({ phase: "PREPARING", duelId: "next-duel", revision: 2 });
  const participants = [next.team_a, next.team_b].map((id) => value.teams.find((team) => team.team_id === id));
  preparing.race.duel.lanes = preparing.race.duel.lanes.map((lane, index) => ({ ...lane, ...participants[index] }));
  next.status = "PREPARING";
  value.race.duel = preparing.race.duel;
  value.race.snapshot_revision = preparing.race.snapshot_revision;
  value.race.server_now = preparing.race.server_now;
  return value;
}

function adminRaceFixture(options = {}) {
  const projection = raceFixture(options), now = Date.parse(projection.race.server_now);
  const assignments = projection.teams.flatMap((team, t) => Array.from({ length: 5 }, (_, i) => ({
    hardware_id: (t * 5 + i + 1).toString(16).padStart(16, "0"), team_id: team.team_id,
    active: true, revision: 1, position: i + 1, size: 5, symbol: i + 1, letter: "ABCDE"[i],
  })));
  const devices = assignments.map((a) => ({
    hardware_id: a.hardware_id, boot_id: "1111111111111111", last_seen_at: new Date(now).toISOString(),
    assignment_ack_rev: 1, game_start_ack_rev: 1, enrolled: true, retained: true, online: true,
  }));
  const duel = { ...projection.race.duel, session_id: projection.session.session_id,
    fixture_id: projection.race.calendar[0].fixture_id, attempt: 1, assignment_rev: 1,
    gb: "2222222222222222", prepared_at: now, started_at: projection.race.duel.started_at ? Date.parse(projection.race.duel.started_at) : null,
    deadline_at: projection.race.duel.deadline_at ? Date.parse(projection.race.duel.deadline_at) : null,
    participants: assignments.filter((a) => ["T01", "T02"].includes(a.team_id)).map((a) => ({
      hardware_id: a.hardware_id, team_id: a.team_id, symbol: a.symbol, boot_id: "1111111111111111",
      n: 1, command_id: `00000000-0000-4000-8000-${a.hardware_id.slice(-12)}`,
      acknowledged: options.phase !== "PREPARING", assignment_confirmed: true,
    })),
  };
  if (duel.state === "FINISHED") duel.idle = duel.participants.map((p) => ({
    to: p.hardware_id, n: 2, id: p.command_id, acknowledged: false,
  }));
  projection.race.private = { duels: [duel], readiness: duel.state === "PREPARING" ? "PARTICIPANTS_NOT_READY" : null,
    preparation_timed_out: false, watchdog_last_tick: now,
    ingress: { gb: duel.gb, instance_id: "00000000-0000-4000-8000-000000000002",
      ordered_rx: true, compatible: true, activation_compatible: true, health_at: now,
      lease_until: now + 10000, last_r: 0, high_r: 0, lost: 0, calibration: { at: now, lower: 0, upper: 10 } } };
  return { ...projection.session, phase_rev: 5, assignment_rev: 1, teams: projection.teams.map((t) => ({
    ...t, word: "ABCDE", state: "WORD_VALIDATED",
  })), devices, assignments, race: projection.race };
}

module.exports = { raceFixture, raceSceneFixture, raceNextFixture, adminRaceFixture };
