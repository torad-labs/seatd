import { graph } from "./console-graph.js";
import { nodeWidth as width } from "./console-layout.js";
import { byId } from "./console-view.js";

const percent = 100;
const inset = 12;
const heading = 19;
const height = 64;
const half = 2;
const readable = 0.57;
const far = 0.04;
const close = 3;
const magnification = 1.25;
const step = 60;
const fullLimit = 22;
const ink = 18;
const svg = byId("map");
let model;
let run;
let selected = null;
let choose;
let collapsed = false;
let scale = 1;
let x = 0;
let y = 0;
let drag;
function shape(tag, attrs, text = "") {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [attr, value] of Object.entries(attrs)) {
    el.setAttribute(attr, String(value));
  }
  el.textContent = text;
  return el;
}
function viewport() {
  svg.setAttribute("viewBox", `${x} ${y} ${svg.clientWidth / scale} ${svg.clientHeight / scale}`);
  byId("scale").textContent = `${Math.round(scale * percent)}%`;
}
function center(cx, cy) {
  x = cx - svg.clientWidth / (half * scale);
  y = cy - svg.clientHeight / (half * scale);
  viewport();
}
function zoom(factor) {
  const cx = x + svg.clientWidth / (half * scale);
  const cy = y + svg.clientHeight / (half * scale);
  scale = Math.min(close, Math.max(far, scale * factor));
  center(cx, cy);
}
function fitMap() {
  if (!model) {
    return;
  }
  scale = Math.min(1, svg.clientWidth / model.width, svg.clientHeight / model.height);
  center(model.width / half, model.height / half);
}
function focus(node) {
  scale = Math.max(scale, 1);
  center(node.x + width / half, node.y + height / half);
}
function marker(id, color) {
  const arrow = shape("marker", {
    id,
    viewBox: "0 0 10 10",
    refX: 9,
    refY: 5,
    markerWidth: 6,
    markerHeight: 6,
    orient: "auto-start-reverse",
  });
  arrow.append(shape("path", { d: "M0 0 L10 5 L0 10 Z", fill: color }));
  return arrow;
}
function drawEdge(edge) {
  let stroke = "var(--wire)";
  let end = "arrow";
  if (edge.active) {
    stroke = "var(--blue)";
    end = "taken";
  }
  const line = shape("path", {
    d: edge.path,
    fill: "none",
    stroke,
    "marker-end": `url(#${end})`,
    "data-active": edge.active,
    "data-current": edge.current,
  });
  line.append(shape("title", {}, `${edge.from} → ${edge.to}: ${edge.label}`));
  return line;
}
function select(node, group) {
  svg.querySelector("[aria-pressed=true]")?.setAttribute("aria-pressed", "false");
  group.setAttribute("aria-pressed", "true");
  const names = new Map(model.nodes.map((n) => [n.key, n.label]));
  function edges(side, other) {
    return model.edges
      .filter((e) => e[side] === node.key)
      .map((e) => ({ label: e.label, name: names.get(e[other]), active: e.active }));
  }
  choose({
    ...node.detail,
    node: node.label,
    kind: node.kind,
    component: node.detail.kind,
    status: node.state,
    lastEvent: run.events.find((e) => e.seq === node.detail.lastSeq),
    incoming: edges("to", "from"),
    outgoing: edges("from", "to"),
  });
}
function drawNode(node) {
  const group = shape("g", {
    transform: `translate(${node.x} ${node.y})`,
    role: "button",
    tabindex: 0,
    "data-state": node.state,
    "data-node": node.key,
    "aria-label": `${node.kind}: ${node.label}, ${node.state}`,
  });
  let { label } = node;
  if (label.length > ink) {
    label = `${label.slice(0, ink)}…`;
  }
  group.append(
    shape("title", {}, node.label),
    shape("rect", { width, height, rx: 8 }),
    shape("text", { x: 10, y: 20 }, node.kind),
    shape("text", { x: 10, y: 46 }, label),
    shape("text", { x: width - inset, y: 20, "text-anchor": "end" }, node.state),
  );
  group.onclick = () => {
    select(node, group);
    if (scale < readable) {
      focus(node);
    }
  };
  group.onfocus = () => {
    if (group.matches(":focus-visible")) {
      focus(node);
    }
  };
  group.onkeydown = (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(node, group);
    }
  };
  return group;
}
function render(reset, autoFocus = false) {
  model = graph(run, selected, collapsed);
  if (reset && !collapsed && model.nodes.length > fullLimit && autoFocus) {
    collapsed = true;
    model = graph(run, selected, true);
  }
  const defs = shape("defs", {});
  defs.append(marker("arrow", "var(--wire)"), marker("taken", "var(--blue)"));
  svg.replaceChildren(defs);
  for (const band of model.groups) {
    svg.append(
      shape("rect", {
        x: band.x,
        y: band.y,
        width: band.width,
        height: band.height,
        rx: 12,
        fill: "var(--mark)",
        "fill-opacity": 0.5,
        stroke: "var(--wire)",
        "stroke-dasharray": "5 4",
      }),
      shape("text", { x: band.x + inset, y: band.y + heading }, band.label),
    );
  }
  for (const edge of model.edges.toSorted((a, b) => Number(a.active) - Number(b.active))) {
    svg.append(drawEdge(edge));
  }
  for (const node of model.nodes) {
    svg.append(drawNode(node));
  }
  byId("count").textContent = `${model.nodes.length} nodes shown`;
  byId("collapse").setAttribute("aria-pressed", String(collapsed));
  byId("collapse").textContent = "Focus path";
  if (collapsed) {
    byId("collapse").textContent = "Show all";
  }
  if (reset) {
    fitMap();
    const here =
      model.nodes.find((node) => node.state === "current" || node.state === "waiting") ??
      model.nodes.find((node) => node.key === "event:program.started");
    if (here && scale < readable) {
      focus(here);
    }
  }
}
function draw(data, seq, onSelect) {
  const reset = run?.id !== data.id;
  if (reset) {
    collapsed = data.nodes.length > fullLimit;
  }
  run = data;
  selected = seq;
  choose = onSelect;
  render(reset || collapsed, reset);
}
byId("fit").onclick = fitMap;
byId("plus").onclick = () => zoom(magnification);
byId("minus").onclick = () => zoom(1 / magnification);
byId("collapse").onclick = () => {
  if (run) {
    collapsed = !collapsed;
    render(true);
  }
};
byId("locate").onclick = () => {
  const query = byId("find").value.trim().toLowerCase();
  if (!(run && query)) {
    return;
  }
  if (collapsed) {
    collapsed = false;
    render(true);
  }
  const node = model.nodes.find((n) => n.label.toLowerCase().includes(query));
  if (node) {
    focus(node);
    select(
      node,
      Array.from(svg.querySelectorAll("g")).find((g) => g.dataset.node === node.key),
    );
  } else {
    byId("count").textContent = "No matching node";
  }
};
svg.onpointerdown = (event) => {
  if (event.target.closest("g")) {
    return;
  }
  svg.setPointerCapture(event.pointerId);
  drag = { x, y, px: event.clientX, py: event.clientY };
};
svg.onpointermove = (event) => {
  if (drag) {
    x = drag.x - (event.clientX - drag.px) / scale;
    y = drag.y - (event.clientY - drag.py) / scale;
    viewport();
  }
};
svg.onlostpointercapture = () => {
  drag = null;
};
function navigateMap(event) {
  if (event.target === byId("find")) {
    return;
  }
  const directions = new Map([
    ["ArrowRight", [1, 0]],
    ["ArrowLeft", [-1, 0]],
    ["ArrowUp", [0, -1]],
    ["ArrowDown", [0, 1]],
  ]);
  const dir = directions.get(event.key);
  if (dir !== undefined) {
    event.preventDefault();
    x += (dir[0] * step) / scale;
    y += (dir[1] * step) / scale;
    viewport();
  }
  if (event.key === "+") {
    zoom(magnification);
  }
  if (event.key === "-") {
    zoom(1 / magnification);
  }
  if (event.key === "Home") {
    fitMap();
  }
}
byId("tools").onkeydown = navigateMap;
svg.onkeydown = navigateMap;
new ResizeObserver(() => {
  if (model) {
    viewport();
  }
}).observe(svg);

function resetMap() {
  run = null;
  model = null;
  drag = null;
  selected = null;
  svg.replaceChildren();
  byId("scale").textContent = "";
  byId("count").textContent = "";
}

export { draw, resetMap };
