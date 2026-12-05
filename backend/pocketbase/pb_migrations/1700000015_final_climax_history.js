migrate((app) => {
  let offset = 0;
  while (true) {
    const sessions = app.findRecordsByFilter("quest_sessions", "final_json != ''", "+id", 100, offset);
    for (const session of sessions) {
      const state = JSON.parse(session.getString("final_json"));
      if (Object.prototype.hasOwnProperty.call(state, "climax_started_at")) continue;
      let climax = null;
      if (state.stage === "PHOTO") {
        if (typeof state.stage_started_at !== "string" || !Number.isFinite(Date.parse(state.stage_started_at))) {
          throw new Error(`Invalid PHOTO timestamp for session ${session.getString("session_uuid")}`);
        }
        climax = state.stage_started_at;
      } else if (state.stage === "TREE" && state.go_command_id) {
        const commands = app.findRecordsByFilter("quest_command_outbox",
          "session_uuid = {:s} && command_type = 'FINAL_GO' && operation_id = {:id}",
          "", 1, 0, { s: session.getString("session_uuid"), id: state.go_command_id });
        const created = commands.length ? commands[0].getString("created_at") : "";
        const time = Date.parse(created.replace(" ", "T"));
        if (Number.isFinite(time)) climax = new Date(time).toISOString();
        else console.warn(`FINAL_GO timestamp unavailable for session ${session.getString("session_uuid")}`);
      }
      state.climax_started_at = climax;
      session.set("final_json", JSON.stringify(state));
      app.save(session);
    }
    if (sessions.length < 100) break;
    offset += sessions.length;
  }
}, () => {
  // Rolling back must not erase already recorded climax history.
});
