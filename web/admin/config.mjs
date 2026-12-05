import { baseUrl } from "./api.mjs";

export async function loadConfig(fetcher = fetch) {
  let response;
  try {
    response = await fetcher(new URL("./runtime-config.json", import.meta.url), {
      cache: "no-store", credentials: "omit", redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" ? "Timeout GET runtime-config.json (8000 ms)" :
      "Echec reseau/CSP pour GET runtime-config.json");
  }
  if (!response.ok) throw new Error(`Configuration Web indisponible : HTTP ${response.status}`);
  let config;
  try { config = await response.json(); }
  catch { throw new Error(`Configuration Web non JSON ou interrompue : HTTP ${response.status}`); }
  try { return baseUrl(config.POCKETBASE_URL); }
  catch { throw new Error("POCKETBASE_URL invalide dans runtime-config.json : HTTPS ou HTTP loopback sans identifiants/query/fragment requis"); }
}

export function configuredUrl(runtime, saved, notice) {
  if (saved && saved !== runtime && saved !== `${runtime}/`) {
    notice("URL locale memorisee differente : configuration runtime prioritaire. Anciens acces et file radio conserves sans migration.");
  }
  return runtime;
}
