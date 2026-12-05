import { encode, JsonLines } from "./protocol.mjs";

// Transport only: every accepted/rejected event still goes through PocketBase.
export class GatewaySimulator {
  constructor(onMessage, onError, onClose, { count = 5, uuid = () => crypto.randomUUID() } = {}) {
    Object.assign(this, { onClose, count, uuid });
    this.parser = new JsonLines(onMessage, onError);
    this.boot = uuid().replaceAll("-", "").slice(0, 16);
    this.session = null;
    this.devices = Array.from({ length: count }, (_, index) => ({
      h: (0xf000000000000000n + BigInt(index + 1)).toString(16),
      b: uuid().replaceAll("-", "").slice(0, 16), q: 0, registered: false, rev: 0,
    }));
    this.chain = Promise.resolve();
    this.started = Date.now();
    this.rx = 0;
    this.tx = 0;
    this.lastHello = 0;
  }
  emit(message) {
    const result = this.chain.then(() => this.parser.push(new TextEncoder().encode(`${JSON.stringify(message)}\n`)));
    this.chain = result.catch((error) => this.parser.onError(error));
    return result;
  }
  ready() {
    return this.emit({ v: 1, t: "GATEWAY_READY", b: this.boot, channel: 1,
      radio_ready: true, s: this.session });
  }
  async open() {
    this.active = true;
    await this.ready();
    this.timer = setInterval(() => {
      this.pulse().catch((error) => this.parser.onError(error));
    }, 2000);
  }
  async pulse() {
    await this.emit({ v: 1, t: "HEARTBEAT", b: this.boot, s: this.session,
      uptime_ms: (Date.now() - this.started) >>> 0, rx: this.rx, tx: this.tx,
      duplicates: 0, errors: 0, rx_dropped: 0, tx_dropped: 0, output_dropped: 0 });
    if (this.session && this.ended !== this.session && Date.now() - this.lastHello >= 15000) {
      this.lastHello = Date.now();
      for (const device of this.devices) {
        if (!device.registered) {
          device.hello ||= this.frame(device, "HELLO", { fw: "sim-1.0" });
          await this.radio(device.hello);
        }
      }
    }
  }
  frame(device, type, fields) {
    return { v: 1, t: type, s: this.session, h: device.h, b: device.b, q: ++device.q, ...fields };
  }
  radio(frame) {
    this.rx++;
    return this.emit({ v: 1, t: "RADIO_RX", source: "f00000000001", duplicate: false, frame });
  }
  async send(message) {
    encode(message);
    if (!this.active) throw new Error("Simulateur deconnecte");
    if (message.t === "HOST_STATUS") { await this.ready(); return; }
    if (message.t === "HOST_SYNC") {
      if (message.channel !== 1 || (this.session && this.session !== message.s && message.from !== this.session)) {
        await this.emit({ v: 1, t: "TRANSPORT_ERROR", code: "SESSION_LOCKED", id: message.id });
        return;
      }
      this.session = message.s;
      const { from, ...reply } = message;
      await this.emit({ ...reply, t: "HOST_SYNC_RESULT", result: "SYNCED" });
      await this.pulse();
      return;
    }
    this.tx++;
    await this.emit({ v: 1, t: "RADIO_TX_RESULT", id: message.id, result: "QUEUED" });
    const frame = message.frame;
    if (frame.t === "SESSION_END" && frame.s === this.session) {
      this.ended = frame.s;
      for (const device of this.devices) {
        device.end ||= this.frame(device, "SESSION_END_ACK", { id: frame.id });
        await this.radio(device.end);
        device.registered = false;
        device.rev = 0;
        delete device.hello;
        delete device.assignment;
        delete device.start;
      }
    }
    for (const device of this.devices.filter((item) => frame.to === "*" || frame.to === item.h)) {
      if (frame.t === "HELLO_ACK" && frame.accepted && !device.registered &&
          frame.b === device.hello?.b && frame.q === device.hello?.q) {
        device.registered = true;
        await this.radio(this.frame(device, "SYNC_REQUEST", { rev: device.rev }));
      } else if (frame.t === "ASSIGN" && device.registered && frame.rev >= device.rev) {
        device.rev = frame.rev;
        if (device.assignment?.rev !== frame.rev) {
          device.assignment = this.frame(device, "ASSIGN_ACK", { rev: frame.rev });
        }
        await this.radio(device.assignment);
      } else if (frame.t === "GAME_START" && device.registered && device.rev === frame.rev) {
        device.start ||= this.frame(device, "GAME_START_ACK", { rev: frame.rev });
        await this.radio(device.start);
      }
    }
    const attempts = ["ASSIGN", "GAME_START", "BUDDY_REBOOT", "SESSION_END"].includes(frame.t) ? 3 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await this.emit({ v: 1, t: "RADIO_TX_STATUS", id: message.id, attempt, result: "DRIVER_ACCEPTED" });
    }
  }
  async close() {
    clearInterval(this.timer);
    await this.chain;
    this.active = false;
    this.onClose();
  }
}
