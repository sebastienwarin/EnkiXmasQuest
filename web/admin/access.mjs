import { AUTH_ROLES, tokenExpiry } from "./api.mjs";

export const ACCESS_PREFIX = "quest-access-v1:";
export const URL_KEY = "quest-pocketbase-url";

export class Access {
  constructor(api, storage, notice = () => {}) {
    this.api = api;
    this.storage = storage;
    this.notice = notice;
    this.key = ACCESS_PREFIX + api.url;
    this.accounts = {};
    const raw = storage?.getItem(this.key);
    if (raw) {
      try {
        const saved = JSON.parse(raw);
        if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error();
        for (const role of AUTH_ROLES) {
          const item = saved[role];
          if (!item) continue;
          if (typeof item.email !== "string" || item.email.length > 254 ||
              typeof item.remember !== "boolean") throw new Error();
          this.accounts[role] = {
            email: item.email, remember: item.remember,
            ...(item.remember && typeof item.token === "string" ? { token: item.token } : {}),
          };
        }
      } catch {
        storage.removeItem(this.key);
        this.accounts = {};
        notice("Acces locaux malformes effaces : reconnecter les comptes");
      }
    }
    if (raw) this.save();
    api.onAuthChange = (role, token) => {
      const account = this.accounts[role];
      if (account) {
        delete account.token;
        if (token && account.remember) {
          if (tokenExpiry(token) <= Date.now()) throw new Error("Jeton sans expiration valide : non memorise");
          account.token = token;
        }
      }
      try { this.save(); }
      catch (error) {
        if (account) delete account.token;
        throw error;
      }
      if (!token) notice(`Session ${role} terminee : reconnecter ce compte`);
    };
  }

  save() {
    if (this.storage) this.storage.setItem(this.key, JSON.stringify(this.accounts));
  }

  async login(role, email, password, remember) {
    if (!AUTH_ROLES.includes(role)) throw new Error("Role interdit");
    if (remember && !this.storage) throw new Error("Stockage local indisponible : desactiver Rester connecte");
    this.accounts[role] = { email: email.trim(), remember: !!remember };
    this.save();
    await this.api.login(role, email.trim(), password);
  }

  async restore() {
    for (const role of AUTH_ROLES) {
      const account = this.accounts[role];
      if (!account?.token) continue;
      const token = account.token;
      delete account.token;
      this.save(); // Never retain an unvalidated session after a failed/offline restart.
      try {
        if (tokenExpiry(token) <= Date.now()) throw new Error("Jeton expire ou malforme");
        await this.api.validateSession(role, token);
      } catch (error) {
        this.api.invalidate(role);
        delete account.token;
        this.save();
        this.notice(`Session ${role} non validee : ${error.message}. Reconnecter ce compte`);
      }
    }
  }

  expire() {
    for (const [role, token] of this.api.tokens) {
      if (tokenExpiry(token) <= Date.now()) this.api.invalidate(role, token);
    }
  }

  setRemember(role, remember) {
    if (!AUTH_ROLES.includes(role)) throw new Error("Role interdit");
    if (remember && !this.storage) throw new Error("Stockage local indisponible : impossible de rester connecte");
    const account = this.accounts[role];
    if (account) {
      account.remember = !!remember;
      delete account.token;
      const token = this.api.tokens.get(role);
      if (remember && token && tokenExpiry(token) > Date.now()) account.token = token;
      this.save();
    }
  }

  forget() {
    for (const account of Object.values(this.accounts)) delete account.token;
    this.api.logout();
    if (this.storage) {
      const keys = Array.from({ length: this.storage.length }, (_, index) => this.storage.key(index));
      for (const key of keys) if (key?.startsWith(ACCESS_PREFIX) || key === URL_KEY) this.storage.removeItem(key);
    }
    this.accounts = {};
  }
}
