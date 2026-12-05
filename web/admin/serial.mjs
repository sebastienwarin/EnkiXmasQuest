import { encode, JsonLines } from "./protocol.mjs";

export class WebSerialTransport {
  constructor(serial, onMessage, onError, onClose) {
    this.serial = serial;
    this.onMessage = onMessage;
    this.onError = onError;
    this.onClose = onClose;
    this.port = null;
    this.writes = Promise.resolve();
    this.metrics = { readChunks: 0, readBytes: 0, consumerMaxMs: 0,
      writes: 0, writeWaitMaxMs: 0, writeMaxMs: 0 };
  }

  async open(reconnect = false) {
    if (this.port) throw new Error("Port deja ouvert");
    const ports = reconnect ? await this.serial.getPorts() : [];
    if (reconnect && ports.length !== 1) throw new Error("Selectionner explicitement le port Gateway");
    const port = reconnect ? ports[0] : await this.serial.requestPort();
    await port.open({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
    this.failed = false;
    this.port = port;
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this.parser = new JsonLines(this.onMessage, this.onError);
    this.reading = this.readLoop();
    await this.send({ v: 1, t: "HOST_STATUS" });
  }

  async readLoop() {
    try {
      while (this.port) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.metrics.readChunks++;
        this.metrics.readBytes += value.byteLength;
        const at = performance.now();
        try { await this.parser.push(value); }
        finally { this.metrics.consumerMaxMs = Math.max(this.metrics.consumerMaxMs, performance.now() - at); }
      }
    } catch (error) {
      if (!this.closing) this.onError(error);
    } finally {
      this.reader.releaseLock();
      if (!this.closing) {
        await this.release();
        this.onClose();
      }
    }
  }

  send(message) {
    const data = encode(message);
    const queuedAt = performance.now();
    const write = async () => {
      const at = performance.now();
      this.metrics.writeWaitMaxMs = Math.max(this.metrics.writeWaitMaxMs, at - queuedAt);
      if (!this.port || this.failed) throw new Error("Gateway deconnectee ou ecriture bloquee : reconnecter");
      let timer;
      try {
        await Promise.race([
          this.writer.write(data),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              this.failed = true;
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

  diagnostics() { return { ...this.metrics }; }

  async release() {
    if (!this.port) return;
    const port = this.port;
    this.port = null;
    try {
      await this.writes;
      this.writer.releaseLock();
      await port.close();
    } catch (error) { this.onError(error); }
  }

  async close() {
    this.closing = true;
    try {
      if (this.reader && this.port) await this.reader.cancel();
      if (this.reading) await this.reading;
      await this.release();
    } finally {
      this.closing = false;
      this.onClose();
    }
  }
}
