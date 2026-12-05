(function (root) {
  "use strict";

  const commands = Object.freeze([
    { id: 0, key: "stop", label: "Fin d'animation", icon: "square", group: "session" },
    { id: 1, key: "blackout", label: "Ecran noir", icon: "moon", group: "session" },
    { id: 2, key: "solid", label: "Couleur fixe", icon: "paint-bucket", group: "animation" },
    { id: 3, key: "pulse", label: "Pulsation", icon: "activity", group: "animation" },
    { id: 4, key: "rainbow", label: "Arc-en-ciel", icon: "rainbow", group: "animation" },
    { id: 5, key: "celebrate", label: "Celebration", icon: "sparkles", group: "animation" },
    { id: 6, key: "reset", label: "Recommencer le jeu", icon: "rotate-ccw", group: "session" },
    { id: 7, key: "pair", label: "Mode", group: "mode" },
    { id: 8, key: "power", label: "Alimentation", group: "bulb" },
    { id: 9, key: "brightness", label: "Intensite", group: "bulb" },
    { id: 10, key: "color", label: "Couleur", group: "bulb" },
    { id: 11, key: "white", label: "Blanc", group: "bulb" },
    { id: 12, key: "scene", label: "Scene", group: "bulb" }
  ]);
  const Command = Object.freeze(Object.fromEntries(commands.map((item) => [item.key, item.id])));
  const limits = Object.freeze({ minKelvin: 2200, maxKelvin: 6500, sceneCount: 15 });
  const LightSource = Object.freeze({ color: 0, white: 1, scene: 2 });
  const scenes = Object.freeze([
    { id: 1, name: "Wake up", description: "Lever de soleil : lumiere chaude et tamisee qui monte vers un blanc eclatant (30 s)." },
    { id: 2, name: "Bedtime", description: "Gradation chaude et apaisante qui descend jusqu'a l'extinction (30 s)." },
    { id: 3, name: "Candlelight", description: "Bougie dessinee avec une flamme qui vacille doucement." },
    { id: 4, name: "White spectrum", description: "Balayage fluide de toutes les nuances de blanc, du chaud au froid." },
    { id: 5, name: "Hot white", description: "Variations douces entre ambre et blanc naturel." },
    { id: 6, name: "Cold white", description: "Blanc neutre a glace, avec quelques eclats de givre." },
    { id: 7, name: "Fireplace", description: "Flammes qui montent : braises rouges, orange et jaunes." },
    { id: 8, name: "Ocean", description: "Vagues du bleu azur au bleu profond, avec de l'ecume." },
    { id: 9, name: "Glamour", description: "Coeur qui respire entre rouge passion et rose." },
    { id: 10, name: "Forest", description: "Feuillage du vert tendre au vert profond, rayons de soleil." },
    { id: 11, name: "Aurora", description: "Voiles d'aurore boreale du vert d'eau au bleu-violet." },
    { id: 12, name: "Party", description: "Blocs de couleurs vives qui changent rapidement." },
    { id: 13, name: "Desert", description: "Soleil dore qui voyage au-dessus de dunes cuivrees." },
    { id: 14, name: "Club", description: "Scintillement multicolore en fondu sur un battement bleu, violet, magenta." },
    { id: 15, name: "Christmas", description: "Sapin decore, boules rouges et dorees, neige qui tombe." }
  ]);
  const service = "c40b0001-72a2-4b6e-a4c7-91eaa5e0c001";
  const commandCharacteristic = "c40b0002-72a2-4b6e-a4c7-91eaa5e0c001";
  const statusCharacteristic = "c40b0003-72a2-4b6e-a4c7-91eaa5e0c001";
  const bulbCharacteristic = "c40b0004-72a2-4b6e-a4c7-91eaa5e0c001";

  function validValue(command, value) {
    if (!Number.isInteger(value) || value < 0) { return false; }
    switch (command) {
      case Command.pair:
      case Command.power: return value <= 1;
      case Command.brightness: return value <= 100;
      case Command.white: return value >= limits.minKelvin && value <= limits.maxKelvin;
      case Command.scene: return value >= 1 && value <= limits.sceneCount;
      default: return value <= 0xffffff;
    }
  }

  function encode({ command, session, sequence, durationMs, value }) {
    if (!commands.some((item) => item.id === command) ||
        !Number.isInteger(session) || session <= 0 || session > 0xffffffff ||
        !Number.isInteger(sequence) || sequence <= 0 || sequence > 0xffffffff ||
        !Number.isInteger(durationMs) || durationMs < 0 || durationMs > 60000 ||
        !validValue(command, value)) {
      throw new RangeError("Parametres de commande invalides.");
    }
    const bytes = new Uint8Array(20);
    const view = new DataView(bytes.buffer);
    bytes.set([69, 81, 1, command]);
    view.setUint32(4, session, true);
    view.setUint32(8, sequence, true);
    view.setUint16(12, durationMs, true);
    bytes[14] = value >>> 16;
    bytes[15] = value >>> 8;
    bytes[16] = value;
    return bytes;
  }

  function decodeStatus(view) {
    if (!(view instanceof DataView) || view.byteLength !== 20 ||
        view.getUint8(0) !== 69 || view.getUint8(1) !== 83 || view.getUint8(2) !== 1) {
      throw new Error("Reponse du relais incompatible.");
    }
    return {
      radioReady: Boolean(view.getUint8(3) & 1),
      paired: Boolean(view.getUint8(3) & 2),
      session: view.getUint32(4, true),
      sequence: view.getUint32(8, true),
      command: view.getUint8(12),
      result: view.getUint8(13),
      deviceId: view.getUint16(14, true),
      radioPackets: view.getUint32(16, true)
    };
  }

  function decodeBulbState(view) {
    if (!(view instanceof DataView) || view.byteLength !== 20 ||
        view.getUint8(0) !== 69 || view.getUint8(1) !== 66 || view.getUint8(2) !== 1) {
      throw new Error("Etat d'ampoule incompatible.");
    }
    return {
      on: view.getUint8(3) === 1,
      brightness: view.getUint8(4),
      source: view.getUint8(5),
      color: (view.getUint8(6) << 16) | (view.getUint8(7) << 8) | view.getUint8(8),
      kelvin: view.getUint16(9, true),
      scene: view.getUint8(11),
      paired: view.getUint8(12) === 1
    };
  }

  const protocol = Object.freeze({
    commands, Command, limits, LightSource, scenes, service, commandCharacteristic,
    statusCharacteristic, bulbCharacteristic, validValue, encode, decodeStatus, decodeBulbState
  });
  if (typeof module !== "undefined" && module.exports) { module.exports = protocol; }
  else { root.QuestProtocol = protocol; }
})(globalThis);