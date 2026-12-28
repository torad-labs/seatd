const nodeWidth = 204;
const nodeHeight = 64;
const midHeight = 32;
const margin = 12;
const rowGap = 36;
const columnGap = 36;
const heading = 36;
const laneGap = 12;
const focusLimit = 9;

// Walk outwards from the cursor, preferring witnessed branches over alternatives.
function neighborhood(nodes, edges, focus) {
  const links = new Map(nodes.map(({ key }) => [key, []]));
  for (const { from, to } of edges.toSorted((a, b) => Number(b.active) - Number(a.active))) {
    links.get(from).push(to);
    links.get(to).push(from);
  }
  const visible = new Set([...focus].slice(0, focusLimit));
  if (visible.size === 0) {
    visible.add(nodes[0].key);
  }
  for (const key of visible) {
    for (const next of links.get(key)) {
      if (visible.size >= focusLimit) {
        return visible;
      }
      visible.add(next);
    }
  }
  return visible;
}

function closesLoop(links, { from, to }) {
  const reachable = new Set([to]);
  for (const key of reachable) {
    if (key === from) {
      return true;
    }
    for (const next of links.get(key)) {
      reachable.add(next);
    }
  }
  return false;
}

// Visit from entries first, even when rules were declared in reverse order.
// Admit witnessed edges first so an unused alternative cannot turn one back.
function ordered(nodes, edges) {
  const pending = new Map(nodes.map(({ key }) => [key, []]));
  const targets = new Set();
  for (const edge of edges.toSorted((a, b) => Number(b.active) - Number(a.active))) {
    pending.get(edge.from).push(edge);
    targets.add(edge.to);
  }
  const keys = [...pending.keys()];
  const roots = keys.filter((key) => key === "event:program.started" || !targets.has(key));
  const order = [];
  for (const root of [...roots, ...keys]) {
    const queue = new Set([root]);
    for (const key of queue) {
      for (const edge of pending.get(key) ?? []) {
        order.push(edge);
        queue.add(edge.to);
      }
      pending.delete(key);
    }
  }
  return order.toSorted((a, b) => Number(b.active) - Number(a.active));
}

function columns(nodes, edges) {
  const links = new Map(nodes.map(({ key }) => [key, []]));
  const parents = new Map(nodes.map(({ key }) => [key, []]));
  for (const edge of ordered(nodes, edges)) {
    if (!closesLoop(links, edge)) {
      links.get(edge.from).push(edge.to);
      parents.get(edge.to).push(edge.from);
    }
  }
  const remaining = new Map(nodes.map(({ key }) => [key, parents.get(key).length]));
  const queue = nodes.filter(({ key }) => remaining.get(key) === 0).map(({ key }) => key);
  const ranks = new Map(queue.map((key) => [key, 0]));
  let last = 0;
  for (const key of queue) {
    for (const next of links.get(key)) {
      const rank = Math.max(ranks.get(next) ?? 0, ranks.get(key) + 1);
      ranks.set(next, rank);
      last = Math.max(last, rank);
      remaining.set(next, remaining.get(next) - 1);
      if (remaining.get(next) === 0) {
        queue.push(next);
      }
    }
  }
  for (const node of nodes) {
    if (node.kind === "outcome" && links.get(node.key).length === 0) {
      ranks.set(node.key, last);
    }
  }
  return { parents, ranks };
}

function bandsFor(nodes, clusters) {
  const membership = new Map(nodes.map(({ key }) => [key, []]));
  for (const cluster of clusters) {
    for (const id of cluster.actions) {
      membership.get(`cap:${id}`)?.push(cluster.id);
    }
    for (const id of cluster.ruleIds ?? []) {
      membership.get(`rule:${id}`)?.push(cluster.id);
      membership.get(`choice:${id}`)?.push(cluster.id);
    }
  }
  // A shared capability has one identity, not a copy for each cluster.
  const bands = new Map();
  for (const node of nodes) {
    const label = membership.get(node.key).join(" · ");
    if (!bands.has(label)) {
      bands.set(label, { label, members: [], above: [], below: [] });
    }
    bands.get(label).members.push(node);
  }
  return [...bands.values()];
}

function orderRows(bands, edges, { ranks, parents }) {
  const main = new Set(edges.filter(({ active }) => active).flatMap(({ from, to }) => [from, to]));
  const rows = new Map();
  function center(key) {
    const prior = parents.get(key);
    return prior.reduce((sum, id) => sum + (rows.get(id) ?? 0), 0) / Math.max(1, prior.length);
  }
  for (const band of bands) {
    const columnsByRank = new Map();
    for (const node of band.members) {
      const rank = ranks.get(node.key);
      if (!columnsByRank.has(rank)) {
        columnsByRank.set(rank, []);
      }
      columnsByRank.get(rank).push(node);
    }
    band.members = [];
    for (const [, column] of [...columnsByRank].sort(([a], [b]) => a - b)) {
      column.sort(
        (a, b) =>
          Number(main.has(b.key)) - Number(main.has(a.key)) ||
          Number(b.detail.lastSeq !== undefined) - Number(a.detail.lastSeq !== undefined) ||
          center(a.key) - center(b.key),
      );
      for (const [row, node] of column.entries()) {
        rows.set(node.key, row);
        band.members.push(node);
      }
    }
  }
}

function assignLanes(bands, edges, ranks) {
  const owner = new Map();
  for (const band of bands) {
    for (const node of band.members) {
      owner.set(node.key, band);
    }
  }
  for (const edge of edges) {
    const band = owner.get(edge.from);
    const distance = ranks.get(edge.to) - ranks.get(edge.from);
    if (distance <= 0) {
      band.below.push(edge);
    } else if (distance > 1) {
      band.above.push(edge);
    }
  }
}

function position(band, ranks, top) {
  const rows = new Map();
  let left = Number.POSITIVE_INFINITY;
  let right = 0;
  let bottom = top;
  let inset = margin;
  if (band.label) {
    inset = heading;
  }
  for (const node of band.members) {
    const rank = ranks.get(node.key);
    const row = rows.get(rank) ?? 0;
    node.x = columnGap + rank * (nodeWidth + columnGap);
    node.y = top + inset + row * (nodeHeight + rowGap);
    rows.set(rank, row + 1);
    left = Math.min(left, node.x - margin);
    right = Math.max(right, node.x + nodeWidth + margin);
    bottom = Math.max(bottom, node.y + nodeHeight + margin);
  }
  return { label: band.label, x: left, y: top, width: right - left, height: bottom - top };
}

function route(edge, byKey, lane, offset) {
  const start = byKey.get(edge.from);
  const end = byKey.get(edge.to);
  const x = start.x + nodeWidth;
  const y = start.y + midHeight;
  const target = end.y + midHeight;
  if (lane === undefined) {
    const bend = x + columnGap / 2 + offset;
    return `M${x} ${y} H${bend} V${target} H${end.x}`;
  }
  const outward = x + margin + offset;
  const inward = end.x - margin - offset;
  return `M${x} ${y} H${outward} V${lane} H${inward} V${target} H${end.x}`;
}

function paths(edges, nodes, lanes) {
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const tracks = 7;
  const separation = 2;
  for (const [index, edge] of edges.entries()) {
    const offset = (index % tracks) * separation;
    edge.path = route(edge, byKey, lanes.get(edge), offset);
  }
}

function layout(nodes, edges, clusters, { focus, collapsed }) {
  let shown = nodes;
  let links = edges;
  if (collapsed && nodes.length > focusLimit) {
    const visible = neighborhood(nodes, edges, focus);
    shown = nodes.filter(({ key }) => visible.has(key));
    links = edges.filter(({ from, to }) => visible.has(from) && visible.has(to));
  }
  const { ranks, parents } = columns(shown, links);
  const bands = bandsFor(shown, clusters);
  orderRows(bands, links, { ranks, parents });
  assignLanes(bands, links, ranks);
  const groups = [];
  const lanes = new Map();
  let width = 0;
  let height = margin;
  for (const band of bands) {
    for (const edge of band.above) {
      lanes.set(edge, height);
      height += laneGap;
    }
    const rect = position(band, ranks, height);
    if (rect.label) {
      groups.push(rect);
    }
    width = Math.max(width, rect.x + rect.width + margin);
    height += rect.height + margin;
    for (const edge of band.below) {
      lanes.set(edge, height);
      height += laneGap;
    }
    height += margin;
  }
  paths(links, shown, lanes);
  return { nodes: shown, edges: links, groups, width, height };
}

function excluded(model) {
  const evidence = new Set(
    [...model.edges.values()].filter((e) => e.active && e.label === "returns").map((e) => e.from),
  );
  const untaken = new Set();
  for (const edge of model.edges.values()) {
    if (!edge.active && evidence.has(edge.from) && edge.label === "returns") {
      untaken.add(edge.to);
    }
  }
  for (const branches of model.rules.values()) {
    if (branches.some(({ edge }) => edge.active)) {
      for (const { edge } of branches.filter((b) => !b.edge.active)) {
        untaken.add(edge.to);
      }
    }
  }
  return untaken;
}
function alternatives(model, { phase, events, revision, more, disposition, hasJournal }) {
  // A page boundary or gap can hide the very step we are trying to label.
  const complete = hasJournal && !more && events.length === revision;
  if (!complete || events.some(({ seq }, i) => seq !== revision - i)) {
    return;
  }
  const untaken = excluded(model);
  for (const node of model.nodes.values()) {
    if (node.state === "unknown" && phase !== "closed") {
      node.state = "not reached yet";
    } else if (
      node.state === "unknown" &&
      (untaken.has(node.key) ||
        untaken.has(`event:${node.detail.when}`) ||
        (node.kind === "outcome" && ["success", "failure", "graduated"].includes(disposition)))
    ) {
      node.state = "not taken";
    }
  }
}

export { alternatives, layout, nodeWidth };
