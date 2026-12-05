"use strict";

const protocol = globalThis.QuestProtocol;
const scenes = globalThis.QuestScenes;
const { Command, LightSource } = protocol;
const elements = Object.fromEntries([
  "connect", "connection-state", "relay-name", "radio-state", "mode-state", "message",
  "mode-bulb", "mode-game", "bulb-hint", "power-on", "power-off", "brightness", "brightness-value",
  "bulb-color", "bulb-color-value", "apply-color", "kelvin", "kelvin-value", "apply-white", "scenes",
  "color", "color-value", "duration", "persistent", "animations", "session",
  "events", "last-ack", "matrix", "preview-name", "preview-duration"
].map((id) => [id, document.getElementById(id)]));
let device = null;
let writer = null;
let reader = null;
let connecting = false;
let generation = 0;
let radioReady = false;
let relayPaired = false;
let offlineBulbPreview = false;
let sequence = 0;
let queue = Promise.resolve();
const pending = new Map();
const random = new Uint32Array(1);
crypto.getRandomValues(random);
const session = random[0] || 1;
const bulb = { on: true, brightness: 80, source: LightSource.white, color: 0xff8000, kelvin: 2700, scene: 1, started: performance.now() };
let animation = null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (color) => `#${color.toString(16).padStart(6, "0").toUpperCase()}`;

function message(text = "") {
  elements.message.textContent = text;
  elements.message.hidden = !text;
}

function log(text) {
  elements.events.querySelector(".empty-log")?.remove();
  const item = document.createElement("li");
  const time = document.createElement("time");
  const label = document.createElement("span");
  time.textContent = new Date().toLocaleTimeString("fr-FR");
  label.textContent = text;
  item.append(time, label);
  elements.events.prepend(item);
  while (elements.events.children.length > 50) { elements.events.lastElementChild.remove(); }
}

function refreshControls() {
  const connected = Boolean(writer);
  elements.connect.disabled = connecting || !navigator.bluetooth || !isSecureContext;
  elements.connect.querySelector("span").textContent = connecting ? "En cours..." : connected ? "Deconnecter" : "Connecter";
  elements["connection-state"].textContent = connected ? "Connecte" : "Deconnecte";
  elements["connection-state"].classList.toggle("connected", connected);
  // Offline, bulb/animation controls stay usable as a local preview; mode needs the relay.
  for (const control of document.querySelectorAll("[data-requires]")) {
    const requirement = control.dataset.requires;
    if (requirement === "link") { control.disabled = !connected || !radioReady; }
    else if (!connected) { control.disabled = connecting; }
    else { control.disabled = !radioReady || (requirement === "bulb" && !relayPaired); }
  }
  elements["mode-state"].textContent = connected ? (relayPaired ? "Mode ampoule" : "Mode jeu") : "Mode inconnu";
  elements["bulb-hint"].hidden = !connected || relayPaired;
  elements["mode-bulb"].classList.toggle("active", connected && relayPaired);
  elements["mode-game"].classList.toggle("active", connected && !relayPaired);
  elements["power-on"].classList.toggle("active", bulb.on);
  elements["power-off"].classList.toggle("active", !bulb.on);
  for (const button of elements.scenes.querySelectorAll("button")) {
    button.classList.toggle("active", bulb.source === LightSource.scene && bulb.scene === Number(button.dataset.scene));
  }
}

function disconnected() {
  generation++;
  writer = null;
  reader = null;
  radioReady = false;
  relayPaired = false;
  connecting = false;
  pending.clear();
  elements["relay-name"].textContent = "Aucun objet connecte";
  elements["radio-state"].textContent = "Radio non verifiee";
  refreshControls();
}

function syncBulb(state) {
  Object.assign(bulb, {
    on: state.on, brightness: state.brightness, source: state.source, color: state.color,
    kelvin: state.kelvin, scene: state.scene, started: performance.now()
  });
  elements.brightness.value = state.brightness;
  elements["brightness-value"].textContent = `${state.brightness} %`;
  elements.kelvin.value = state.kelvin;
  elements["kelvin-value"].textContent = `${state.kelvin} K`;
  elements["bulb-color"].value = hex(state.color).toLowerCase();
  elements["bulb-color-value"].textContent = hex(state.color);
}

async function connect() {
  if (writer) {
    device.gatt.disconnect();
    return;
  }
  connecting = true;
  message();
  refreshControls();
  let selected = null;
  try {
    selected = await navigator.bluetooth.requestDevice({ filters: [{ services: [protocol.service] }] });
    device = selected;
    const attempt = ++generation;
    selected.addEventListener("gattserverdisconnected", () => {
      if (device === selected) { disconnected(); log("Connexion Bluetooth fermee"); }
    }, { once: true });
    const server = await selected.gatt.connect();
    const service = await server.getPrimaryService(protocol.service);
    const command = await service.getCharacteristic(protocol.commandCharacteristic);
    const statusReader = await service.getCharacteristic(protocol.statusCharacteristic);
    const status = protocol.decodeStatus(await statusReader.readValue());
    let bulbState = null;
    try {
      const bulbReader = await service.getCharacteristic(protocol.bulbCharacteristic);
      bulbState = protocol.decodeBulbState(await bulbReader.readValue());
    } catch {
      log("Etat de l'ampoule non lu (firmware plus ancien ?)");
    }
    if (attempt !== generation) { throw new Error("Connexion interrompue."); }
    writer = command;
    reader = statusReader;
    radioReady = status.radioReady;
    relayPaired = status.paired;
    offlineBulbPreview = false;
    if (bulbState) { syncBulb(bulbState); }
    elements["relay-name"].textContent = selected.name || `EnkiQuest-${status.deviceId}`;
    elements["radio-state"].textContent = radioReady ? `ESP-NOW actif / objet ${status.deviceId}` : "ESP-NOW indisponible";
    log(`Relais ${status.deviceId} connecte / ${relayPaired ? "mode ampoule" : "mode jeu"}`);
    if (!radioReady) { message("La radio du relais n'est pas disponible."); }
  } catch (error) {
    selected?.gatt?.disconnect();
    disconnected();
    if (error.name !== "NotFoundError") { message(error.message); }
  } finally {
    connecting = false;
    refreshControls();
  }
}

async function transmit(command, value, durationMs) {
  const currentGeneration = generation;
  const order = { command, session, sequence: ++sequence, durationMs, value };
  await writer.writeValueWithResponse(protocol.encode(order));
  for (let attempt = 0; attempt < 15; ++attempt) {
    if (currentGeneration !== generation || !reader) { throw new Error("Relais deconnecte."); }
    const status = protocol.decodeStatus(await reader.readValue());
    if (status.session === session && status.sequence === order.sequence) {
      radioReady = status.radioReady;
      relayPaired = status.paired;
      if (status.result === 5 || !status.radioReady) { throw new Error("Commande locale appliquee, mais diffusion radio en echec."); }
      if (status.result === 3) { throw new Error("Ignoree par le relais en mode jeu (diffusee quand meme). Passer en mode Ampoule ENKI."); }
      if (status.result !== 1 && status.result !== 2) { throw new Error("Commande refusee par le relais."); }
      return order;
    }
    await sleep(100);
  }
  throw new Error("Pas d'accuse du relais. Reception du groupe inconnue.");
}

// Orders are serialized; with coalesce, a queued order of the same command keeps only the latest value.
function send(label, command, value, { durationMs = 0, onSuccess, coalesce = false } = {}) {
  if (!protocol.validValue(command, value)) {
    message("Valeur invalide.");
    return;
  }
  if (!writer) {
    onSuccess?.();
    log(`${label} / apercu local, non envoye`);
    refreshControls();
    return;
  }
  const queued = coalesce ? pending.get(command) : null;
  if (queued) {
    Object.assign(queued, { label, value, durationMs, onSuccess });
    return;
  }
  const job = { label, command, value, durationMs, onSuccess };
  if (coalesce) { pending.set(command, job); }
  queue = queue.then(async () => {
    if (pending.get(command) === job) { pending.delete(command); }
    message();
    try {
      if (!writer || !radioReady) { throw new Error("Relais non connecte."); }
      const order = await transmit(job.command, job.value, job.durationMs);
      job.onSuccess?.();
      elements["last-ack"].textContent = `Ordre ${order.sequence} / relais OK`;
      log(`${job.label} / relais OK / reception du groupe non confirmee`);
    } catch (error) {
      message(error.message);
      log(`Echec ${job.label} : ${error.message}`);
    } finally {
      refreshControls();
    }
  });
}

function setBulb(changes) {
  Object.assign(bulb, changes);
  animation = null;
  if (!writer) { offlineBulbPreview = true; }
}

function sendAnimation(command) {
  if (command.id === Command.reset && !confirm("Remettre tous les objets a zero ?")) { return; }
  const timed = command.group === "animation" || command.id === Command.blackout;
  if (timed && !elements.persistent.checked && !elements.duration.checkValidity()) {
    elements.duration.reportValidity();
    return;
  }
  const durationMs = timed && !elements.persistent.checked ? Math.round(Number(elements.duration.value) * 1000) : 0;
  const value = parseInt(elements.color.value.slice(1), 16);
  send(command.label, command.id, value, {
    durationMs,
    onSuccess: () => {
      animation = timed ? { command: command.id, label: command.label, value, durationMs, started: performance.now() } : null;
    }
  });
}

function drawPixels(context, pixels, size) {
  const cell = size / 8;
  context.clearRect(0, 0, size, size);
  for (let index = 0; index < 64; ++index) {
    const color = pixels[index];
    const lift = (channel, off) => Math.round(off + channel * (255 - off) / 255);
    context.fillStyle = `rgb(${lift((color >>> 16) & 255, 42)} ${lift((color >>> 8) & 255, 59)} ${lift(color & 255, 51)})`;
    context.beginPath();
    context.arc((index % 8) * cell + cell / 2, Math.floor(index / 8) * cell + cell / 2, cell * 0.32, 0, Math.PI * 2);
    context.fill();
  }
}

for (const command of protocol.commands) {
  if (command.group !== "animation" && command.group !== "session") { continue; }
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.command = command.id;
  button.dataset.requires = "radio";
  const icon = document.createElement("i");
  icon.dataset.lucide = command.icon;
  icon.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.textContent = command.label;
  button.append(icon, label);
  button.addEventListener("click", () => sendAnimation(command));
  elements[command.group === "animation" ? "animations" : "session"].append(button);
}

for (const scene of protocol.scenes) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.scene = scene.id;
  button.dataset.requires = "bulb";
  button.title = scene.description;
  const thumbnail = document.createElement("canvas");
  thumbnail.width = 40;
  thumbnail.height = 40;
  thumbnail.setAttribute("aria-hidden", "true");
  drawPixels(thumbnail.getContext("2d"), scenes.render(scene.id, scene.id === 1 ? 20000 : scene.id === 2 ? 8000 : 6000), 40);
  const text = document.createElement("span");
  const name = document.createElement("strong");
  name.textContent = `${String(scene.id).padStart(2, "0")} ${scene.name}`;
  const description = document.createElement("small");
  description.textContent = scene.description;
  text.append(name, description);
  button.append(thumbnail, text);
  button.addEventListener("click", () => send(`Scene ${scene.id} ${scene.name}`, Command.scene, scene.id, {
    onSuccess: () => setBulb({ scene: scene.id, source: LightSource.scene, on: true, started: performance.now() })
  }));
  elements.scenes.append(button);
}

const applyColor = () => {
  const value = parseInt(elements["bulb-color"].value.slice(1), 16);
  send(`Couleur ${hex(value)}`, Command.color, value, {
    coalesce: true, onSuccess: () => setBulb({ color: value, source: LightSource.color, on: true })
  });
};
const applyWhite = () => {
  const value = Number(elements.kelvin.value);
  send(`Blanc ${value} K`, Command.white, value, {
    coalesce: true, onSuccess: () => setBulb({ kelvin: value, source: LightSource.white, on: true })
  });
};
elements["mode-bulb"].addEventListener("click", () => send("Mode ampoule", Command.pair, 1, { onSuccess: () => { animation = null; } }));
elements["mode-game"].addEventListener("click", () => {
  if (!confirm("Repasser tous les objets en mode jeu ? Le jeu redemarre verrouille.")) { return; }
  send("Mode jeu", Command.pair, 0, { onSuccess: () => { animation = null; } });
});
elements["power-on"].addEventListener("click", () => send("Allumer", Command.power, 1, { onSuccess: () => setBulb({ on: true }) }));
elements["power-off"].addEventListener("click", () => send("Eteindre", Command.power, 0, { onSuccess: () => setBulb({ on: false }) }));
elements.brightness.addEventListener("input", () => { elements["brightness-value"].textContent = `${elements.brightness.value} %`; });
elements.brightness.addEventListener("change", () => {
  const value = Number(elements.brightness.value);
  send(`Intensite ${value} %`, Command.brightness, value, { coalesce: true, onSuccess: () => setBulb({ brightness: value }) });
});
elements["bulb-color"].addEventListener("input", () => { elements["bulb-color-value"].textContent = elements["bulb-color"].value.toUpperCase(); });
elements["bulb-color"].addEventListener("change", applyColor);
elements["apply-color"].addEventListener("click", applyColor);
elements.kelvin.addEventListener("input", () => { elements["kelvin-value"].textContent = `${elements.kelvin.value} K`; });
elements.kelvin.addEventListener("change", applyWhite);
elements["apply-white"].addEventListener("click", applyWhite);
globalThis.lucide?.createIcons();
elements.connect.addEventListener("click", connect);
elements.color.addEventListener("input", () => { elements["color-value"].textContent = elements.color.value.toUpperCase(); });
elements.persistent.addEventListener("change", () => { elements.duration.disabled = elements.persistent.checked; });
if (!isSecureContext) { message("Connexion securisee requise : HTTPS ou localhost."); }
else if (!navigator.bluetooth) { message("Web Bluetooth indisponible dans ce navigateur. Ouvrir avec Chrome Windows ou Android."); }
refreshControls();

const context = elements.matrix.getContext("2d");

function animationFrame(command, value, elapsed) {
  const pixels = new Array(64).fill(0);
  for (let index = 0; index < 64; ++index) {
    if (command === Command.solid) { pixels[index] = value; }
    else if (command === Command.pulse) { pixels[index] = scenes.dim(value, 0.05 + 0.95 * (1 - Math.abs((elapsed % 1600) / 800 - 1))); }
    else if (command === Command.rainbow) { pixels[index] = scenes.hsv(elapsed / 3072 + (index % 8) / 16 + Math.floor(index / 8) / 32, 1, 1); }
    else if (command === Command.celebrate) {
      const doubledX = (index % 8) * 2 - 7;
      const doubledY = Math.floor(index / 8) * 2 - 7;
      if (Math.floor((doubledX ** 2 + doubledY ** 2) / 8) === Math.floor(elapsed / 100) % 8) { pixels[index] = value; }
    }
  }
  return pixels;
}

function bulbFrame(now) {
  if (!bulb.on || bulb.brightness === 0) { return new Array(64).fill(0); }
  const base = bulb.source === LightSource.scene ? scenes.render(bulb.scene, now - bulb.started)
    : new Array(64).fill(bulb.source === LightSource.color ? bulb.color : scenes.kelvinToRgb(bulb.kelvin));
  return base.map((pixel) => scenes.dim(pixel, bulb.brightness / 100));
}

function gameFrame() {
  const pixels = new Array(64).fill(0);
  pixels[27] = 0xff5000;
  pixels[49] = 0x0088ff;
  return pixels;
}

function bulbLabel() {
  if (!bulb.on) { return "Ampoule eteinte"; }
  if (bulb.source === LightSource.scene) { return `Scene ${bulb.scene} / ${protocol.scenes[bulb.scene - 1].name}`; }
  return bulb.source === LightSource.color ? `Couleur ${hex(bulb.color)}` : `Blanc ${bulb.kelvin} K`;
}

function paint(now) {
  let pixels;
  let name;
  let detail;
  const running = animation && (animation.durationMs === 0 || now - animation.started < animation.durationMs);
  if (running) {
    pixels = animationFrame(animation.command, animation.value, now - animation.started);
    name = animation.label;
    detail = animation.durationMs ? `${((animation.durationMs - (now - animation.started)) / 1000).toFixed(1)} s` : "Continu";
  } else if (writer ? relayPaired : offlineBulbPreview) {
    pixels = bulbFrame(now);
    name = bulbLabel();
    detail = `${bulb.brightness} %`;
  } else {
    pixels = gameFrame();
    name = "Jeu";
    detail = writer ? "Mode jeu" : "Apercu";
  }
  drawPixels(context, pixels, 320);
  elements["preview-name"].textContent = name;
  elements["preview-duration"].textContent = detail;
  requestAnimationFrame(paint);
}
requestAnimationFrame(paint);