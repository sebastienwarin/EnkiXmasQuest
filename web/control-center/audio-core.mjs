export function createAudioCore(config, {
  media, createContext = () => new AudioContext(),
  setTimeout: later = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout,
  report = (entry) => console.warn("[audio]", entry),
} = {}) {
  let context;
  let enabled = false;
  let disposed = false;
  let desired = null;
  let revision = 0;
  let activation = 0;
  let current;
  let ambience;
  const music = new Set();
  const effects = new Set();
  const buffers = new Map();
  const bufferPins = new Map();
  const cooldowns = new Map();
  const eventRevisions = new Map();
  const scheduledEvents = new Map();
  let decodedBytes = 0;
  const decodedSizes = new Map();
  const maxDecodedBytes = 128 * 1024 * 1024;
  const pinBuffer = (id) => bufferPins.set(id, (bufferPins.get(id) ?? 0) + 1);
  const unpinBuffer = (id) => {
    const count = bufferPins.get(id) ?? 0;
    if (count <= 1) bufferPins.delete(id);
    else bufferPins.set(id, count - 1);
  };
  const maxScheduledLatenessMs = 250;
  const diagnostic = (error) => report({ status: "playback-failed", error: error.message });
  function reserveDecodedBuffer(id, size) {
    while (decodedBytes + size > maxDecodedBytes) {
      const activeIds = new Set([...music, ...effects].map((item) => item.id));
      const evict = [...decodedSizes.keys()].find((candidate) =>
        candidate !== id && !activeIds.has(candidate) && !bufferPins.has(candidate));
      if (evict === undefined) throw new Error("Decoded audio memory limit exceeded");
      decodedBytes -= decodedSizes.get(evict);
      decodedSizes.delete(evict);
      buffers.delete(evict);
    }
    decodedBytes += size;
    decodedSizes.set(id, size);
  }
  async function buffer(id) {
    if (!buffers.has(id)) buffers.set(id, media.get(id).then((bytes) => context.decodeAudioData(bytes.slice(0)))
      .then((decoded) => {
        const size = decoded.length * decoded.numberOfChannels * 4;
        reserveDecodedBuffer(id, size);
        media.decoded(id);
        return decoded;
      })
      .catch((error) => { buffers.delete(id); media.failed(id, error); throw error; }));
    return buffers.get(id);
  }
  function remove(voice) {
    if (!voice || voice.removed) return;
    voice.removed = true;
    cancel(voice.timer);
    voice.source.onended = null;
    voice.source.stop();
    voice.source.disconnect();
    voice.gain.disconnect();
    music.delete(voice);
    effects.delete(voice);
    if (current === voice) current = undefined;
    voice.resolve();
  }
  function voice(id, decoded, isEffect = false) {
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = decoded;
    source.loop = !isEffect && config.assets[id].loop;
    source.connect(gain);
    gain.connect(context.destination);
    gain.gain.value = 0;
    let resolve;
    const done = new Promise((callback) => { resolve = callback; });
    const result = { id, source, gain, done, resolve, envelope: { from: 0, to: 0, start: context.currentTime, end: context.currentTime } };
    source.onended = () => remove(result);
    source.start();
    return result;
  }
  function fade(voice, target, milliseconds, retire = false) {
    cancel(voice.timer);
    const now = context.currentTime;
    const e = voice.envelope;
    const fraction = e.end <= e.start ? 1 : Math.min(1, Math.max(0, (now - e.start) / (e.end - e.start)));
    const value = e.from + (e.to - e.from) * fraction;
    voice.gain.gain.cancelScheduledValues(now);
    voice.gain.gain.setValueAtTime(value, now);
    voice.gain.gain.linearRampToValueAtTime(target, now + milliseconds / 1000);
    voice.envelope = { from: value, to: target, start: now, end: now + milliseconds / 1000 };
    if (retire) {
      if (!milliseconds) remove(voice);
      else voice.timer = later(() => remove(voice), milliseconds);
    }
  }
  async function select(id, fadeMs) {
    if (fadeMs !== undefined && (!Number.isFinite(fadeMs) || fadeMs < 0 || fadeMs > 10000)) {
      diagnostic(new Error("Audio fadeMs must be between 0 and 10000"));
      return false;
    }
    desired = id;
    const ticket = ++revision;
    if (!enabled || disposed) return false;
    if (current?.id === id) return true;
    if (id === null) {
      current = undefined;
      for (const item of music) fade(item, 0, fadeMs ?? config.defaults.fadeOutMs, true);
      return true;
    }
    pinBuffer(id);
    try {
      const decoded = await buffer(id);
      if (ticket !== revision || !enabled || disposed) return false;
      // Two music voices maximum, even during rapidly interrupted crossfades.
      if (music.size >= 2) {
        await Promise.race([...music].filter((item) => item !== current).map((item) => item.done));
        if (ticket !== revision || !enabled || disposed) return false;
      }
      for (const item of music) fade(item, 0, fadeMs ?? config.defaults.fadeOutMs, true);
      current = voice(id, decoded);
      music.add(current);
      fade(current, config.assets[id].volume, fadeMs ?? config.defaults.fadeInMs);
      return true;
    } catch (error) { diagnostic(error); return false; }
    finally { unpinBuffer(id); }
  }
  const action = (rule) => {
    if (!rule || rule.action === "keep") return Promise.resolve(false);
    return select(rule.action === "stop" ? null : rule.asset, rule.fadeMs);
  };
  async function effect(eventId, rule, scheduledAt) {
    if (!enabled || disposed) return false;
    const epoch = activation;
    const eventRevision = eventRevisions.get(eventId) ?? 0;
    const cancelled = () => (eventRevisions.get(eventId) ?? 0) !== eventRevision;
    pinBuffer(rule.asset);
    try {
      const decoded = await buffer(rule.asset);
      if (!enabled || disposed || epoch !== activation || cancelled()) return false;
      if (scheduledAt !== undefined &&
          context.currentTime * 1000 - scheduledAt > maxScheduledLatenessMs) return false;
      if (context.currentTime * 1000 < (cooldowns.get(eventId) ?? -Infinity)) return false;
      while (effects.size >= config.defaults.maxEffects) {
        const lowest = [...effects].sort((a, b) => a.priority - b.priority)[0];
        if (lowest.priority >= rule.priority) return false;
        fade(lowest, 0, 15, true);
        await lowest.done;
        if (!enabled || disposed || epoch !== activation || cancelled()) return false;
        if (context.currentTime * 1000 < (cooldowns.get(eventId) ?? -Infinity)) return false;
      }
      const item = voice(rule.asset, decoded, true);
      item.eventId = eventId;
      item.priority = rule.priority;
      effects.add(item);
      fade(item, config.assets[rule.asset].volume, 5);
      cooldowns.set(eventId, context.currentTime * 1000 + (rule.cooldownMs ?? 0));
      return true;
    } catch (error) { diagnostic(error); return false; }
    finally { unpinBuffer(rule.asset); }
  }
  return {
    async activate() {
      if (disposed) return false;
      const epoch = ++activation;
      try {
        context ??= createContext();
        await context.resume();
        if (epoch !== activation || disposed) return false;
        if (context.state !== "running") throw new Error("AudioContext is not running; user gesture required");
        enabled = true;
        await select(desired);
        return epoch === activation && enabled;
      } catch (error) {
        if (epoch === activation) enabled = false;
        diagnostic(error);
        return false;
      }
    },
    mute() {
      enabled = false;
      activation += 1;
      revision += 1;
      for (const timers of scheduledEvents.values()) {
        for (const timer of timers) cancel(timer);
      }
      scheduledEvents.clear();
      for (const item of [...music, ...effects]) remove(item);
    },
    cancelEvent(eventId) {
      if (!Object.hasOwn(config.events, eventId)) return false;
      eventRevisions.set(eventId, (eventRevisions.get(eventId) ?? 0) + 1);
      let cancelled = false;
      for (const timer of scheduledEvents.get(eventId) ?? []) {
        cancel(timer);
        cancelled = true;
      }
      scheduledEvents.delete(eventId);
      for (const item of [...effects]) {
        if (item.eventId === eventId) {
          remove(item);
          cancelled = true;
        }
      }
      return cancelled;
    },
    play(id, options = {}) {
      if (!Object.hasOwn(config.assets, id)) {
        diagnostic(new Error(`Unknown audio asset: ${id}`));
        return Promise.resolve(false);
      }
      return select(id, options.fadeMs);
    },
    stop: (options = {}) => select(null, options.fadeMs),
    keep: () => Promise.resolve(false),
    setAmbience(id, { restore = false } = {}) {
      ambience = id;
      if (!Object.hasOwn(config.ambiences, id)) return Promise.resolve(false);
      const rule = config.ambiences[id];
      return action(restore && rule.music.action === "keep" ? config.ambiences[rule.restore].music : rule.music);
    },
    emit(id, { elapsedMs = 0 } = {}) {
      if (!Object.hasOwn(config.events, id)) return Promise.resolve(false);
      const rule = config.events[id];
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        diagnostic(new Error("Audio event elapsedMs must be a non-negative number"));
        return Promise.resolve(false);
      }
      const cues = rule.effects ?? (rule.effect ? [rule.effect] : []);
      const eventRevision = eventRevisions.get(id) ?? 0;
      const eventActivation = activation;
      const scheduled = cues.map((cue) => {
        const offset = cue.offsetMs ?? 0;
        if (offset < elapsedMs) return false;
        const delay = offset - elapsedMs;
        if (!delay) return effect(id, cue, cue.offsetMs === undefined
          ? undefined : context.currentTime * 1000);
        if (!enabled || disposed) return false;
        const dueAt = (context?.currentTime ?? 0) * 1000 + delay;
        const timers = scheduledEvents.get(id) ?? new Set();
        scheduledEvents.set(id, timers);
        let timer;
        timer = later(() => {
          timers.delete(timer);
          if (!timers.size) scheduledEvents.delete(id);
          if (enabled && !disposed && activation === eventActivation &&
              (eventRevisions.get(id) ?? 0) === eventRevision) void effect(id, cue, dueAt);
        }, delay);
        timers.add(timer);
        return true;
      });
      return Promise.all([action(rule.music), ...scheduled]);
    },
    diagnostics: () => ({
      enabled, ambience, desired, active: current?.id ?? null,
      musicVoices: music.size, effects: effects.size, assets: media.diagnostics(),
    }),
    async dispose() {
      disposed = true;
      enabled = false;
      activation += 1;
      revision += 1;
      for (const timers of scheduledEvents.values()) {
        for (const timer of timers) cancel(timer);
      }
      scheduledEvents.clear();
      for (const item of [...music, ...effects]) remove(item);
      if (context) {
        try { await context.close(); }
        catch (error) { diagnostic(error); }
      }
    },
  };
}
