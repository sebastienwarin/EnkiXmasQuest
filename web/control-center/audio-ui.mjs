import { loadAudioConfig } from "./audio-config.mjs";
import { createAudioMedia } from "./audio-media.mjs";
import { createAudioCore } from "./audio-core.mjs";

const button = document.getElementById("audio-toggle");
let core;
let closed = false;
const report = (entry) => {
  console.warn("[audio]", entry);
  button.title = `Audio : ${entry.error ?? entry.status} (détails dans la console)`;
};
function render() {
  const enabled = core?.diagnostics().enabled === true;
  button.textContent = enabled ? "Couper le son" : "Activer le son";
  button.setAttribute("aria-pressed", String(enabled));
}
button.addEventListener("click", async () => {
  if (!core) return;
  if (core.diagnostics().enabled) core.mute();
  else await core.activate();
  render();
});
window.addEventListener("pagehide", () => {
  closed = true;
  void core?.dispose();
});
// Independent initialization: no snapshot, SSE, business event or rendering dependency.
export const audioReady = loadAudioConfig(new URL("./audio.json", import.meta.url).href).then((config) => {
  if (closed) return null;
  const media = createAudioMedia(config, { report });
  core = createAudioCore(config, { media, report });
  button.disabled = false;
  button.title = "Activer ou couper la musique et les effets";
  render();
  void media.preload();
  return core;
}).catch((error) => {
  report({ status: "manifest-failed", error: error.message });
  button.textContent = "Audio indisponible";
  return null;
});
