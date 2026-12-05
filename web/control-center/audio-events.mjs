const eventIds = new Set([
  "quest.started",
  "word.teamsRevealed",
  "word.teamVictory",
  "word.collectiveVictory",
  "race.started",
  "race.progress",
  "race.wrongAnswer",
  "race.nearFinish",
  "race.victory",
  "race.timeout",
  "race.tie",
  "buddy.registered",
  "final.progress",
  "final.countdown",
  "final.climax",
  "final.completed",
]);
const raceEventIds = [
  "race.started", "race.progress", "race.wrongAnswer", "race.nearFinish",
  "race.victory", "race.timeout", "race.tie",
];

export function createAudioEventsAdapter(audioReady, {
  report = (error) => console.warn("[audio]", error),
} = {}) {
  let audio;
  Promise.resolve(audioReady).then((readyAudio) => { audio = readyAudio; })
    .catch((error) => report({ status: "initialization-failed", error: error.message }));

  function invoke(method, eventId) {
    if (!audio || !eventIds.has(eventId) || typeof audio[method] !== "function") return false;
    try {
      Promise.resolve(audio[method](eventId))
        .catch((error) => report({ status: "event-failed", eventId, error: error.message }));
      return true;
    } catch (error) {
      report({ status: "event-failed", eventId, error: error.message });
      return false;
    }
  }

  return {
    emit: (eventId, options) => {
      if (!audio || !eventIds.has(eventId) || typeof audio.emit !== "function") return false;
      if (eventId === "buddy.registered") invoke("cancelEvent", eventId);
      try {
        Promise.resolve(audio.emit(eventId, options))
          .catch((error) => report({ status: "event-failed", eventId, error: error.message }));
        return true;
      } catch (error) {
        report({ status: "event-failed", eventId, error: error.message });
        return false;
      }
    },
    cancel: (eventId) => invoke("cancelEvent", eventId),
    cancelRace() {
      for (const eventId of raceEventIds) invoke("cancelEvent", eventId);
    },
  };
}

export function createBuddyRegistrationAudioAdapter(events) {
  let sessionId;
  let previousCount;
  let suppressedSessionId;

  return {
    accept(snapshot, { visible = true } = {}) {
      const session = snapshot?.session;
      const count = snapshot?.counts?.registered;
      if (session?.phase !== "REGISTRATION" || session.registration_open !== true ||
          typeof session.session_id !== "string" || !session.session_id ||
          !Number.isSafeInteger(count) || count < 0) {
        sessionId = undefined;
        previousCount = undefined;
        suppressedSessionId = undefined;
        return false;
      }

      if (session.session_id !== sessionId) {
        sessionId = session.session_id;
        previousCount = count;
        suppressedSessionId = undefined;
        return false;
      }
      if (previousCount === undefined) {
        previousCount = count;
        return false;
      }

      const increased = count > previousCount;
      if (count < previousCount) suppressedSessionId = sessionId;
      previousCount = count;
      if (!increased || !visible || suppressedSessionId === sessionId) return false;

      return events.emit("buddy.registered");
    },
    breakContinuity() {
      previousCount = undefined;
    },
  };
}

const finalEventIds = ["final.progress", "final.countdown", "final.climax"];

export function createAudioFinalEventsAdapter(audioReady, {
  now = () => globalThis.performance.now(),
  setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
  report = (error) => console.warn("[audio]", error),
} = {}) {
  let audio;
  let previous;
  let deadlineTimer;
  let disposed = false;
  Promise.resolve(audioReady).then((readyAudio) => { if (!disposed) audio = readyAudio; })
    .catch((error) => report({ status: "initialization-failed", error: error.message }));

  function invoke(method, eventId, options) {
    if (!audio || !eventIds.has(eventId) || typeof audio[method] !== "function") return false;
    try {
      Promise.resolve(audio[method](eventId, options))
        .catch((error) => report({ status: "event-failed", eventId, error: error.message }));
      return true;
    } catch (error) {
      report({ status: "event-failed", eventId, error: error.message });
      return false;
    }
  }

  function clearDeadline() {
    if (deadlineTimer !== undefined) cancel(deadlineTimer);
    deadlineTimer = undefined;
  }

  function cancelClimax() {
    clearDeadline();
    invoke("cancelEvent", "final.climax");
  }

  function cancelAll() {
    clearDeadline();
    for (const eventId of finalEventIds) invoke("cancelEvent", eventId);
  }

  function startClimax(final, elapsedMs) {
    cancelClimax();
    if (elapsedMs >= 6000) return;
    invoke("emit", "final.climax", { elapsedMs });
    deadlineTimer = later(() => {
      deadlineTimer = undefined;
      invoke("cancelEvent", "final.climax");
    }, 6000 - elapsedMs);
  }

  return {
    accept(change) {
      if (disposed) return;
      const final = change?.final;
      if (!final) {
        cancelAll();
        previous = undefined;
        return;
      }
      const sameSession = previous?.sessionId === change.sessionId;
      if (!sameSession || change.sessionChanged || !change.healthy) {
        cancelAll();
        previous = { sessionId: change.sessionId, final };
        return;
      }

      const old = previous.final;
      if (change.stageChanged) {
        const climaxContinuesInTree = final.stage === "TREE" && final.climax_started_at != null;
        if (climaxContinuesInTree) {
          invoke("cancelEvent", "final.progress");
          invoke("cancelEvent", "final.countdown");
        } else cancelAll();
      }

      if (change.replay) {
        startClimax(final, 0);
      } else if (change.climax) {
        const startedAt = final.climax_started_at ?? final.stage_started_at;
        const receiptDelay = Number.isFinite(change.clockAt) ? Math.max(0, now() - change.clockAt) : 0;
        const elapsedMs = Math.max(0,
          Date.parse(final.server_now) - Date.parse(startedAt) + receiptDelay);
        startClimax(final, elapsedMs);
      } else if (final.stage === "ORIENTATION" && old.stage === "ORIENTATION" &&
          final.validated > old.validated) {
        invoke("emit", "final.progress");
      } else if (change.stageChanged && old.stage === "ORIENTATION" &&
          final.stage === "COUNTDOWN") {
        if (final.validated + final.resolved_count === final.expected) {
          invoke("emit", "final.completed");
        }
        invoke("emit", "final.countdown");
      }
      previous = { sessionId: change.sessionId, final };
    },
    breakContinuity() {
      cancelAll();
      previous = undefined;
    },
    dispose() {
      disposed = true;
      cancelAll();
      previous = undefined;
    },
  };
}
