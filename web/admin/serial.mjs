import { encode, JsonLines } from "./protocol.mjs";

export const BAUD_RATES = Object.freeze([921600, 115200]);
export const CLOSE_TIMEOUT_MS = 3000;
export const CLOSE_RECOVERY = "Port USB non fermé : réessayer « Libérer le port USB » ; si l’état persiste, " +
  "débrancher puis rebrancher le câble USB de la Gateway, ou recharger l’onglet régie (aucun autre onglet ne peut l’ouvrir avant)";

const settle = (promise, ms) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => ({ done: true }), (error) => ({ done: true, error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ done: false }), ms); }),
  ]).finally(() => clearTimeout(timer));
};

export class WebSerialTransport {
  constructor(serial, onMessage, onError, onClose, { baudRate = BAUD_RATES[0], closeTimeoutMs = CLOSE_TIMEOUT_MS } = {}) {
    if (!BAUD_RATES.includes(baudRate)) throw new Error("Débit USB non supporté");
    this.baudRate = baudRate;
    this.closeTimeoutMs = closeTimeoutMs;
    this.serial = serial;
    this.onMessage = onMessage;
    this.onError = onError;
    this.onClose = onClose;
    this.port = null;
    this.closeState = null;
    this.closeTask = null;
    this.writes = Promise.resolve();
    this.metrics = { readChunks: 0, readBytes: 0, consumerMaxMs: 0,
      writes: 0, writeWaitMaxMs: 0, writeMaxMs: 0, writeTimeouts: 0,
      handlerErrors: 0, lastHandlerError: null, handlerMaxMs: 0, closeAttempts: 0, closes: [] };
  }

  // An application failure on one line (full local queue, server refusal, storage) is
  // reported and counted; only a real read failure may release the Gateway port.
  async dispatch(message) {
    const at = performance.now();
    try { await this.onMessage(message); }
    catch (error) {
      this.metrics.handlerErrors++;
      this.metrics.lastHandlerError = { at: Date.now(), type: message?.t ?? null, message: String(error?.message || error) };
      this.onError(error);
    } finally {
      this.metrics.handlerMaxMs = Math.max(this.metrics.handlerMaxMs, performance.now() - at);
    }
  }

  recordClose(reason) {
    this.metrics.closes.push({ at: Date.now(), reason });
    if (this.metrics.closes.length > 10) this.metrics.closes.shift();
  }

  async open(reconnect = false) {
    if (this.port) throw new Error(this.closeState ? CLOSE_RECOVERY : "Port deja ouvert");
    const ports = reconnect ? await this.serial.getPorts() : [];
    if (reconnect && ports.length !== 1) throw new Error("Selectionner explicitement le port Gateway");
    const port = reconnect ? ports[0] : await this.serial.requestPort();
    // The default 255-byte read buffer cannot absorb a phase-change burst while the page is busy.
    await port.open({ baudRate: this.baudRate, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none",
      bufferSize: 16384 });
    this.failed = false;
    this.writerReleased = false;
    this.readEnded = false;
    this.port = port;
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this.parser = new JsonLines((message) => this.dispatch(message), this.onError);
    this.reading = this.readLoop();
    await this.send({ v: 1, t: "HOST_STATUS" });
  }

  async readLoop() {
    let reason = "port_released";
    try {
      while (this.port && !this.closeState) {
        const { value, done } = await this.reader.read();
        if (done) { reason = "reader_done"; break; }
        this.metrics.readChunks++;
        this.metrics.readBytes += value.byteLength;
        const at = performance.now();
        try { await this.parser.push(value); }
        finally { this.metrics.consumerMaxMs = Math.max(this.metrics.consumerMaxMs, performance.now() - at); }
      }
    } catch (error) {
      reason = `read_error: ${error?.name || "Error"} ${error?.message || ""}`.trim();
      if (!this.closing) this.onError(error);
    } finally {
      this.reader.releaseLock();
      this.readEnded = true;
      if (!this.closing) {
        this.recordClose(reason);
        this.onClose(await this.release());
      }
    }
  }

  send(message) {
    const data = encode(message);
    const queuedAt = performance.now();
    const write = async () => {
      const at = performance.now();
      this.metrics.writeWaitMaxMs = Math.max(this.metrics.writeWaitMaxMs, at - queuedAt);
      if (!this.port || this.failed || this.closeState) throw new Error("Gateway deconnectee ou ecriture bloquee : reconnecter");
      let timer;
      try {
        await Promise.race([
          this.writer.write(data),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              this.failed = true;
              this.metrics.writeTimeouts++;
              this.recordClose("write_timeout");
              const error = new Error("Timeout ecriture USB : liberer/reconnecter le port");
              this.writer.abort(error).catch(this.onError);
              reject(error);
            }, 3000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        this.metrics.writes++;
        this.metrics.writeMaxMs = Math.max(this.metrics.writeMaxMs, performance.now() - at);
      }
    };
    const result = this.writes.then(write);
    this.writes = result.catch(() => {});
    return result;
  }

  diagnostics() {
    return { ...this.metrics, closes: this.metrics.closes.map((entry) => ({ ...entry })),
      write_failed: !!this.failed, baud_rate: this.baudRate, close_state: this.closeState };
  }

  confirmClosed(port) {
    if (this.port !== port) return;
    const late = this.closeState === "close_pending" && !this.awaitingClose;
    this.port = null;
    this.closeState = null;
    this.writer = null;
    this.reader = null;
    if (late) {
      this.recordClose("close_confirmed_late");
      this.onClose(true);
    }
  }

  // The port handle is kept until port.close() is confirmed: a rejected or stalled native close
  // stays retryable and the Gateway is never reported free while the OS may still hold it.
  async release() {
    const port = this.port;
    if (!port) return true;
    if (this.closeState !== "close_pending") this.closeState = "closing";
    if (!this.writerReleased) {
      // Each queued write is bounded by its own timeout, so this wait is bounded too.
      await this.writes;
      try { this.writer.releaseLock(); this.writerReleased = true; } catch (error) { this.onError(error); }
    }
    if (!this.closeTask) {
      this.metrics.closeAttempts++;
      const task = Promise.resolve().then(() => port.close());
      this.closeTask = task;
      task.then(() => {
        if (this.closeTask === task) this.closeTask = null;
        this.confirmClosed(port);
      }, (error) => {
        if (this.closeTask === task) this.closeTask = null;
        if (this.port === port && this.closeState === "close_pending" && !this.awaitingClose) {
          this.closeState = "close_failed";
          this.recordClose(`close_failed: ${error?.message || error}`);
          this.onError(new Error(`Échec fermeture USB (${error?.message || error}). ${CLOSE_RECOVERY}`));
          this.onClose(false);
        }
      });
    }
    this.awaitingClose = true;
    const outcome = await settle(this.closeTask, this.closeTimeoutMs);
    this.awaitingClose = false;
    if (outcome.done && !outcome.error) return this.port !== port;
    if (outcome.done) {
      this.closeState = "close_failed";
      this.recordClose(`close_failed: ${outcome.error?.message || outcome.error}`);
      this.onError(new Error(`Échec fermeture USB (${outcome.error?.message || outcome.error}). ${CLOSE_RECOVERY}`));
    } else {
      this.closeState = "close_pending";
      this.recordClose("close_timeout");
      this.onError(new Error(`Fermeture USB non confirmée après ${this.closeTimeoutMs} ms. ${CLOSE_RECOVERY}`));
    }
    return false;
  }

  // Returns true only once the native port is confirmed closed.
  async close() {
    this.closing = true;
    let closed = false;
    try {
      if (this.port && !this.closeState) this.recordClose("operator");
      if (this.reading) {
        if (!this.readEnded) await settle(this.reader.cancel(), this.closeTimeoutMs);
        await settle(this.reading, this.closeTimeoutMs);
      }
      closed = await this.release();
    } finally {
      this.closing = false;
      this.onClose(closed);
    }
    return closed;
  }
}
