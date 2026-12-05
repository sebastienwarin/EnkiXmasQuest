const CONFIG_URL = new URL("../admin/runtime-config.json", import.meta.url);

export function baseUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("URL PocketBase invalide : HTTPS requis (HTTP autorise uniquement sur localhost)");
  }
  return url.href.replace(/\/$/, "");
}

export async function loadPocketBaseUrl(fetcher = fetch) {
  const response = await fetcher(CONFIG_URL, {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Configuration Web indisponible : HTTP ${response.status}`);
  const config = await response.json();
  return baseUrl(config.POCKETBASE_URL);
}

export class QuestApi {
  constructor(url, fetcher = fetch) {
    this.url = baseUrl(url);
    this.fetcher = fetcher;
  }

  async request(path, { method, body, token, idempotencyKey } = {}) {
    const { fetcher } = this;
    const response = await fetcher(`${this.url}${path}`, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 204) return null;
    let value;
    try { value = await response.json(); }
    catch { throw new Error(`Reponse PocketBase non JSON : HTTP ${response.status}`); }
    if (!response.ok) {
      const error = new Error(value.error || `HTTP ${response.status}`);
      error.status = response.status;
      error.code = value.error || "HTTP_ERROR";
      error.attemptsRemaining = value.attempts_remaining;
      throw error;
    }
    return value;
  }

  publicSnapshot() {
    return this.request("/api/quest/public/snapshot");
  }

  teamAccess(sessionId, color) {
    return this.request("/api/quest/team/access", {
      body: { session_id: sessionId, color },
    });
  }

  teamSnapshot(token) {
    return this.request("/api/quest/team/snapshot", { token });
  }

  submitWord(token, sessionId, phaseRevision, word, idempotencyKey) {
    return this.request("/api/quest/team/word", {
      body: { session_id: sessionId, expected_phase_rev: phaseRevision, word },
      token,
      idempotencyKey,
    });
  }

  subscribe(onUpdate, onStatus, eventSource = (url) => new EventSource(url)) {
    const source = eventSource(`${this.url}/api/realtime`);
    source.addEventListener("PB_CONNECT", (event) => {
      let clientId;
      try { clientId = JSON.parse(event.data).clientId; }
      catch { onStatus("Evenement SSE PocketBase invalide; reprise REST active."); return; }
      this.request("/api/realtime", { body: { clientId, subscriptions: ["quest/public"] } })
        .then(() => {
          onStatus("Connecte; reprise par snapshot REST active.");
          onUpdate();
        })
        .catch((error) => onStatus(`SSE indisponible (${error.message}); reprise REST active.`));
    });
    source.addEventListener("update", onUpdate);
    source.onerror = () => onStatus("Connexion SSE interrompue; reconnexion et snapshots REST actifs.");
    return () => source.close();
  }
}
