const movementMs = 360;
const startMs = 650;
const celebrationMs = 6000;
const fadeMs = 350;
const sceneFadeMs = 450;

export function createRaceAnimations({ $, preference, setTimeout, clearTimeout, onCelebrationEnd }) {
  const animations = new Map();
  let startTimer;
  let fadeTimer;
  let celebrationTimer;
  let celebrationKey;
  let celebrationSignature;

  function cancelElement(element) {
    const animation = animations.get(element);
    if (!animation) return;
    animations.delete(element);
    animation.cancel();
  }

  function stopMotion() {
    for (const animation of animations.values()) animation.cancel();
    animations.clear();
    $("race-transition-layer").hidden = true;
    if ($("race-section").dataset.fading === "true") {
      $("race-section").dataset.fading = "";
      if ($("race-section").dataset.view === "C") $("race-overview").hidden = true;
    }
  }

  function animate(element, keyframes, options, onRelease) {
    if (preference.matches) return;
    cancelElement(element);
    const animation = element.animate(keyframes, options);
    animations.set(element, animation);
    const release = () => {
      if (animations.get(element) !== animation) return;
      animations.delete(element);
      if (onRelease) onRelease();
    };
    animation.onfinish = release;
    animation.oncancel = release;
  }

  function captureScene(scene) {
    if (preference.matches || !["A", "B", "C", "D"].includes(scene) || $("race-section").hidden) return null;
    const section = $("race-section").getBoundingClientRect();
    const elements = scene === "D" ? [$("race-standing-panel"), $("race-next-panel")]
      : Array.from($("race-lanes").children);
    const shapes = elements.slice(0, 2).map((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left - section.left, top: rect.top - section.top, width: rect.width, height: rect.height };
    }).filter((rect) => rect.width > 0 && rect.height > 0);
    return shapes.length ? { scene, shapes } : null;
  }

  function crossfade(frame) {
    if (!frame || preference.matches) return;
    const layer = $("race-transition-layer");
    frame.shapes.forEach((rect, index) => {
      const shape = $(`race-transition-shape-${index + 1}`);
      shape.hidden = false;
      for (const name of ["left", "top", "width", "height"]) shape.style[name] = `${rect[name]}px`;
    });
    for (let index = frame.shapes.length; index < 2; index += 1) {
      $(`race-transition-shape-${index + 1}`).hidden = true;
    }
    layer.dataset.from = frame.scene;
    layer.hidden = false;
    animate(layer, [{ opacity: 0.5 }, { opacity: 0 }], {
      duration: sceneFadeMs, easing: "ease-out",
    }, () => { layer.hidden = true; });
    const incoming = $("race-section").dataset.view === "D"
      ? [$("race-standing-panel"), $("race-next-panel")] : [$("race-lanes")];
    for (const element of [$("race-heading"), ...incoming]) {
      animate(element, [{ opacity: 0.86 }, { opacity: 1 }], {
        duration: sceneFadeMs, easing: "ease-out",
      });
    }
  }

  function snow(traveller) {
    const flakes = traveller.children[1].children;
    Array.from(flakes).forEach((flake, index) => {
      animate(flake, [
        { opacity: 0.8, transform: "translate(0, 0) scale(.8)" },
        { opacity: 0, transform: `translate(${-8 - index * 6}px, ${-3 - index * 4}px) scale(.4)` },
      ], { duration: 300 + index * 45, easing: "ease-out" });
    });
  }

  function tilt(traveller) {
    animate(traveller.children[0], [
      { transform: "rotate(0deg)" },
      { transform: "rotate(-2deg)", offset: 0.45 },
      { transform: "rotate(0deg)" },
    ], { duration: movementMs, easing: "ease-in-out" });
    snow(traveller);
  }

  function position(traveller, progress, animated) {
    const target = `${progress * 10}%`;
    if (traveller.style.left === target) return;
    const from = animated && !preference.matches ? traveller.getBoundingClientRect().left : 0;
    cancelElement(traveller);
    traveller.style.left = target;
    if (!animated || preference.matches) return;
    const distance = Math.min(0, from - traveller.getBoundingClientRect().left);
    if (distance < -0.1) {
      animate(traveller, [
        { transform: `translateX(calc(-94.1% + ${distance}px))` },
        { transform: "translateX(-94.1%)" },
      ], { duration: movementMs, easing: "cubic-bezier(.22,.61,.36,1)" });
      tilt(traveller);
    }
  }

  function confirm(slot) {
    animate(slot, [
      { boxShadow: "0 0 0 2px #d9f5e0, 0 0 14px #9ed4ae99" },
      { boxShadow: "0 0 0 0 transparent, 0 0 0 transparent" },
    ], { duration: 260, easing: "ease-out" });
  }

  function reveal(glyph) {
    animate(glyph, [{ opacity: 0.65 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
  }

  function nearFinish(finish) {
    animate(finish, [{ opacity: 0.65 }, { opacity: 1 }], { duration: 350, easing: "ease-out" });
  }

  function start() {
    if (startTimer !== undefined) clearTimeout(startTimer);
    $("race-start-signal").hidden = false;
    $("race-section").dataset.starting = "true";
    Array.from($("race-lanes").children).forEach((card) => tilt(card.children[1].children[0]));
    startTimer = setTimeout(() => {
      startTimer = undefined;
      $("race-start-signal").hidden = true;
      $("race-section").dataset.starting = "";
    }, startMs);
  }

  function celebrate(key, outcome, signature) {
    if (!["ten", "timeout", "tie"].includes(outcome)) return false;
    celebrationKey = key;
    celebrationSignature = signature;
    $("race-section").dataset.celebrating = outcome;
    if (outcome === "ten") {
      const winner = Array.from($("race-lanes").children).find((card) => card.classList.contains("winner"));
      if (winner) snow(winner.children[1].children[0]);
    }
    fadeTimer = setTimeout(() => {
      fadeTimer = undefined;
      if (!preference.matches) {
        $("race-section").dataset.fading = "true";
        $("race-overview").hidden = false;
      }
    }, celebrationMs - fadeMs);
    celebrationTimer = setTimeout(() => {
      celebrationTimer = undefined;
      celebrationKey = undefined;
      celebrationSignature = undefined;
      $("race-section").dataset.celebrating = "";
      $("race-section").dataset.fading = "";
      onCelebrationEnd(key);
    }, celebrationMs);
    return true;
  }

  function cancel() {
    const wasCelebrating = celebrationKey !== undefined;
    if (startTimer !== undefined) clearTimeout(startTimer);
    if (fadeTimer !== undefined) clearTimeout(fadeTimer);
    if (celebrationTimer !== undefined) clearTimeout(celebrationTimer);
    startTimer = undefined;
    fadeTimer = undefined;
    celebrationTimer = undefined;
    celebrationKey = undefined;
    celebrationSignature = undefined;
    stopMotion();
    $("race-start-signal").hidden = true;
    $("race-section").dataset.starting = "";
    $("race-section").dataset.celebrating = "";
    $("race-section").dataset.fading = "";
    return wasCelebrating;
  }

  return {
    get celebrationKey() { return celebrationKey; },
    get celebrationSignature() { return celebrationSignature; },
    captureScene, crossfade, position, confirm, reveal, nearFinish, start, celebrate, cancel, stopMotion,
  };
}
