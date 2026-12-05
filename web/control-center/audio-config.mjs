const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (message) => { throw new Error(`Audio configuration: ${message}`); };
const fields = (value, allowed, label) => {
  if (!record(value) || Object.keys(value).some((key) => !allowed.includes(key))) fail(label);
};
const number = (value, min, max, label) => {
  if (!Number.isFinite(value) || value < min || value > max) fail(label);
};

export function validateAudioConfig(value, baseUrl) {
  fields(value, ["schemaVersion", "version", "defaults", "assets", "ambiences", "events"], "root fields");
  if (value.schemaVersion !== 1 || typeof value.version !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(value.version)) fail("version");
  fields(value.defaults, ["fadeInMs", "fadeOutMs", "maxEffects"], "defaults");
  number(value.defaults.fadeInMs, 0, 10000, "fadeInMs");
  number(value.defaults.fadeOutMs, 0, 10000, "fadeOutMs");
  number(value.defaults.maxEffects, 1, 8, "maxEffects");
  if (!Number.isInteger(value.defaults.maxEffects)) fail("maxEffects must be an integer");
  for (const key of ["assets", "ambiences", "events"]) {
    if (!record(value[key])) fail(key);
  }
  if (Object.keys(value.assets).length > 32) fail("maximum 32 assets");
  const base = new URL(baseUrl);
  const assets = {};
  for (const [id, asset] of Object.entries(value.assets)) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) fail("asset identifier");
    fields(asset, ["path", "volume", "loop"], `asset ${id}`);
    if (typeof asset.path !== "string" || !/^assets\/audio\/[A-Za-z0-9/_-]+\.mp3$/.test(asset.path)) fail(`path ${id}`);
    const url = new URL(asset.path, base);
    if (url.origin !== base.origin || !url.pathname.startsWith(new URL("assets/audio/", base).pathname)) fail(`origin ${id}`);
    number(asset.volume, 0, 1, `volume ${id}`);
    if (typeof asset.loop !== "boolean") fail(`loop ${id}`);
    Object.defineProperty(assets, id, { value: { ...asset, url: url.href }, enumerable: true });
  }
  const hasAsset = (id) => Object.hasOwn(assets, id);
  const music = (action) => {
    fields(action, ["action", "asset", "fadeMs"], "music action");
    if (!["play", "keep", "stop"].includes(action.action)) fail("music action");
    if (action.action === "play" ? !hasAsset(action.asset) : action.asset !== undefined) fail("music asset");
    if (action.fadeMs !== undefined) number(action.fadeMs, 0, 10000, "fadeMs");
  };
  for (const [id, ambience] of Object.entries(value.ambiences)) {
    fields(ambience, ["music", "restore"], `ambience ${id}`);
    music(ambience.music);
    if (ambience.music.action === "keep") {
      const reference = value.ambiences[ambience.restore];
      if (!Object.hasOwn(value.ambiences, ambience.restore) ||
          !reference?.music || !["play", "stop"].includes(reference.music.action)) fail(`restore ${id}: direct play/stop reference required`);
    } else if (ambience.restore !== undefined) fail(`unexpected restore ${id}`);
  }
  for (const [id, event] of Object.entries(value.events)) {
    fields(event, ["music", "effect", "effects"], `event ${id}`);
    if (!event.music && !event.effect && !event.effects) fail(`empty event ${id}`);
    if (event.music) music(event.music);
    if (event.effect && event.effects) fail(`event ${id} cannot mix effect and effects`);
    const effects = event.effects ?? (event.effect ? [event.effect] : []);
    if (!Array.isArray(effects) || effects.length > 8 || (event.effects && effects.length === 0)) {
      fail(`effects ${id}`);
    }
    for (const [index, effect] of effects.entries()) {
      fields(effect, ["asset", "priority", "cooldownMs", "offsetMs"], `effect ${id}[${index}]`);
      if (!hasAsset(effect.asset)) fail(`effect asset ${id}[${index}]`);
      number(effect.priority, 0, 100, `priority ${id}[${index}]`);
      if (!Number.isInteger(effect.priority)) fail(`priority ${id}[${index}]`);
      if (assets[effect.asset].loop) fail(`effect ${id}[${index}] cannot loop`);
      if (effect.cooldownMs !== undefined) number(effect.cooldownMs, 0, 60000, `cooldown ${id}[${index}]`);
      if (effect.offsetMs !== undefined) {
        number(effect.offsetMs, 0, 6000, `offset ${id}[${index}]`);
        if (!Number.isInteger(effect.offsetMs)) fail(`offset ${id}[${index}] must be an integer`);
      }
    }
  }
  return { ...value, assets };
}

export async function loadAudioConfig(url, { fetch: fetcher = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const response = await fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Audio manifest HTTP ${response.status}`);
  return validateAudioConfig(await response.json(), url);
}
