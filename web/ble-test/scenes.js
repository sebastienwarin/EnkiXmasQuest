(function (root) {
  "use strict";

  // Mirror of lib/Quest/Scenes.cpp and Light.cpp: keep both in sync when tuning a scene.
  const TAU = Math.PI * 2;
  const WAKE_UP_SECONDS = 30;
  const BEDTIME_SECONDS = 30;

  const clamp01 = (value) => (value < 0 ? 0 : value > 1 ? 1 : value);
  const channel = (value) => (value <= 0 ? 0 : value >= 255 ? 255 : Math.floor(value + 0.5));
  const rgb = (red, green, blue) => ((channel(red) << 16) | (channel(green) << 8) | channel(blue)) >>> 0;
  const wave = (cycles) => 0.5 + 0.5 * Math.sin(TAU * cycles);

  function kelvinToRgb(kelvin) {
    const t = kelvin / 100;
    if (t <= 66) {
      const green = 99.4708025861 * Math.log(t) - 161.1195681661;
      const blue = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
      return rgb(255, green, blue);
    }
    return rgb(329.698727446 * Math.pow(t - 60, -0.1332047592), 288.1221695283 * Math.pow(t - 60, -0.0755148492), 255);
  }

  function mix(from, to, amount) {
    const a = clamp01(amount);
    const lerp = (x, y) => x + (y - x) * a;
    return rgb(lerp((from >>> 16) & 255, (to >>> 16) & 255), lerp((from >>> 8) & 255, (to >>> 8) & 255), lerp(from & 255, to & 255));
  }

  function dim(color, level) {
    const l = clamp01(level);
    return rgb(((color >>> 16) & 255) * l, ((color >>> 8) & 255) * l, (color & 255) * l);
  }

  function hsv(hue, saturation, value) {
    const h = (hue - Math.floor(hue)) * 6;
    const sector = Math.trunc(h) % 6;
    const f = h - Math.floor(h);
    const v = clamp01(value) * 255;
    const s = clamp01(saturation);
    const p = v * (1 - s);
    const q = v * (1 - s * f);
    const t = v * (1 - s * (1 - f));
    switch (sector) {
      case 0: return rgb(v, t, p);
      case 1: return rgb(q, v, p);
      case 2: return rgb(p, v, t);
      case 3: return rgb(p, q, v);
      case 4: return rgb(t, p, v);
      default: return rgb(v, p, q);
    }
  }

  function hash32(value) {
    let x = value >>> 0;
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d);
    x ^= x >>> 15;
    x = Math.imul(x, 0x846ca68b);
    x ^= x >>> 16;
    return x >>> 0;
  }

  const random01 = (value) => hash32(value) / 4294967295;

  function noise(seed, position) {
    const cell = Math.floor(position);
    const f = position - cell;
    const base = Math.imul(seed, 0x9e3779b9) + cell;
    const a = random01(base);
    const b = random01(base + 1);
    return a + (b - a) * (f * f * (3 - 2 * f));
  }

  function wakeUp(x, y, t) {
    const progress = Math.min(t / WAKE_UP_SECONDS, 1);
    const level = Math.max(0.03, clamp01(progress * 1.3 - (7 - y) * 0.04));
    return dim(kelvinToRgb(Math.trunc(2000 + 4000 * progress)), level);
  }

  function bedtime(x, y, t) {
    const progress = Math.min(t / BEDTIME_SECONDS, 1);
    return dim(kelvinToRgb(Math.trunc(3000 - 1100 * progress)), clamp01((1 - progress) * 1.3 - (7 - y) * 0.04));
  }

  function candlelight(x, y, t) {
    const flicker = 0.6 + 0.4 * noise(1, t * 8);
    const tip = noise(2, t * 2.5) < 0.5 ? 3 : 4;
    if (x === 3 || x === 4) {
      if (y >= 4) { return dim(0xffe2b8, 0.28 + 0.08 * flicker); }
      if (y === 3) { return dim(0xff6a00, flicker); }
      if (y === 2) { return dim(0xffa020, flicker * 0.9); }
      if (y === 1 && x === tip) { return dim(0xffd060, flicker * 0.8); }
      if (y === 0 && x === tip && noise(3, t * 5) > 0.55) { return dim(0xffe6a0, flicker * 0.5); }
    }
    if ((x === 2 || x === 5) && (y === 2 || y === 3)) { return dim(0xff5000, 0.18 * flicker); }
    return 0;
  }

  const whiteSpectrum = (x, y, t) => kelvinToRgb(Math.trunc(2200 + 4300 * wave(t / 12 + x / 16 + y / 32)));

  function hotWhite(x, y, t) {
    const level = 0.8 + 0.2 * noise(100 + y * 8 + x, t * 0.6);
    return dim(kelvinToRgb(Math.trunc(1900 + 2100 * wave(t / 10 + (x + y) / 28))), level);
  }

  function coldWhite(x, y, t) {
    const slot = Math.floor(t * 4);
    if (random01(Math.imul(y * 8 + x, 977) + Math.imul(slot, 7919)) > 0.975) { return 0xe6f6ff; }
    return dim(kelvinToRgb(Math.trunc(4500 + 4500 * wave(t / 8 + (x - y) / 20))), 0.85);
  }

  function heatColor(heat) {
    if (heat < 0.33) { return mix(0x000000, 0xb01000, heat / 0.33); }
    if (heat < 0.66) { return mix(0xb01000, 0xff6000, (heat - 0.33) / 0.33); }
    return mix(0xff6000, 0xffd040, (heat - 0.66) / 0.34);
  }

  function fireplace(x, y, t) {
    const base = 0.25 + 0.85 * y / 7;
    const heat = clamp01(base - 0.55 * noise(20 + x, y * 0.7 + t * 3) + 0.15 * noise(40 + x, t * 6));
    return dim(heatColor(heat), 0.85 + 0.15 * noise(5, t * 7));
  }

  function ocean(x, y, t) {
    const swell = 0.5 + 0.5 * Math.sin(x * 0.7 + t * 1.3 + Math.sin(y * 0.6 + t * 0.7) * 1.5);
    const water = mix(0x00b4ff, 0x00125a, clamp01(y / 14 + (1 - swell) * 0.5));
    return swell > 0.93 && y < 5 ? mix(water, 0xc8f2ff, 0.55) : water;
  }

  const HEART = [0x66, 0xff, 0xff, 0xff, 0x7e, 0x3c, 0x18, 0x00];

  function glamour(x, y, t) {
    const tone = mix(0xff0018, 0xff3c8c, wave(t / 9));
    if (HEART[y] & (0x80 >> x)) { return dim(tone, 0.55 + 0.45 * wave(t / 4)); }
    return dim(tone, 0.1);
  }

  function forest(x, y, t) {
    const leaves = noise(60 + x, y * 0.5 + t * 0.4) * 0.6 + noise(80 + y, x * 0.5 - t * 0.3) * 0.4;
    const green = mix(0x7cd83a, 0x0b4012, clamp01(y * 0.08 + (1 - leaves) * 0.6));
    const slot = Math.floor(t * 3);
    const sunFleck = y < 4 && random01(Math.imul(y * 8 + x, 4513) + Math.imul(slot, 104729)) > 0.985;
    return sunFleck ? mix(green, 0xe8ff80, 0.7) : green;
  }

  function aurora(x, y, t) {
    const center = 3 + 2.2 * Math.sin(t * 0.25 + x * 0.55) + 0.8 * Math.sin(t * 0.13 + x * 1.1);
    const band = clamp01(1 - Math.abs(y - center) / 2.2);
    const tone = mix(0x00ffb0, 0x7040ff, wave(t / 50 + x / 22));
    return mix(0x000818, tone, band * band * (0.6 + 0.4 * noise(90 + x, t * 0.6)));
  }

  function party(x, y, t) {
    const slot = Math.floor(t * 4);
    let region;
    switch (slot % 3) {
      case 0: region = Math.floor(x / 4) + Math.floor(y / 4) * 2; break;
      case 1: region = Math.floor(x / 2); break;
      default: region = Math.trunc(Math.max(Math.abs(x - 3.5), Math.abs(y - 3.5))); break;
    }
    return hsv(random01(Math.imul(slot, 16) + region), 1, 1);
  }

  function desert(x, y, t) {
    const dune = 4.6 + 0.9 * Math.sin(x * 0.8 + t * 0.35) + 0.4 * Math.sin(x * 1.7 - t * 0.2);
    if (y >= dune) { return mix(0xd9822b, 0x9a4a12, clamp01((y - dune) / 3)); }
    const sunX = 1 + 5 * wave(t / 40);
    const distance = Math.hypot(x - sunX, y - 1.2);
    const sky = mix(0xff8a1e, 0xffd27a, y / 4);
    return distance < 1.1 ? 0xfff0b0 : mix(0xffe8a0, sky, clamp01((distance - 1.1) / 1.2));
  }

  const CLUB_PALETTE = [0x2040ff, 0x8a00ff, 0xff00c8];
  const CLUB_BEAT_SECONDS = 0.9;
  const CLUB_TWINKLE_SECONDS = 1.2;

  function club(x, y, t) {
    const beats = t / CLUB_BEAT_SECONDS;
    const beat = Math.floor(beats);
    const pulse = 1 - (beats - beat);
    const base = dim(CLUB_PALETTE[beat % 3], 0.04 + 0.14 * pulse * pulse);
    const index = y * 8 + x;
    const local = t / CLUB_TWINKLE_SECONDS + random01(Math.imul(index, 7919) + 13);
    const slot = Math.floor(local);
    if (random01(Math.imul(index, 2654435761) + Math.imul(slot, 40503)) > 0.6) {
      const envelope = 1 - Math.abs((local - slot) * 2 - 1);
      return mix(base, hsv(random01(index + Math.imul(slot, 64) + 7), 1, 1), envelope);
    }
    return base;
  }

  const TREE = ["...SS...", "...GG...", "..GGGG..", "..GGGG..", ".GGGGGG.", "GGGGGGGG", "...TT...", "...TT..."];
  const BAUBLES = [[2, 2], [5, 3], [3, 3], [1, 4], [4, 4], [2, 5], [6, 5]];

  function christmas(x, y, t) {
    const swap = Math.floor(t / 0.6) % 2 === 1;
    const bauble = BAUBLES.findIndex(([bx, by]) => bx === x && by === y);
    if (bauble >= 0) { return (bauble % 2 === 0) !== swap ? 0xff1010 : 0xffc020; }
    const cell = TREE[y][x];
    if (cell === "S") { return dim(0xffd000, 0.6 + 0.4 * wave(t / 1.2)); }
    if (cell === "G") { return dim(0x0b8a2a, 0.75 + 0.25 * noise(200 + y * 8 + x, t * 1.5)); }
    if (cell === "T") { return 0x5a2c0a; }
    if (y === 7) { return dim(0xffffff, 0.35); }
    const flake = t / 3 + random01(500 + x);
    const fall = (flake - Math.floor(flake)) * 10 - 1;
    return Math.floor(fall) === y ? dim(0xffffff, 0.7) : 0;
  }

  const SCENES = [wakeUp, bedtime, candlelight, whiteSpectrum, hotWhite, coldWhite, fireplace, ocean,
    glamour, forest, aurora, party, desert, club, christmas];

  function render(scene, elapsedMs) {
    const pixels = new Array(64).fill(0);
    if (!Number.isInteger(scene) || scene < 1 || scene > SCENES.length) { return pixels; }
    const ms = Math.max(0, Math.floor(elapsedMs));
    const wrapped = scene <= 2 ? Math.min(ms, 3599999) : ms % 3600000;
    const t = wrapped / 1000;
    for (let y = 0; y < 8; ++y) {
      for (let x = 0; x < 8; ++x) { pixels[y * 8 + x] = SCENES[scene - 1](x, y, t); }
    }
    return pixels;
  }

  const api = Object.freeze({ render, kelvinToRgb, mix, dim, hsv, hash32, count: SCENES.length });
  if (typeof module !== "undefined" && module.exports) { module.exports = api; }
  else { root.QuestScenes = api; }
})(globalThis);
