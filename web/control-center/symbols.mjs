function symbolParts(symbol, color) {
  if (!symbol || !Number.isInteger(symbol.id) || !/^[\p{L} -]{1,24}$/u.test(symbol.name) ||
      !Array.isArray(symbol.rows) || symbol.rows.length !== 8 ||
      symbol.rows.some((row) => typeof row !== "string" || !/^[01]{8}$/.test(row))) {
    throw new TypeError("Invalid symbol definition");
  }
  const normalizedColor = typeof color === "string" && /^#?[0-9a-f]{6}$/i.test(color)
    ? `#${color.replace(/^#/, "")}`
    : null;
  if (!normalizedColor) throw new TypeError("Invalid team color");

  const pixels = symbol.rows.flatMap((row, y) => [...row].flatMap((pixel, x) =>
    pixel === "1" ? [`M${x} ${y}h1v1h-1z`] : []));
  return { fill: normalizedColor, path: pixels.join("") };
}

export function symbolSvg(symbol, color) {
  const parts = symbolParts(symbol, color);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" role="img" aria-label="${symbol.name}"><path fill="${parts.fill}" d="${parts.path}"/></svg>`;
}

export function symbolElement(symbol, color) {
  const parts = symbolParts(symbol, color);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 8 8");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", symbol.name);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", parts.fill);
  path.setAttribute("d", parts.path);
  svg.append(path);
  return svg;
}
