export const QUEUE_LIMIT = 512;

export class DurableQueue {
  static async open() {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("enki-admin-bridge-v1", 2);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("pending")) {
          request.result.createObjectStore("pending", { keyPath: "id" });
        }
        request.result.createObjectStore("race", { keyPath: "id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("IndexedDB bloque par un autre onglet"));
    });
    return new DurableQueue(db);
  }
  constructor(db) { this.db = db; }
  raceState(id, value) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("race", value ? "readwrite" : "readonly");
      const store = tx.objectStore("race");
      const request = value ? store.put({ ...value, id }) : store.get(id);
      tx.oncomplete = () => resolve(value || request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Etat course non persiste"));
    });
  }
  transaction(mode, action) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("pending", mode);
      const request = action(tx.objectStore("pending"));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("File locale interrompue"));
    });
  }
  all() { return this.transaction("readonly", (store) => store.getAll()); }
  put(item) { return this.transaction("readwrite", (store) => store.put(item)); }
  remove(id) { return this.transaction("readwrite", (store) => store.delete(id)); }
  removeMany(ids) {
    return this.transaction("readwrite", (store) => {
      let request;
      for (const id of ids) request = store.delete(id);
      return request;
    });
  }
  // limit < QUEUE_LIMIT keeps headroom so ordered SHAKE lines are never starved by other traffic.
  async add(item, limit = QUEUE_LIMIT) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("pending", "readwrite");
      const store = tx.objectStore("pending");
      let full = false;
      const count = store.count();
      count.onsuccess = () => {
        if (count.result >= limit) { full = true; tx.abort(); }
        else store.add(item);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => {
        if (!full) return reject(tx.error);
        const error = new Error(`File locale pleine (${limit}) : ligne non conservee`);
        error.code = "QUEUE_FULL";
        reject(error);
      };
    });
  }
}
