import { finalGarlandLevel, finalMoment, finalVisualTarget } from "./final-state.mjs";

const svgNs = "http://www.w3.org/2000/svg";
const cascadeMs = 1600;
const frameMs = 32;
const effectMs = 6000;

const rows = [
  [746, 204, 13], [680, 184, 12], [614, 164, 10],
  [548, 144, 9], [482, 124, 8], [416, 103, 6],
  [350, 82, 5], [284, 60, 4], [218, 37, 3],
];

export const finalBulbPositions = rows.flatMap(([y, width, count], row) =>
  Array.from({ length: count }, (_, index) => {
    const column = index % 2 === 0 ? index / 2 : count - 1 - (index - 1) / 2;
    return {
      x: 310 - width + 2 * width * column / Math.max(1, count - 1),
      y: y + [0, -6, 5, -3, 7, -5][column % 6],
      tone: (row * 2 + column * 5) % 6,
    };
  }));

export function createVisualProgress({ now, schedule, cancel, onFrame }) {
  let value = 0;
  let target = 0;
  let from = 0;
  let started = 0;
  let deadline = 0;
  let timer;

  function evaluate(time) {
    if (timer === undefined) return;
    const fraction = Math.min(1, Math.max(0, (time - started) / (deadline - started)));
    const next = fraction === 1 ? target : Math.floor(from + (target - from) * fraction);
    if (next !== value) {
      value = next;
      onFrame(value, true);
    }
  }

  function tick() {
    evaluate(now());
    timer = undefined;
    if (value < target) timer = schedule(tick, frameMs);
  }

  function stop() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    if (value !== target) {
      value = target;
      onFrame(value, false);
    }
  }

  return {
    get value() { return value; },
    get target() { return target; },
    stop,
    setTarget(next, animate) {
      const time = now();
      evaluate(time);
      if (!animate || next <= value) {
        if (timer !== undefined) cancel(timer);
        timer = undefined;
        target = next;
        if (value !== target) {
          value = target;
          onFrame(value, false);
        }
        return;
      }
      if (next === target && timer !== undefined) return;
      if (timer === undefined || time >= deadline) {
        if (timer !== undefined) cancel(timer);
        timer = undefined;
        deadline = time + cascadeMs;
      }
      from = value;
      target = next;
      started = time;
      if (timer === undefined) timer = schedule(tick, frameMs);
    },
  };
}

export function updateFinalProgress(final, $) {
  const completion = final.expected === 0 ? 0 :
    100 * (final.validated + final.resolved_count) / final.expected;
  const message = completion >= 100 ? "Toutes les lumières sont réunies !" :
    completion >= 75 ? "Encore un peu de magie…" :
    completion >= 50 ? "Le sapin prend vie !" :
    completion >= 25 ? "Les premières lumières brillent !" : "La magie s’éveille…";
  const width = `${completion}%`;
  if ($("final-progress-fill").style.width !== width) $("final-progress-fill").style.width = width;
  $("final-progress-bar").setAttribute("aria-valuenow", String(completion));
  if ($("final-progress-message").textContent !== message) $("final-progress-message").textContent = message;
  $("final-buddy-count").textContent = String(final.validated);
  $("final-buddy-total").textContent = String(final.expected);
  $("final-progress").hidden = final.stage !== "ORIENTATION";
}

export function createFinalScene({ $, preference, now, setTimeout, clearTimeout }) {
  let final;
  let clockAt = 0;
  let lights = [];
  let lightClasses = [];
  let pulsing = [];
  let lastVisual = 0;
  let lastMoment = "";
  let lastVisibility = "";
  let effectTimer;
  let instantTimer;
  const progress = createVisualProgress({
    now,
    schedule: setTimeout,
    cancel: clearTimeout,
    onFrame: (value, animate) => renderLights(value, animate),
  });

  function svgElement(tag, attributes) {
    const element = document.createElementNS(svgNs, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    return element;
  }

  function makeLights() {
    if (lights.length) return;
    lights = finalBulbPositions.map(({ x, y }) => {
      const light = svgElement("g", { transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` });
      light.append(svgElement("circle", { class: "final-bulb-halo", r: 17 }),
        svgElement("circle", { class: "final-bulb-lamp", r: 6.4 }),
        svgElement("circle", { class: "final-bulb-glint", cx: -1.7, cy: -2.1, r: 1.8 }));
      return light;
    });
    lightClasses = Array(lights.length).fill("");
    pulsing = Array(lights.length).fill(false);
    $("final-lights").append(...lights);
    const glitter = Array.from({ length: 28 }, (_, index) => {
      const particle = document.createElement("i");
      particle.style.setProperty("--glitter-left", `${(index * 37 % 100) + .5}%`);
      particle.style.setProperty("--glitter-size", `${.16 + (index % 3) * .05}`);
      particle.style.setProperty("--glitter-duration", `${11 + index % 7}s`);
      particle.style.setProperty("--glitter-delay", `${-(index * 2.7)}s`);
      particle.style.setProperty("--glitter-color", ["#ffda78", "#fffaf0", "#ec5959", "#69c994"][index % 4]);
      return particle;
    });
    $("final-glitter").append(...glitter);
  }

  function renderLights(value, animate = false) {
    if (!final || !lights.length) return;
    lights.forEach((light, index) => {
      if (animate && index >= lastVisual && index < value) pulsing[index] = true;
      if (index >= value) pulsing[index] = false;
      const assisted = index >= final.bulbs && index < value;
      const name = `final-bulb tone-${finalBulbPositions[index].tone}` +
        (index < value ? " on" : "") + (assisted ? " assisted" : "") + (pulsing[index] ? " igniting" : "");
      if (name !== lightClasses[index]) {
        light.setAttribute("class", name);
        lightClasses[index] = name;
      }
    });
    lastVisual = value;
    const level = finalGarlandLevel(final, value);
    ["low", "middle", "high"].forEach((name, index) =>
      $(`final-garland-${name}`).classList.toggle("lit", level > index));
    if ($("final-section").dataset.level !== String(level)) $("final-section").dataset.level = String(level);
    if ($("final-section").dataset.visualB !== String(value)) $("final-section").dataset.visualB = String(value);
  }

  function clearPulses() {
    pulsing.fill(false);
    renderLights(progress.value);
  }

  function stopEffect() {
    if (effectTimer !== undefined) clearTimeout(effectTimer);
    effectTimer = undefined;
    $("final-section").dataset.effect = "";
  }

  function setInstant(enabled) {
    if (instantTimer !== undefined) clearTimeout(instantTimer);
    instantTimer = undefined;
    $("screen").dataset.finalInstant = enabled ? "true" : "";
    if (enabled) {
      instantTimer = setTimeout(() => {
        instantTimer = undefined;
        $("screen").dataset.finalInstant = "";
      }, 100);
    }
  }

  function playEffect(kind, offset) {
    stopEffect();
    if (preference.matches) return;
    const section = $("final-section");
    section.style.setProperty("--final-effect-offset", `-${Math.floor(offset)}ms`);
    void section.offsetWidth;
    section.dataset.effect = kind;
    effectTimer = setTimeout(stopEffect, Math.max(0, effectMs - offset));
  }

  function configureCopy() {
    const copy = {
      PODIUM: ["Bravo à toutes les équipes !", "", ""],
      REVEAL: ["Mais il reste une dernière mission…", "Ensemble, illuminons Noël !", ""],
      ORIENTATION: ["La magie est entre vos mains !", "", "Redresse ton Pixel Buddy pour illuminer le sapin !"],
      COUNTDOWN: ["Toutes les lumières sont réunies…", "Il ne reste qu’une dernière étincelle !", ""],
      PHOTO: ["JOYEUX NOËL ENKI !", "", "Merci à tous !"],
      TREE: final.climax_started_at == null
        ? ["Ensemble, illuminons Noël !", "", ""]
        : ["JOYEUX NOËL ENKI !", "", "Merci à tous !"],
    }[final.stage];
    $("final-heading-one").textContent = copy[0];
    $("final-heading-two").textContent = copy[1];
    $("final-instruction").textContent = copy[2];
    $("final-instruction").hidden = !copy[2];
    $("final-section").dataset.stage = final.stage;
    $("screen").dataset.finalStage = final.stage;
  }

  function setSectionVisibility(podiumVisible, finalVisible) {
    const key = `${podiumVisible}:${finalVisible}`;
    if (key === lastVisibility) return;
    lastVisibility = key;
    $("race-section").setAttribute("aria-hidden", podiumVisible ? "false" : "true");
    $("stage-panel").setAttribute("aria-hidden", podiumVisible ? "false" : "true");
    $("final-section").setAttribute("aria-hidden", finalVisible ? "false" : "true");
  }

  function renderMoment() {
    if (!final) return;
    const moment = finalMoment(final, clockAt, now());
    const section = $("final-section");
    const key = `${final.stage}:${moment.message}:${moment.countdown}`;
    if (key !== lastMoment) {
      lastMoment = key;
      section.dataset.message = String(moment.message);
      $("final-heading-one").setAttribute("aria-hidden", moment.message === 1 || moment.countdown !== null ? "true" : "false");
      $("final-heading-two").setAttribute("aria-hidden", moment.message === 1 && moment.countdown === null ? "false" : "true");
      $("final-countdown").hidden = moment.countdown === null;
      $("final-countdown").textContent = moment.countdown === 0 ? "La magie arrive…" :
        moment.countdown === null ? "" : String(moment.countdown);
      section.dataset.countdown = moment.countdown === null ? "" : moment.countdown === 0 ? "waiting" : "number";
    }

    if (final.stage === "PODIUM") {
      const fade = preference.matches ? 1 : Math.min(1, Math.max(0, (moment.fraction - 0.03) / 0.38));
      const entrance = preference.matches ? 1 : Math.min(1, Math.max(0, (moment.fraction - 0.48) / 0.35));
      $("race-section").style.opacity = String(1 - fade);
      $("stage-panel").style.opacity = String(1 - fade);
      section.style.opacity = String(entrance);
      setSectionVisibility(fade < 1, entrance > 0);
    } else {
      $("race-section").style.opacity = "";
      $("stage-panel").style.opacity = "";
      section.style.opacity = "";
      setSectionVisibility(true, true);
    }
  }

  function updateProgress() {
    updateFinalProgress(final, $);
  }

  function interrupt(suppressTransitions = true) {
    if (suppressTransitions && final) setInstant(true);
    progress.stop();
    stopEffect();
    clearPulses();
    renderMoment();
  }

  function reset() {
    interrupt();
    setInstant(false);
    final = undefined;
    progress.setTarget(0, false);
    lastVisual = 0;
    lastMoment = "";
    $("screen").dataset.finalStage = "";
    $("final-section").dataset.stage = "";
    $("final-section").dataset.climax = "";
    $("final-section").dataset.ambient = "";
    $("final-progress").hidden = true;
    $("final-progress-fill").style.width = "0%";
    $("final-progress-bar").setAttribute("aria-valuenow", "0");
    $("race-section").style.opacity = "";
    $("stage-panel").style.opacity = "";
    $("final-section").style.opacity = "";
    setSectionVisibility(true, true);
  }

  function update(value, change) {
    if (!value) {
      if (final) reset();
      return;
    }
    const first = !final || change.sessionChanged;
    const hadClimax = Boolean(final && (final.stage === "PHOTO" ||
      (final.stage === "TREE" && final.climax_started_at != null)));
    if (first || change.stageChanged || change.replay || !change.healthy) {
      setInstant(first || !change.healthy || preference.matches);
      interrupt(false);
      if (first) {
        final = undefined;
        progress.setTarget(0, false);
        lastVisual = 0;
        lastMoment = "";
      }
    }
    final = value;
    const climaxStarted = value.stage === "PHOTO" ||
      (value.stage === "TREE" && value.climax_started_at != null);
    clockAt = change.clockAt;
    makeLights();
    if (first || change.stageChanged || hadClimax !== climaxStarted) configureCopy();
    $("final-section").dataset.climax = climaxStarted ? "true" : "";
    $("final-section").dataset.ambient = climaxStarted ? "true" : "";
    updateProgress();
    const animate = !first && change.healthy && !preference.matches &&
      ((!change.stageChanged && value.stage === "ORIENTATION") ||
       (change.stageChanged && value.stage === "COUNTDOWN"));
    progress.setTarget(finalVisualTarget(value), animate);
    renderLights(progress.value);
    renderMoment();
    if (change.climax) playEffect("climax", Math.min(effectMs, finalMoment(value, clockAt, now()).elapsed));
    else if (change.replay) playEffect(climaxStarted ? "climax" : "wave", 0);
  }

  return { update, tick: renderMoment, interrupt, reset, get visualB() { return progress.value; } };
}
