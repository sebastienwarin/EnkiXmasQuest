import { RACE_ERRORS, transportDetailText } from "./race.mjs";

export const FINAL_ERRORS = {
  BAD_REQUEST: "Action ou confirmation invalide.",
  INVALID_PHASE: "Le final n’est pas dans un état compatible avec cette action.",
  STALE_REVISION: "La session a changé. Actualisez avant de réessayer.",
  STALE_FINAL_REVISION: "L’étape finale a changé. Actualisez avant de réessayer.",
  IDEMPOTENCY_CONFLICT: "Cette clé d’opération correspond à un autre contenu.",
  CHAMPIONSHIP_INCOMPLETE: "Le championnat doit être terminé et aucun duel ne doit être actif.",
  ASSIGNMENTS_UNAVAILABLE: "Aucune affectation finale n’est disponible.",
  FINAL_ROSTER_INVALID: "Le roster retenu ne correspond pas aux affectations actives.",
  START_CHAPTER_ALREADY_SET: "Le chapitre de départ est déjà figé pour cette session : aucun second départ.",
  ASSIGNMENT_ACKS_PENDING: "ACK d’affectation courants incomplets : départ direct refusé par le serveur.",
  INVALID_FINAL_TRANSITION: "Cette transition d’étape n’est pas autorisée.",
  FINAL_PARTICIPANTS_PENDING: "Des Buddies doivent être validés ou explicitement résolus.",
  INVALID_RESOLUTION: "La sélection contient un Buddy déjà validé, résolu ou hors roster.",
  COMMAND_UNAVAILABLE: "La commande collective à réémettre est introuvable.",
  REVISION_EXHAUSTED: "Le plafond de révisions finales est atteint.",
};

export const SESSION_ERRORS = {
  ACTIVE_SESSION_EXISTS: "Une session est déjà active : l’archiver avant d’en créer une nouvelle.",
  CATALOG_ALLOWLIST_TOO_LARGE: "Trop de versions qualifiées pour ce profil : réduire le catalogue dans « Outils techniques ».",
};

export const AUTH_ROLES = ["quest_admin", "quest_bridge"];
export function tokenExpiry(token) {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : 0;
  } catch { return 0; } // Only a server response can validate a token; this reads its deadline.
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const retryDelay = (attempt, random = Math.random) =>
  Math.round(Math.min(8000, 400 * 2 ** attempt) * (0.8 + random() * 0.4));

export class ApiError extends Error {
  constructor(status, code, details = {}) {
    super(code);
    this.status = status;
    this.details = details;
  }
  get retryable() { return !this.details.definitive && (this.status === 0 || this.status === 429 || this.status >= 500); }
}
export const serverCode = (error) => error?.details?.serverCode ||
  (typeof error?.message === "string" && /^[A-Z_]{3,40}$/.test(error.message) ? error.message : null);
export const LEASE_LOST_CODES = ["BRIDGE_LEASE_CONFLICT"];
export const leaseLost = (error) => error instanceof ApiError && error.status === 409 &&
  LEASE_LOST_CODES.includes(serverCode(error));

export function diagnosticUrl(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

export function baseUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("URL HTTPS requise (HTTP autorise uniquement sur localhost)");
  }
  return url.href.replace(/\/$/, "");
}

export class PocketBase {
  constructor(url, fetcher = fetch, { diagnostic = () => {}, timeoutMs = 8000,
    events = globalThis.document } = {}) {
    this.url = baseUrl(url);
    this.fetcher = fetcher;
    this.tokens = new Map();
    this.onAuthChange = () => {};
    this.diagnostic = diagnostic;
    this.timeoutMs = timeoutMs;
    this.events = events;
  }

  invalidate(role, token = this.tokens.get(role)) {
    if (!this.tokens.has(role) || this.tokens.get(role) !== token) return;
    this.tokens.delete(role);
    this.onAuthChange(role);
  }

  setToken(role, token) {
    this.tokens.set(role, token);
    try { this.onAuthChange(role, token); }
    catch (error) { this.tokens.delete(role); throw error; }
  }

  async request(path, { role, body, key, method, token, observe = () => {}, timeoutMs = this.timeoutMs } = {}) {
    const auth = token || (role && this.tokens.get(role));
    const expiresAt = auth && tokenExpiry(auth);
    if (expiresAt && expiresAt <= Date.now()) {
      if (role) this.invalidate(role, auth);
      throw new ApiError(401, `Session ${role || "PocketBase"} expiree : reconnecter`);
    }
    if (role && !auth) throw new ApiError(401, `Connexion ${role} requise`);
    const url = `${this.url}${path}`;
    const httpMethod = method || (body === undefined ? "GET" : "POST");
    const details = { url: diagnosticUrl(url), method: httpMethod };
    const controller = new AbortController();
    const started = performance.now();
    let fetchMs, fetchStarted;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let csp = false, response, fetching = true;
    const violation = (event) => {
      if (event.disposition !== "report" && event.effectiveDirective === "connect-src" &&
          (event.blockedURI === url || event.blockedURI === new URL(url).origin)) csp = true;
    };
    this.events?.addEventListener("securitypolicyviolation", violation);
    this.diagnostic("info", `PocketBase ${httpMethod} ${details.url} : envoi`);
    const failure = (kind, status, message) => {
      const error = new ApiError(status, `${message} — ${httpMethod} ${details.url}${response ? ` — HTTP ${response.status}` : " — sans reponse HTTP"}`,
        { ...details, kind, httpStatus: response?.status ?? null,
          timeoutSource: kind === "timeout" ? controller.signal.aborted ? "client" : "fetch" : null,
          online: globalThis.navigator?.onLine ?? null });
      this.diagnostic("error", error.message);
      return error;
    };
    try {
      // Native browser fetch rejects a PocketBase instance as its receiver.
      const { fetcher } = this;
      fetchStarted = performance.now();
      response = await fetcher(url, {
        method: httpMethod,
        headers: {
          ...(auth ? { Authorization: auth } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(key ? { "Idempotency-Key": key } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      });
      fetchMs = performance.now() - fetchStarted;
      fetching = false;
      if (response.status === 401 && role) this.invalidate(role, auth);
      if (response.status === 204 && path === "/api/realtime" && httpMethod === "POST") {
        this.diagnostic("info", `PocketBase ${httpMethod} ${details.url} : HTTP 204 (abonnement SSE)`);
        return null;
      }
      let data;
      try { data = await response.json(); }
      catch (error) {
        if (controller.signal.aborted) throw failure("timeout", 0, `Timeout PocketBase (${timeoutMs} ms) pendant lecture de la reponse`);
        if (error?.name === "AbortError") throw failure("abort", 0, "Lecture de la reponse interrompue (hors timeout client)");
        throw failure("response", response.ok ? 502 : response.status, "Reponse PocketBase non JSON ou interrompue");
      }
      if (!response.ok) {
        if (path.startsWith("/api/quest/final/") && Object.hasOwn(FINAL_ERRORS, data?.error)) {
          const error = failure("http", response.status, `${data.error} : ${FINAL_ERRORS[data.error]}`);
          error.details.serverCode = data.error;
          error.details.definitive = true;
          throw error;
        }
        if (path.startsWith("/api/quest/race/") && Object.hasOwn(RACE_ERRORS, data?.error)) {
          const detail = transportDetailText(data.detail);
          const error = failure("http", response.status, `${data.error} : ${RACE_ERRORS[data.error]}${detail ? ` — ${detail}` : ""}`);
          error.details.serverCode = data.error;
          if (detail) error.details.serverDetail = data.detail;
          error.details.definitive = path.startsWith("/api/quest/race/admin/");
          throw error;
        }
        if (path === "/api/quest/admin/session" && Object.hasOwn(SESSION_ERRORS, data?.error)) {
          throw failure("http", response.status, `${data.error} : ${SESSION_ERRORS[data.error]}`);
        }
        const labels = { 400: "Requete ou identifiants refuses", 401: "Session absente, invalide ou expiree",
          403: "Acces interdit (permissions/role)", 404: "Route ou collection introuvable" };
        const error = failure("http", response.status, `${labels[response.status] || "Refus HTTP PocketBase"}${
          typeof data?.error === "string" && /^[A-Z_]{3,40}$/.test(data.error) ? ` (${data.error})` : ""}`);
        if (typeof data?.error === "string" && /^[A-Z_]{3,40}$/.test(data.error)) error.details.serverCode = data.error;
        throw error;
      }
      this.diagnostic("info", `PocketBase ${httpMethod} ${details.url} : HTTP ${response.status}`);
      return data;
    } catch (error) {
      fetchMs ??= performance.now() - (fetchStarted ?? started);
      if (error instanceof ApiError) throw error;
      if (!fetching) throw error;
      if (error instanceof TypeError && /Illegal invocation/.test(error.message)) {
        throw failure("client", 0, "Erreur client : invocation fetch invalide (contexte Window)");
      }
      if (controller.signal.aborted) {
        throw failure("timeout", 0, `Timeout PocketBase (${timeoutMs} ms)`);
      }
      if (error?.name === "TimeoutError") throw failure("timeout", 0, "Timeout signale par fetch (hors timeout client)");
      if (error?.name === "AbortError") throw failure("abort", 0, "Requete fetch interrompue (hors timeout client)");
      // CSP events may be queued after fetch rejects. Fetch deliberately hides CORS details.
      await new Promise((resolve) => setTimeout(resolve, 0));
      throw csp ? failure("csp", 0, "Bloque par CSP connect-src : verifier les politiques de la page et du proxy") :
        failure("network", 0, "Echec reseau ou CORS (CSP non confirmee) : verifier Network/Console, DNS, TLS et preflight");
    } finally {
      clearTimeout(timer);
      this.events?.removeEventListener("securitypolicyviolation", violation);
      const duration = performance.now() - started;
      observe({ fetch_ms: fetchMs ?? duration, duration_ms: duration });
    }
  }

  async login(role, identity, password) {
    if (!AUTH_ROLES.includes(role)) throw new Error("Role interdit");
    this.invalidate(role);
    const result = await this.request("/api/collections/quest_users/auth-with-password", {
      body: { identity, password },
    });
    if (typeof result?.token !== "string" || !result.token ||
        result.record?.collectionName !== "quest_users" || result.record.role !== role ||
        tokenExpiry(result.token) <= Date.now()) {
      throw new ApiError(403, `Compte ${role} requis`);
    }
    this.setToken(role, result.token);
  }

  async validateSession(role, token) {
    if (!AUTH_ROLES.includes(role)) throw new Error("Role interdit");
    const result = await this.request("/api/collections/quest_users/auth-refresh", {
      role, token, body: {},
    });
    if (typeof result?.token !== "string" || !result.token ||
        result.record?.collectionName !== "quest_users" || result.record.role !== role ||
        tokenExpiry(result.token) <= Date.now()) {
      throw new ApiError(403, `Session ${role} invalide`);
    }
    this.setToken(role, result.token);
  }

  async mutate(path, body, key) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.request(path, { role: "quest_admin", body, key }); }
      catch (error) {
        if (!(error instanceof ApiError) || !error.retryable || attempt >= 2) throw error;
        await sleep(retryDelay(attempt));
      }
    }
  }

  logout() {
    const roles = [...this.tokens.keys()];
    this.tokens.clear();
    for (const role of roles) this.onAuthChange(role);
  }
}

// Native PocketBase realtime is an invalidation signal, not a replayable game log.
export class Realtime {
  constructor(api, invalidate, status, eventSource = (url) => new EventSource(url)) {
    this.api = api;
    this.invalidate = invalidate;
    this.status = status;
    this.source = eventSource(`${api.url}/api/realtime`);
    this.source.addEventListener("PB_CONNECT", (event) => {
      const subscribe = async () => {
        const { clientId } = JSON.parse(event.data);
        await api.request("/api/realtime", { body: { clientId, subscriptions: ["quest/public"] } });
        this.status("connecte");
        this.invalidate();
      };
      subscribe().catch((error) => this.status(`erreur : ${error.message}`));
    });
    this.source.addEventListener("update", () => this.invalidate());
    this.source.onerror = () => this.status(`SSE GET ${diagnosticUrl(api.url + "/api/realtime")} interrompu : verifier CSP/CORS/reseau; snapshots periodiques actifs`);
  }
  close() { this.source.close(); }
}
