import { alternatives, layout } from "./console-layout.js";

const states = new Map([
  ...["failure", "failed", "exhausted", "expired"].map((name) => [name, "failed"]),
  ...["success", "graduated", "done"].map((name) => [name, "done"]),
  ...["uncertain", "unknown", "invalidated"].map((name) => [name, "uncertain"]),
]);
function stateOf(value) {
  return states.get(value) ?? "observed";
}
function add(model, key, label, { kind, detail }) {
  if (!model.nodes.has(key)) {
    model.nodes.set(key, { key, label, kind, detail: { ...detail }, state: "unknown" });
  }
  return key;
}
function link(model, from, to, label) {
  const id = JSON.stringify([from, to, label]);
  if (!model.edges.has(id)) {
    model.edges.set(id, { from, to, label, active: false, current: false });
  }
  return model.edges.get(id);
}
function eventKey(model, name) {
  return add(model, `event:${name}`, name, { kind: "event", detail: { event: name } });
}
function outcome(model, name) {
  return add(model, `outcome:${name}`, name, { kind: "outcome", detail: { disposition: name } });
}
function addCapability(model, node) {
  const kind = (node.kind === "service" && node.kind) || "capability";
  const key = add(model, `cap:${node.id}`, node.id, { kind, detail: node });
  for (const dependency of node.dependsOn) {
    link(model, `cap:${dependency}`, key, "requires");
  }
  for (const name of Object.values(node.outcomes ?? {}).flat()) {
    link(model, key, eventKey(model, name), "returns");
  }
  if (node.kind === "daemon-stream") {
    for (const name of node.actions) {
      link(model, key, eventKey(model, name), "stream");
    }
  }
}
function destination(model, rule, path) {
  const { kind, action, cap } = path;
  if (kind === "stop" || (kind === "subscription" && rule.when !== "program.started")) {
    return outcome(model, action);
  }
  if (kind === "emit") {
    return eventKey(model, action);
  }
  if (kind === "awakeable") {
    const key = add(model, `input:${action}`, action, { kind: "callback", detail: { port: action } });
    link(model, key, eventKey(model, action), "wake");
    return key;
  }
  if (kind === "attach") {
    return add(model, `child:${action}`, action, { kind: "child", detail: { port: action } });
  }
  if (path.caller) {
    return add(model, `caller:${action}`, action, { kind: "caller", detail: path });
  }
  if (cap) {
    return `cap:${cap}`;
  }
  const matches = model.caps.filter((item) =>
    item.actions.some((name) => action === name || action === `${item.id}.${name}`),
  );
  if (matches.length === 1) {
    return `cap:${matches[0].id}`;
  }
  return add(model, `action:${action}`, action, { kind: "action", detail: path });
}
function decision({ policyMode }) {
  return (policyMode === "human" && "person") || "decision";
}
function addRule(model, rule) {
  if (rule.kind === "reducer") {
    const key = add(model, `reducer:${rule.id}`, rule.id, { kind: "reducer", detail: rule });
    link(model, eventKey(model, rule.when), key, "reduce");
    return;
  }
  const key = add(model, `rule:${rule.id}`, rule.id, { kind: "rule", detail: rule });
  link(model, eventKey(model, rule.when), key, "when");
  let source = key;
  if (rule.kind === "choose") {
    source = add(model, `choice:${rule.id}`, rule.when, {
      kind: decision(rule),
      detail: { rule: rule.id, kind: "choice" },
    });
    link(model, key, source, "choose");
  }
  const branches = [];
  for (const path of rule.paths) {
    const target = destination(model, rule, path);
    const edge = link(model, source, target, path.action);
    if (path.kind === "subscription" && rule.when === "program.started") {
      for (const name of model.signals) {
        link(model, target, eventKey(model, name), "returns");
      }
    }
    for (const name of model.outcomes.get(path.action) ?? []) {
      link(model, target, eventKey(model, name), "returns");
    }
    branches.push({ path, edge });
  }
  model.rules.set(rule.id, branches);
}
function plan(data, currentSeq) {
  const caps = data.nodes.filter((node) => node.dependsOn);
  const model = {
    currentSeq,
    signals: data.nodes
      .filter((n) => n.kind === "subscription" && n.when !== "program.started")
      .map((n) => n.when),
    outcomes: new Map(Object.entries(data.outcomes ?? {})),
    nodes: new Map(),
    edges: new Map(),
    rules: new Map(),
    caps,
    clusters: data.nodes.filter((node) => node.kind === "cluster"),
    focus: new Set(),
  };
  for (const cap of caps) {
    addCapability(model, cap);
  }
  for (const cluster of model.clusters) {
    for (const wire of cluster.wires) {
      link(model, `cap:${wire.from}`, `cap:${wire.to}`, wire.port);
    }
  }
  for (const node of data.nodes) {
    if (node.paths || node.kind === "reducer") {
      addRule(model, node);
    }
    if (node.kind === "keyed") {
      const key = add(model, `scope:${node.id}`, node.id, { kind: "scope", detail: node });
      for (const name of node.events) {
        link(model, key, eventKey(model, name), "keyed");
      }
    }
  }
  return model;
}
function mark(model, key, record, state = "observed") {
  const node = model.nodes.get(key);
  if (!node) {
    return;
  }
  node.state = state;
  if (record.seq !== undefined) {
    node.detail.lastSeq = record.seq;
    node.detail.lastAt = record.at;
  }
  model.focus.add(key);
}
function witness(model, edge, record) {
  edge.active = true;
  edge.current = record.seq === model.currentSeq;
  mark(model, edge.from, record);
  mark(model, edge.to, record);
}
function matchesRecord(path, record) {
  if (["stop", "subscription"].includes(path.kind) && path.action === record.disposition) {
    return true;
  }
  if (path.kind === "awakeable") {
    return record.phase === "waiting" && ["reduce", "select"].includes(record.kind);
  }
  if (path.kind === "emit") {
    return path.action === record.event;
  }
  if (!["committed", "sent"].includes(record.phase) && record.kind !== "receipt") {
    return false;
  }
  return path.action === record.action || (path.cap && `${path.cap}.${path.action}` === record.action);
}
function follow(model, record) {
  const matching = model.rules.get(record.rule)?.filter(({ path }) => matchesRecord(path, record)) ?? [];
  const [branch] = matching;
  if (!branch || matching.some((item) => item.edge !== branch.edge)) {
    return;
  }
  const { edge } = branch;
  witness(model, edge, record);
  if (record.kind === "receipt" && record.outcome) {
    witness(model, link(model, edge.to, eventKey(model, record.outcome), "returns"), record);
    mark(model, edge.to, record, "received");
  } else if (record.phase === "sent" && edge.current) {
    mark(model, edge.to, record, "sent");
  } else if (edge.current && branch.path.kind === "awakeable") {
    mark(model, edge.to, record, "waiting");
  }
}
function traceRule(model, record, kind, label) {
  const key = `${kind}:${record[kind]}`;
  const node = model.nodes.get(key);
  if (!node || record[kind] === undefined) {
    return;
  }
  mark(model, key, record);
  if (node.detail.when === record.event) {
    witness(model, link(model, `event:${record.event}`, key, label), record);
  }
}
function trace(model, record) {
  model.focus.clear();
  if (record.event) {
    const key = eventKey(model, record.event);
    mark(model, key, record);
    if (record.kind === "awake" && model.nodes.has(`input:${record.event}`)) {
      witness(model, link(model, `input:${record.event}`, key, "wake"), record);
    }
    if (record.kind === "keyed" && model.nodes.has(`scope:${record.scope}`)) {
      witness(model, link(model, `scope:${record.scope}`, key, "keyed"), record);
    }
  }
  traceRule(model, record, "rule", "when");
  traceRule(model, record, "reducer", "reduce");
  const choice = `choice:${record.rule}`;
  if (model.nodes.has(choice) && (record.phase === "choosing" || record.kind === "select")) {
    witness(model, link(model, `rule:${record.rule}`, choice, "choose"), record);
    if (record.phase === "choosing" && record.seq === model.currentSeq) {
      mark(model, choice, record, "waiting");
    }
  }
  follow(model, record);
  if (record.disposition && record.disposition !== "settling") {
    mark(model, outcome(model, record.disposition), record, stateOf(record.disposition));
  }
}
function snapshot(model, data, live) {
  for (const child of data.attached ?? []) {
    const root = add(model, "parent", data.name, { kind: "program", detail: { id: data.id } });
    const detail = { port: child.port };
    const key = add(model, `child:${child.port}`, child.port, { kind: "child", detail });
    const attachment = link(model, root, key, "attached");
    if (live) {
      attachment.active = true;
      mark(model, root, data, stateOf(data.disposition ?? data.phase));
    }
    if (live) {
      const node = model.nodes.get(key);
      Object.assign(node.detail, child);
      node.state = stateOf(child.state);
    }
  }
  if (!live) {
    return;
  }
  for (const pending of data.pending?.filter(() => data.phase === "waiting") ?? []) {
    const key = add(model, `input:${pending.port}`, pending.port, { kind: "callback", detail: pending });
    Object.assign(model.nodes.get(key).detail, pending);
    mark(model, key, pending, "waiting");
  }
  if (data.choice) {
    const key = `choice:${data.choice.decision}`;
    const kind = decision(data.choice);
    add(model, key, data.choice.role, { kind, detail: data.choice });
    const node = model.nodes.get(key);
    Object.assign(node.detail, data.choice);
    node.kind = kind;
    node.label = data.choice.role ?? "Decision";
    mark(model, key, data, "waiting");
  }
  if (data.disposition && data.disposition !== "settling") {
    mark(model, outcome(model, data.disposition), data, stateOf(data.disposition));
  }
  alternatives(model, data);
}

export function graph(data, selectedSeq, collapsed) {
  const cursor = data.events.find(({ seq }) => selectedSeq === null || seq <= selectedSeq);
  const model = plan(data, cursor?.seq);
  for (const record of data.events.toReversed().filter(({ seq }) => seq <= cursor?.seq)) {
    trace(model, record);
  }
  if (cursor?.event && cursor.phase !== "closed") {
    mark(model, `event:${cursor.event}`, cursor, "current");
  }
  snapshot(model, data, selectedSeq === null);
  const edges = [...model.edges.values()].filter(
    ({ from, to }) => model.nodes.has(from) && model.nodes.has(to),
  );
  return layout([...model.nodes.values()], edges, model.clusters, { focus: model.focus, collapsed });
}
