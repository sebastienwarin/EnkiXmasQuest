// Browser-only checks against the real DOM/CSS served by Preview-ControlCenter.cjs.
function check(condition, message) {
  if (!condition) throw new Error(message);
}

const $ = (id) => document.getElementById(id);
const style = (element, pseudo) => getComputedStyle(element, pseudo);
const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

export function verifyFinalOrientationCounter({ validated = 34, expected = 65 } = {}) {
  const count = $("final-buddy-count");
  const total = $("final-buddy-total");
  const counter = $("final-buddy-counter");
  const message = $("final-progress-message");
  const bar = $("final-progress-bar");
  const tree = $("final-tree");
  check(count.textContent === String(validated) && total.textContent === String(expected),
    `Counter must show authoritative ${validated}/${expected}`);
  check($("final-buddy-label").textContent === "Buddies validés", "Keep the requested Buddy label");

  const counterBounds = counter.getBoundingClientRect();
  check(counterBounds.right <= bar.getBoundingClientRect().right + 1,
    "Counter must remain inside the progress width");
  check(counterBounds.left >= message.getBoundingClientRect().right,
    "Counter must stay to the right of the progress message");
  check(counterBounds.bottom <= bar.getBoundingClientRect().top,
    "Counter must remain above the bar");
  check(!overlaps(counterBounds, tree.getBoundingClientRect()), "Counter must not cover the tree");
  check(!overlaps(counterBounds, message.getBoundingClientRect()), "Counter must not overlap the message");
  check(!overlaps(counterBounds, bar.getBoundingClientRect()), "Counter must not overlap the bar");
  check(parseFloat(style(count).fontSize) > parseFloat(style(total).fontSize),
    "Validated count must be more prominent than the total");
  return { validated, expected, viewport: `${innerWidth}x${innerHeight}` };
}

export function verifyFinalClimax() {
  check($("final-section").dataset.effect === "climax", "Live PHOTO/replay must retain the initial climax");
  const title = $("final-heading-one").getAnimations();
  const entrance = title.find((animation) => animation.animationName === "final-title-entrance");
  const subtitle = $("final-instruction").getAnimations()
    .find((animation) => animation.animationName === "final-subtitle-in");
  check(entrance && subtitle, "Title and subtitle must have entrance animations");
  check(subtitle.effect.getTiming().delay - entrance.effect.getTiming().delay === 650,
    "Subtitle must arrive 650ms after the title");
  check(document.querySelectorAll(".final-firework i").length === 36, "Climax particles must remain intact");
  check(document.querySelector(".final-firework i").getAnimations()
    .some((animation) => animation.animationName === "final-firework"), "Initial fireworks must still animate");
  const saved = title.map((animation) => ({ animation, time: animation.currentTime, state: animation.playState }));
  try {
    title.forEach((animation) => { animation.pause(); animation.currentTime = 0; });
    check(+style($("final-heading-one")).opacity >= .6, "Title must remain readable at entrance start");
    check(style($("final-heading-one")).transform !== "none", "Title must start slightly below its final position");
    title.forEach((animation) => { animation.currentTime = 1200; });
    const transform = style($("final-heading-one")).transform;
    check(transform === "none" || new DOMMatrix(transform).m42 === 0, "Title must finish its upward entrance");
    check(+style($("final-heading-one")).opacity === 1, "Title must finish fully visible");
  } finally {
    saved.forEach(({ animation, time, state }) => {
      animation.currentTime = time;
      if (state === "running") animation.play();
    });
  }
  return { effect: "climax", subtitleDelayMs: 650 };
}

export function verifyFinalAmbient({ reduced = false, early = false } = {}) {
  const section = $("final-section");
  const heading = $("final-heading-one");
  check(section.dataset.effect !== "climax", "Reload/ambient must not replay historical entrances");
  check(!heading.getAnimations().some((animation) => animation.animationName === "final-title-entrance"),
    "No historical title entrance");
  check(section.dataset.ambient === (early ? "" : "true"), "Ambient eligibility must follow PHOTO history");
  check($("final-lights").children.length === 70, "Keep all 70 tree positions");
  const particles = [...document.querySelectorAll(".final-firework i")];
  const glitter = [...$("final-glitter").children];
  check(particles.length === 36 && glitter.length === 28, "Fixed, bounded particle pools");
  if (reduced || early) {
    check(style($("final-glitter")).display === "none", "No glitter rain in reduced motion/early TREE");
    check(particles.every((particle) => +style(particle).opacity === 0 || reduced),
      "Early TREE must have no fireworks");
    if (reduced) {
      check(style(heading).animationName === "none" && +style(heading).opacity === 1,
        "Reduced-motion title must be immediately readable");
      check(style(document.querySelector(".final-effects")).display === "none", "Reduced-motion hides fireworks");
    } else {
      check(heading.textContent !== "JOYEUX NOËL ENKI !", "Early TREE must not invent the final title");
    }

    return { reduced, early, fireworks: 36, glitter: 28 };
  }

  const animations = section.getAnimations({ subtree: true });
  const titleNames = heading.getAnimations().map((animation) => animation.animationName);
  check(titleNames.includes("final-title-glow") && titleNames.includes("final-title-sheen"),
    "Keep the continuous halo and sheen");
  for (const [index, name] of ["one", "two", "three"].entries()) {
    const timing = document.querySelector(`.firework-${name} i`).getAnimations()[0].effect.getTiming();
    check(timing.duration === 9000 && timing.delay === index * 3000,
      "Three existing groups must produce a burst every three seconds");
  }
  const saved = animations.map((animation) => ({ animation, time: animation.currentTime, state: animation.playState }));
  function seek(ms) {
    animations.forEach((animation) => { animation.pause(); animation.currentTime = ms; });
  }
  let lastBurst = 0;
  let maxGap = 0;
  let visibleSamples = 0;
  const positions = new Set();
  const sizes = new Set();
  const sheens = new Set();
  let sparkVisible = false;
  const rainPositions = new Set();
  try {
    // Seek actual browser CSS animations over five minutes, not just eligibility flags.
    for (let ms = 250; ms <= 300000; ms += 250) {
      seek(ms);
      const visible = particles.filter((particle) => +style(particle).opacity >= .15);
      if (visible.length >= 9) {
        maxGap = Math.max(maxGap, ms - lastBurst);
        lastBurst = ms;
        visibleSamples += 1;
        check(visible.every((particle) => parseFloat(style(particle).width) >= 3),
          "Ambient explosions must retain visibly sized particles at desktop resolution");
        visible.forEach((particle) => {
          const group = style(particle.parentElement);
          positions.add(`${group.left}:${group.top}`);
          sizes.add(group.transform);
        });
      }
      check(ms - lastBurst <= 4000, `Fireworks absent for over four seconds at ${ms}ms`);
      check(glitter.some((particle) => +style(particle).opacity >= .25), "Rain must remain visible");
      rainPositions.add(style(glitter[0]).top);
      sheens.add(style(heading).backgroundPosition);
      sparkVisible ||= +style(document.querySelector(".final-copy"), "::before").opacity > .5;
      check(style(heading).transform === "none", "Ambient title must not keep moving");
    }
    check(positions.size >= 5 && sizes.size >= 3, "Vary explosion positions and sizes");
    check(sheens.size > 3 && sparkVisible, "Title must keep its sheen and decorative sparks");
    check(rainPositions.size > 20, "Glitter must actually descend");
    check($("final-glitter").children.length === 28 && particles.every((particle) => particle.isConnected),
      "No particle accumulation/removal after five simulated minutes");
    const timing = heading.getAnimations().find((animation) => animation.animationName === "final-title-sheen")
      .effect.getTiming();
    check(timing.duration >= 5000 && timing.duration <= 8000, "Title sheen cadence must be 5–8 seconds");
    return { simulatedMs: 300000, maxGapMs: maxGap, visibleSamples, positions: positions.size,
      sizes: sizes.size, fireworks: particles.length, glitter: glitter.length, sheenMs: timing.duration };
  } finally {
    saved.forEach(({ animation, time, state }) => {
      animation.currentTime = time;
      if (state === "running") animation.play();
    });
  }
}

export async function verifyFinalLive() {
  const groups = new Set();
  const rainPositions = new Set();
  const sheens = new Set();
  for (let sample = 0; sample < 24; sample += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    document.querySelectorAll(".final-firework").forEach((group) => {
      if ([...group.children].filter((particle) => +style(particle).opacity >= .15).length >= 9) {
        groups.add(group.className);
      }
    });
    rainPositions.add(style($("final-glitter").firstElementChild).top);
    sheens.add(style($("final-heading-one")).backgroundPosition);
  }
  check(groups.size === 3, "All three gerbes must recur under the real browser clock");
  check(rainPositions.size > 10 && sheens.size > 3, "Rain and title sheen must move in a live window");
  return { observedMs: 12000, visibleGroups: groups.size, rainPositions: rainPositions.size, sheens: sheens.size };
}
