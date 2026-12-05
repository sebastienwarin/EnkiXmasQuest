function check(condition, message) {
  if (!condition) throw new Error(message);
}

const $ = (id) => document.getElementById(id);
const style = (element, pseudo) => getComputedStyle(element, pseudo);
const visible = (element) => element.getClientRects().length > 0 && style(element).visibility !== "hidden";

export function verifyRaceLayout() {
  const section = $("race-section");
  const view = section.dataset.view;
  const footer = $("phase-nav").getBoundingClientRect();
  const sectionRect = section.getBoundingClientRect();
  check(["A", "B", "C", "D"].includes(view), `Unexpected race view: ${view}`);
  check(sectionRect.bottom <= footer.top + 2, "Race content must not overlap chapter navigation");
  check($("phase-nav").querySelectorAll("[data-phase]").length === 3, "Keep the three chapters");
  check(document.querySelector(".brand img").naturalWidth > 0, "The ENKI logo must load");
  check(document.querySelector(".brand h1").textContent === "Le grand sapin connecté", "Keep the shared title");

  const texts = section.querySelectorAll([
    "#race-summary", "#race-status", "#race-caption", "#race-tag", "#race-clock", "#race-result",
    "#race-notice", "#race-standing-title", "#race-next-title", "#race-recap",
    ".race-team h3", ".race-progress", ".race-total", ".race-standing-team strong",
    ".race-standing-total", ".race-standing-played", ".race-next strong", ".race-next p",
    ".race-podium-place strong", ".race-podium-place > b",
  ].join(","));
  let checked = 0;
  for (const element of texts) {
    if (!element.textContent.trim() || !visible(element)) continue;
    const range = document.createRange();
    range.selectNodeContents(element);
    for (const rect of range.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      check(rect.left >= -1 && rect.right <= innerWidth + 1 &&
        rect.top >= -1 && rect.bottom <= footer.top + 2,
      `Text outside the visible race area: ${element.textContent}`);
    }
    if (["hidden", "clip"].includes(style(element).overflowX)) {
      check(element.scrollWidth <= element.clientWidth + 1, `Truncated text: ${element.textContent}`);
    }
    checked += 1;
  }
  check(checked > 3, "The public race text must be visible");

  if (view === "D") {
    check(visible($("race-standing-title")), "The standings title must be visible");
    check(style($("race-status"), "::first-line").fontSize === style($("race-status")).fontSize,
      "The whole standings title must use the same size");
    check($("race-standings").children.length === 10, "Show all ten official standings");
    if ($("race-standing-title").textContent === "Classement final") {
      check($("race-status").textContent === "Le championnat est terminé !", "Final status must be explicit");
      check($("race-podium").children.length === 3, "Keep the final podium");
    }
  } else {
    check($("race-lanes").children.length === 2, "Keep both lanes");
    if (view !== "A") check(section.querySelectorAll(".race-slot").length === 20, "Keep all twenty slots");
  }
  return { view, width: innerWidth, height: innerHeight, checkedTexts: checked };
}

export function verifyRaceTransition(from) {
  const layer = $("race-transition-layer");
  const animation = layer.getAnimations().find((item) => item.effect.getTiming().duration === 450);
  check(!layer.hidden && layer.dataset.from === from && animation, `Missing ${from} crossfade`);
  check(layer.getAttribute("aria-hidden") === "true" && style(layer).pointerEvents === "none",
    "Outgoing decoration must not block or duplicate official content");
  check(!layer.textContent.trim(), "Outgoing decoration must not retain old scores or names");
  const incoming = $("race-heading").getAnimations().find((item) => item.effect.getTiming().duration === 450);
  check(incoming && incoming.effect.getKeyframes()[0].opacity >= 0.86, "New official text must be readable immediately");
  return { from, durationMs: animation.effect.getTiming().duration };
}

export function verifyRaceParticlesClear() {
  const targets = $("race-section").querySelectorAll([
    "#race-status", "#race-result", "#race-caption", ".race-team h3", ".race-progress", ".race-total",
    ".race-glyph", ".race-slot-number", ".race-slot-label", ".race-tag",
  ].join(","));
  const occupied = [];
  for (const target of targets) {
    if (!visible(target)) continue;
    const range = document.createRange();
    range.selectNodeContents(target);
    const rects = target.classList.contains("race-glyph") ? target.getClientRects() : range.getClientRects();
    for (const rect of rects) {
      if (rect.width && rect.height) occupied.push({ target, rect });
    }
  }
  const particles = [...$("race-section").querySelectorAll(".race-sparks i, .race-confetti i")]
    .filter((particle) => visible(particle) && Number(style(particle).opacity) > 0.05);
  for (const particle of particles) {
    const rect = particle.getBoundingClientRect();
    for (const item of occupied) {
      const overlap = rect.right > item.rect.left && item.rect.right > rect.left &&
        rect.bottom > item.rect.top && item.rect.bottom > rect.top;
      check(!overlap, `A victory particle overlaps ${item.target.id || item.target.className}`);
    }
  }
  return { activeParticles: particles.length };
}

export function verifyRaceResult(outcome, { reduced = false } = {}) {
  const section = $("race-section");
  const lanes = [...$("race-lanes").children];
  check(section.dataset.view === "C" && section.dataset.outcome === outcome, `Unexpected result: ${section.dataset.outcome}`);
  check(lanes.length === 2, "Keep both official tracks");
  for (const lane of lanes) {
    const progress = Number(lane.dataset.progress);
    check(lane.querySelector(".race-traveller").style.left === `${progress * 10}%`,
      "A sleigh must remain at its official progress");
  }
  check(section.querySelectorAll(".race-burst i").length === 24, "Keep a bounded pool of 24 stars");
  check(section.querySelectorAll(".race-confetti i").length === 16, "Keep a bounded pool of 16 confetti");
  const winners = lanes.filter((lane) => lane.classList.contains("winner"));
  if (["ten", "timeout"].includes(outcome)) {
    check(winners.length === 1, "Only the official winner receives a halo");
    const traveller = winners[0].querySelector(".race-traveller");
    check(style(traveller, "::before").backgroundImage.includes("radial-gradient"), "Missing winning sleigh halo");
    if (!reduced) {
      const groups = [...section.querySelectorAll(".race-burst")].filter(visible);
      check(groups.length === (outcome === "ten" ? 3 : 2), "Wrong number of star bursts");
      groups.forEach((group, index) => {
        const spark = group.querySelector("i");
        const animation = spark.getAnimations().find((item) => item.animationName === "race-spark");
        check(animation && animation.effect.getTiming().duration === 1150 &&
          animation.effect.getTiming().delay === index * 450, "Star bursts must be radial, timed and bounded");
        check(parseFloat(style(spark).width) >= 12, "Stars must be visible at desktop resolution");
      });
      check(style(winners[0].querySelector(".race-confetti i")).backgroundColor ===
        style(winners[0].querySelector(".race-sleigh")).color, "Confetti must use the winning team colour");
      check(style(document.querySelector(".forest-lights circle")).animationName === "race-forest-twinkle",
        "The existing forest must sparkle during a win");
    }
  } else {
    check(winners.length === 0, "A tie, cancellation or unconfirmed result cannot have a winning lane");
    check(!visible(section.querySelector(".race-sparks")), "A neutral result cannot have winning stars");
  }
  if (reduced) {
    check(!visible(section.querySelector(".race-sparks")) &&
      [...section.querySelectorAll(".race-confetti")].every((item) => !visible(item)),
    "Reduced motion must suppress moving particles");
    check(!$("race-heading").getAnimations().length, "Reduced motion must not animate the title");
  }
  verifyRaceParticlesClear();
  return { outcome, reduced, positions: lanes.map((lane) => lane.querySelector(".race-traveller").style.left) };
}

export function verifyRaceStandingsFade() {
  const section = $("race-section");
  check(section.dataset.view === "C" && section.dataset.fading === "true", "The last 350 ms must remain in C");
  check(!$("race-overview").hidden && $("race-standings").children.length === 10,
    "The current official standings must enter during the result fade");
  const incoming = Number(style($("race-overview")).opacity);
  const outgoing = Number(style($("race-heading")).opacity);
  check(incoming > 0 && incoming < 1 && outgoing > 0 && outgoing < 1, "Both scenes must be visible during the crossfade");
  return { incoming, outgoing };
}
