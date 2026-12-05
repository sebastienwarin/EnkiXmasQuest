// Generate publication screenshots from the synthetic local Control Center preview.
// Usage: node tools\Capture-ControlCenter.cjs [output-directory]
// Requires Playwright installed for Node; PLAYWRIGHT_MODULE may specify its entry point.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const outputDirectory = path.resolve(process.argv[2] || path.join(root, "assets", "media"));
const previewScript = path.join(__dirname, "Preview-ControlCenter.cjs");
const playwrightModule = process.env.PLAYWRIGHT_MODULE || "playwright";
let chromium;
try {
  ({ chromium } = require(playwrightModule));
} catch (error) {
  if (error.code === "MODULE_NOT_FOUND") {
    throw new Error("Playwright est requis pour capturer les images (module Node « playwright » introuvable).");
  }
  throw error;
}

const width = 1920;
const height = 1080;
const pauseStyles = `*, *::before, *::after {
  animation-play-state: paused !important;
  transition: none !important;
  scroll-behavior: auto !important;
  cursor: none !important;
}`;

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForState(condition, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(50);
  }
  throw new Error(`État non atteint : ${description}`);
}

async function startPreview(port) {
  const child = spawn(process.execPath, [previewScript, String(port)], {
    cwd: root,
    env: { ...process.env, PREVIEW_SCENARIO: "race-scene-running" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  let lastError;
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Le preview s’est arrêté au démarrage.\n${output}`);
      try {
        const response = await fetch(`${origin}/control-center/`);
        if (response.ok) return { child, origin };
        lastError = new Error(`HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
      await delay(100);
    }
    throw new Error(`Le preview local n’est pas devenu disponible : ${lastError?.message || "aucune réponse"}.\n${output}`);
  } catch (error) {
    await stopPreview(child);
    throw error;
  }
}

async function waitForControlCenter(page, origin, scenario) {
  const selected = await page.request.get(`${origin}/__preview/scenario?name=${scenario}`);
  if (!selected.ok()) throw new Error(`Scénario preview indisponible : ${scenario}`);
  const response = await page.goto(`${origin}/control-center/`, { waitUntil: "load" });
  if (!response?.ok()) throw new Error(`Chargement Control Center impossible : ${scenario}`);
  await page.evaluate(() => document.fonts.ready);
}

async function stabilize(page, origin) {
  return page.addStyleTag({ url: `${origin}/__preview/capture.css` });
}

async function verifyVisualModule(page, moduleName, calls) {
  return page.evaluate(async ({ moduleName, calls }) => {
    const checks = await import(`/__preview/${moduleName}.mjs`);
    const results = [];
    for (const { name, args = [] } of calls) results.push(await checks[name](...args));
    return results;
  }, { moduleName, calls });
}

async function capture(page, origin, filename, scenario, expectation) {
  await waitForState(expectation, scenario);
  const bounds = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
  }));
  if (bounds.width !== width || bounds.height !== height) throw new Error(`Viewport incorrect : ${JSON.stringify(bounds)}`);
  if (bounds.scrollWidth > width || bounds.scrollHeight > height) {
    throw new Error(`Le contenu dépasse la capture ${filename} : ${JSON.stringify(bounds)}`);
  }

  const pause = await stabilize(page, origin);
  await page.mouse.move(0, 0);
  const file = path.join(outputDirectory, filename);
  const image = await page.screenshot({ path: file, type: "png", fullPage: false });
  if (image.readUInt32BE(16) !== width || image.readUInt32BE(20) !== height) {
    throw new Error(`Résolution PNG incorrecte : ${filename}`);
  }
  console.log(`${filename} · ${width}×${height} · ${scenario}`);
  return pause;
}

async function stopPreview(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(3000),
  ]);
}

async function main() {
  fs.mkdirSync(outputDirectory, { recursive: true });
  const port = await unusedPort();
  let preview;
  let browser;
  try {
    preview = await startPreview(port);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    await context.route("**/*", (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.origin !== preview.origin) return route.abort();
      if (requestUrl.pathname === "/__preview/capture.css") {
        return route.fulfill({ status: 200, contentType: "text/css", body: pauseStyles });
      }
      return route.continue();
    });

    const race = await context.newPage();
    await waitForControlCenter(race, preview.origin, "race-scene-running");
    await waitForState(async () => await race.locator("#race-section").getAttribute("data-view") === "B",
      "course en cours");
    const [raceProgress] = await verifyVisualModule(race, "race-visual", [
      { name: "verifyRaceLayout" },
    ]);
    if (raceProgress.width !== width || raceProgress.height !== height) throw new Error("La validation visuelle course a échoué.");
    const racePause = await capture(race, preview.origin, "sleigh-race.png", "race-scene-running (7/10 contre 5/10)", async () =>
      await race.locator("#race-section").getAttribute("data-view") === "B");

    await racePause.evaluate((element) => element.remove());
    const resultResponse = await race.request.get(`${preview.origin}/__preview/scenario?name=race-scene-ten`);
    if (!resultResponse.ok()) throw new Error("La fixture de résultat de course est indisponible.");
    await waitForState(async () => await race.locator("#race-section").getAttribute("data-view") === "C",
      "résultat de course");
    await race.waitForTimeout(1200);
    const [, raceResult] = await verifyVisualModule(race, "race-visual", [
      { name: "verifyRaceLayout" },
      { name: "verifyRaceResult", args: ["ten"] },
    ]);
    if (raceResult.outcome !== "ten") throw new Error("Le résultat affiché n’est pas un duel homologué.");
    await capture(race, preview.origin, "sleigh-race-result.png", "race-scene-running → race-scene-ten (victoire homologuée)", async () =>
      await race.locator("#race-section").getAttribute("data-view") === "C" &&
      await race.locator("#race-section").getAttribute("data-outcome") === "ten");

    const progress = await context.newPage();
    await waitForControlCenter(progress, preview.origin, "final-orientation-34-65");
    await waitForState(async () =>
      (await progress.locator("#final-buddy-count").textContent())?.trim() === "34" &&
      (await progress.locator("#final-buddy-total").textContent())?.trim() === "65",
    "compteur collectif 34/65");
    const [progressCheck] = await verifyVisualModule(progress, "final-visual", [
      { name: "verifyFinalOrientationCounter", args: [{ validated: 34, expected: 65 }] },
    ]);
    if (progressCheck.viewport !== `${width}x${height}`) throw new Error("La validation du compteur final a échoué.");
    await capture(progress, preview.origin, "finale-progress.png", "final-orientation-34-65 (34/65 Buddies validés)", async () =>
      await progress.locator("#final-section").getAttribute("data-stage") === "ORIENTATION");

    const countdown = await context.newPage();
    await waitForControlCenter(countdown, preview.origin, "final-countdown");
    await waitForState(async () =>
      await countdown.locator("#final-section").getAttribute("data-stage") === "COUNTDOWN" &&
      (await countdown.locator("#final-countdown").textContent())?.trim() === "3",
    "compte à rebours 3", 12000);
    await countdown.waitForTimeout(650);
    await capture(countdown, preview.origin, "finale-countdown.png", "final-countdown (instant 3)", async () =>
      (await countdown.locator("#final-countdown").textContent())?.trim() === "3");

    const celebration = await context.newPage();
    await waitForControlCenter(celebration, preview.origin, "final-tree");
    await waitForState(async () =>
      await celebration.locator("#final-section").getAttribute("data-stage") === "TREE" &&
      await celebration.locator("#final-section").getAttribute("data-ambient") === "true" &&
      await celebration.locator("#final-lights > *").count() === 70,
    "final collectif avec ses 70 lumières");
    await celebration.waitForTimeout(1800);
    const finalState = await celebration.evaluate(() => ({
      title: document.querySelector("#final-heading-one")?.textContent,
      instruction: document.querySelector("#final-instruction")?.textContent,
    }));
    if (finalState.title !== "JOYEUX NOËL ENKI !" || finalState.instruction !== "Merci à tous !") {
      throw new Error(`La scène de célébration est incomplète : ${JSON.stringify(finalState)}`);
    }
    const [ambientCheck] = await verifyVisualModule(celebration, "final-visual", [
      { name: "verifyFinalAmbient" },
    ]);
    if (ambientCheck.simulatedMs !== 300000) throw new Error("La validation visuelle du climax final a échoué.");
    await capture(celebration, preview.origin, "finale-celebration.png", "final-tree (climax confirmé, 70 lumières)", async () =>
      await celebration.locator("#final-section").getAttribute("data-stage") === "TREE");
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      if (preview) await stopPreview(preview.child);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
