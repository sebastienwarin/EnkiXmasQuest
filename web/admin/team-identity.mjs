const shapeLabels = { circle: "rond", square: "carr\u00e9", diamond: "losange" };

export function teamOptionLabel(team) {
  const name = team.team_name || `\u00c9quipe ${team.team_id}`;
  const shape = shapeLabels[team.team_shape];
  return shape ? `${name} \u00b7 ${shape}` : name;
}

export function teamMark(team) {
  if (!Object.hasOwn(shapeLabels, team?.team_shape) || !/^[0-9a-f]{6}$/i.test(team.color)) return null;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "team-mark");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", shapeLabels[team.team_shape]);
  svg.setAttribute("fill", `#${team.color}`);
  const tag = team.team_shape === "circle" ? "circle" : team.team_shape === "square" ? "rect" : "polygon";
  const shape = document.createElementNS("http://www.w3.org/2000/svg", tag);
  const attributes = tag === "circle" ? { cx: 8, cy: 8, r: 6 }
    : tag === "rect" ? { x: 2, y: 2, width: 12, height: 12 }
    : { points: "8,1 15,8 8,15 1,8" };
  for (const [key, value] of Object.entries(attributes)) shape.setAttribute(key, String(value));
  svg.append(shape);
  return svg;
}

export function renderTeamIdentity(element, team) {
  element.textContent = team ? team.team_name || `\u00c9quipe ${team.team_id}` : "";
  const mark = teamMark(team);
  if (mark) element.append(mark);
}