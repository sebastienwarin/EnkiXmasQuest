const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hex16 = /^[0-9a-f]{16}$/;
const uint = (n, max = 0xffffffff) => Number.isInteger(n) && n >= 0 && n <= max;
const keys = (value, names) => value && typeof value === "object" &&
  !Array.isArray(value) && Object.keys(value).sort().join(" ") === names.split(" ").sort().join(" ");
const bytes = (value) => new TextEncoder().encode(value).length;
const HEARTBEAT_HEALTH = "telemetry_dropped fw heap_free heap_min out_peak rxq_peak";

export function validateRaceFrame(frame, type) {
  if (type === "SHAKE") {
    if (!keys(frame, "v t s d h b q n") || frame.v !== 2 || frame.t !== type ||
        !uuid.test(frame.s) || ![frame.d, frame.h, frame.b].every((v) => hex16.test(v)) ||
        !uint(frame.q) || !frame.q || !uint(frame.n, 0x7fffffff) || !frame.n ||
        bytes(JSON.stringify(frame)) > 250) throw new Error("INVALID_RACE_FRAME");
    return frame;
  }
  const ack = type === "RACE_ACK";
  if (!keys(frame, ack ? "v t s h b q id n" : "v t id s to rev d n on") ||
      frame.v !== 2 || frame.t !== type || !uuid.test(frame.s) || !uuid.test(frame.id) ||
      !uint(frame.n, 0x7fffffff) || !frame.n || bytes(JSON.stringify(frame)) > 250 ||
      (ack ? (!hex16.test(frame.h) || !hex16.test(frame.b) || !uint(frame.q) || !frame.q) :
        (!hex16.test(frame.to) || !hex16.test(frame.d) || !uint(frame.rev, 0x7fffffff) ||
         !frame.rev || typeof frame.on !== "boolean"))) throw new Error("INVALID_RACE_FRAME");
  return frame;
}

function validateFinalFrame(frame) {
  const command = ["FINAL_ORIENT", "FINAL_GO", "FINAL_TREE"].includes(frame?.t);
  if (command) {
    if (!keys(frame, "v t id s to rev final_rev") || frame.v !== 1 || !uuid.test(frame.id) ||
        !uuid.test(frame.s) || frame.to !== "*" || !uint(frame.rev, 0x7fffffff) || !frame.rev ||
        !uint(frame.final_rev, 0x7fffffff) || !frame.final_rev || bytes(JSON.stringify(frame)) > 250) {
      throw new Error("INVALID_FINAL_FRAME");
    }
    return frame;
  }
  if (frame?.t === "ORIENTATION_LOCKED") {
    if (!keys(frame, "v t s h b q rev final_rev") || frame.v !== 1 || !uuid.test(frame.s) ||
        !hex16.test(frame.h) || !hex16.test(frame.b) || !uint(frame.q) || !frame.q ||
        !uint(frame.rev, 0x7fffffff) || !frame.rev || !uint(frame.final_rev, 0x7fffffff) ||
        !frame.final_rev || bytes(JSON.stringify(frame)) > 250) throw new Error("INVALID_FINAL_FRAME");
    return frame;
  }
  if (frame?.t === "SYNC_STATE" && frame.phase === "FINAL") {
    if (!keys(frame, "v t id s to rev phase mode final_rev") || frame.v !== 1 || !uuid.test(frame.id) ||
        !uuid.test(frame.s) || !hex16.test(frame.to) || !uint(frame.rev, 0x7fffffff) || !frame.rev ||
        !uint(frame.final_rev, 0x7fffffff) || !frame.final_rev ||
        !["ORIENT", "VALIDATED", "WHITE", "TREE"].includes(frame.mode) ||
        bytes(JSON.stringify(frame)) > 250) throw new Error("INVALID_FINAL_FRAME");
    return frame;
  }
  throw new Error("INVALID_FINAL_FRAME");
}

export function validateIncoming(m) {
  if (m?.v === 2) {
    if (m.t === "GATEWAY_CAPS" && keys(m, "v t b race ordered_rx") &&
        hex16.test(m.b) && m.race === 2 && typeof m.ordered_rx === "boolean") return m;
    if (m.t === "CLOCK_REPLY" && keys(m, "v t id gb ms") &&
        uuid.test(m.id) && hex16.test(m.gb) && uint(m.ms)) return m;
    if (m.t === "RACE_RX_STATUS" && keys(m, "v t gb last_r ms lost") &&
        hex16.test(m.gb) && [m.last_r, m.ms, m.lost].every((value) => uint(value))) return m;
    if (m.t === "RX_GAP" && keys(m, "v t gb r reason") && hex16.test(m.gb) &&
        uint(m.r) && m.r > 0 && ["INVALID", "DROPPED"].includes(m.reason)) return m;
    if (m.t === "RADIO_RX" && keys(m, "v t source duplicate gb r ms frame") &&
        /^[0-9a-f]{12}$/.test(m.source) && typeof m.duplicate === "boolean" &&
        hex16.test(m.gb) && uint(m.r) && m.r > 0 && uint(m.ms)) {
      validateRaceFrame(m.frame, "SHAKE");
      return m;
    }
    if (m.t === "RADIO_RX" && keys(m, "v t source duplicate gb frame") &&
        /^[0-9a-f]{12}$/.test(m.source) && typeof m.duplicate === "boolean" && hex16.test(m.gb)) {
      validateRaceFrame(m.frame, "RACE_ACK");
      return m;
    }
    throw new Error("INVALID_V2_ENVELOPE");
  }
  if (!m || m.v !== 1) throw new Error("INVALID_VERSION");
  const fields = {
    GATEWAY_READY: "v t b channel radio_ready s",
    HOST_SYNC_RESULT: "v t id s channel result",
    RADIO_TX_RESULT: "v t id result",
    RADIO_TX_STATUS: "v t id attempt result",
    RADIO_RX: "v t source duplicate frame",
    HEARTBEAT: "v t b s uptime_ms rx tx duplicates errors rx_dropped tx_dropped output_dropped",
    DEVICE_STATUS: "v t h b rx duplicates last_seen_ms",
    DEVICES_END: "v t offset next total",
    TRANSPORT_ERROR: "v t code id",
  };
  // The legacy HEARTBEAT shape stays accepted for an older Gateway.
  const heartbeat = m.t === "HEARTBEAT" && keys(m, `${fields.HEARTBEAT} ${HEARTBEAT_HEALTH}`);
  if (!fields[m.t] || !(heartbeat || keys(m, fields[m.t]))) throw new Error("INVALID_ENVELOPE");
  if ("b" in m && !hex16.test(m.b)) throw new Error("INVALID_BOOT");
  if ("s" in m && m.s !== null && !uuid.test(m.s)) throw new Error("INVALID_SESSION");
  if ("id" in m && !(m.t === "TRANSPORT_ERROR" && m.id === null) && !uuid.test(m.id)) {
    throw new Error("INVALID_ID");
  }
  if (m.t === "GATEWAY_READY" && (!uint(m.channel, 11) || m.channel < 1 ||
      typeof m.radio_ready !== "boolean")) throw new Error("INVALID_READY");
  if (m.t === "HOST_SYNC_RESULT" && (!uuid.test(m.s) || !uint(m.channel, 11) ||
      m.channel < 1 || m.result !== "SYNCED")) throw new Error("INVALID_SYNC");
  if (m.t === "RADIO_TX_RESULT" && !["QUEUED", "DRIVER_ERROR"].includes(m.result)) {
    throw new Error("INVALID_RESULT");
  }
  if (m.t === "RADIO_TX_STATUS" && (!uint(m.attempt, 3) || m.attempt < 1 ||
      !["DRIVER_ACCEPTED", "DRIVER_ERROR"].includes(m.result))) throw new Error("INVALID_STATUS");
  if (m.t === "RADIO_RX" && (!/^[0-9a-f]{12}$/.test(m.source) ||
      typeof m.duplicate !== "boolean" || !m.frame || Array.isArray(m.frame) ||
      m.frame.v !== 1 || !["HELLO", "PRESENCE", "ASSIGN_ACK", "GAME_START_ACK", "CELEBRATE_ACK", "ORIENTATION_LOCKED", "SYNC_REQUEST", "SESSION_END_ACK"].includes(m.frame.t) ||
      bytes(JSON.stringify(m.frame)) > 250)) throw new Error("INVALID_RADIO_RX");
  if (m.t === "RADIO_RX" && m.frame.t === "ORIENTATION_LOCKED") { validateFinalFrame(m.frame); }
  if (m.t === "HEARTBEAT" && ["uptime_ms", "rx", "tx", "duplicates", "errors",
    "rx_dropped", "tx_dropped", "output_dropped"].some((key) => !uint(m[key]))) {
    throw new Error("INVALID_HEARTBEAT");
  }
  if (heartbeat && (typeof m.fw !== "string" || !/^[\x21-\x7e]{0,32}$/.test(m.fw) ||
      ["telemetry_dropped", "heap_free", "heap_min", "out_peak", "rxq_peak"].some((key) => !uint(m[key])))) {
    throw new Error("INVALID_HEARTBEAT");
  }
  if (m.t === "DEVICE_STATUS" && (!hex16.test(m.h) ||
      ["rx", "duplicates", "last_seen_ms"].some((key) => !uint(m[key])))) throw new Error("INVALID_DEVICE");
  if (m.t === "DEVICES_END" && ["offset", "next", "total"].some((key) => !uint(m[key], 70))) {
    throw new Error("INVALID_PAGE");
  }
  if (m.t === "TRANSPORT_ERROR" && (typeof m.code !== "string" || !/^[A-Z_]{1,40}$/.test(m.code))) {
    throw new Error("INVALID_ERROR");
  }
  return m;
}

export function encode(message) {
  if (message?.v === 2) {
    if (message.t === "HOST_CAPS" && keys(message, "v t")) return new TextEncoder().encode(`${JSON.stringify(message)}\n`);
    if (message.t === "HOST_CLOCK" && keys(message, "v t id") && uuid.test(message.id)) {
      return new TextEncoder().encode(`${JSON.stringify(message)}\n`);
    }
    if (message.t !== "HOST_RADIO_TX" || !keys(message, "v t id frame") || !uuid.test(message.id)) {
      throw new Error("INVALID_V2_ENVELOPE");
    }
    validateRaceFrame(message.frame, "RACE_SET");
    const line = JSON.stringify(message);
    if (bytes(line) > 1024) throw new Error("LINE_TOO_LONG");
    return new TextEncoder().encode(`${line}\n`);
  }
  if (!message || message.v !== 1) throw new Error("INVALID_VERSION");
  if (message.t === "HOST_STATUS") {
    if (!keys(message, "v t")) throw new Error("INVALID_STATUS");
  } else if (message.t === "HOST_SYNC") {
    if (!(keys(message, "v t id s channel") ||
        (keys(message, "v t id s channel from") && uuid.test(message.from))) || !uuid.test(message.id) ||
        !uuid.test(message.s) || !uint(message.channel, 11) || message.channel < 1) {
      throw new Error("INVALID_SYNC");
    }
  } else if (message.t === "HOST_RADIO_TX") {
    if (!keys(message, "v t id frame") || !uuid.test(message.id) ||
        !message.frame || message.frame.v !== 1 ||
      !["HELLO_ACK", "ASSIGN", "GAME_START", "CELEBRATE", "SYNC_STATE", "EVENT_ACK", "BUDDY_REBOOT", "SESSION_END", "FINAL_ORIENT", "FINAL_GO", "FINAL_TREE"].includes(message.frame.t) ||
        bytes(JSON.stringify(message.frame)) > 250) throw new Error("INVALID_TX");
    if (["FINAL_ORIENT", "FINAL_GO", "FINAL_TREE"].includes(message.frame.t) ||
        (message.frame.t === "SYNC_STATE" && message.frame.phase === "FINAL")) {
      validateFinalFrame(message.frame);
    }
  } else {
    throw new Error("UNKNOWN_HOST_TYPE");
  }
  const line = JSON.stringify(message);
  if (bytes(line) > 1024) throw new Error("LINE_TOO_LONG");
  return new TextEncoder().encode(`${line}\n`);
}

export class JsonLines {
  constructor(onMessage, onError) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.buffer = [];
    this.dropping = false;
  }

  async push(chunk) {
    for (const byte of chunk) {
      if (byte === 10) {
        if (!this.dropping && this.buffer.length) {
          let message;
          try {
            if (this.buffer.at(-1) === 13) this.buffer.pop();
            const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(this.buffer));
            message = JSON.parse(line);
            if (JSON.stringify(message) !== line) throw new Error("NON_COMPACT_JSON");
            validateIncoming(message);
          } catch (error) {
            this.onError(error);
            message = null;
          }
          this.buffer = [];
          if (message) await this.onMessage(message);
        }
        this.buffer = [];
        this.dropping = false;
      } else if (!this.dropping) {
        this.buffer.push(byte);
        if (this.buffer.length > 1024) {
          this.buffer = [];
          this.dropping = true;
          this.onError(new Error("LINE_TOO_LONG"));
        }
      }
    }
  }
}
