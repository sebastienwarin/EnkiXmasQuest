// Copied into disposable hooks only; never part of a production image.
routerAdd("POST", "/test/race", (e) => {
  if (!e.hasSuperuserAuth()) throw new ForbiddenError();
  const race = require(`${__hooks}/quest_race.js`);
  const base = require(`${__hooks}/quest_routes.js`).internal;
  return base.run(e, () => {
    const body = JSON.parse(toString(e.request.body));
    switch (body.op) {
      case "epoch": return e.json(200, race.establishEpoch($app, body.connection));
      case "probe": return e.json(200, race.beginProbe($app, body.connection));
      case "clock": race.acceptClock($app, body.connection, body.reply); return e.json(200, {});
      case "health": race.recordHealth($app, body.connection, body.status); return e.json(200, {});
      case "ack": return e.json(200, race.acknowledgeActivation($app, body.frame));
      case "events": return e.json(200, race.processOrdered($app, body.connection, body.lines));
      default: throw new BadRequestError();
    }
  });
}, $apis.requireAuth());
