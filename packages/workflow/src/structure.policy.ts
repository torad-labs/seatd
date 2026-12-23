import { checkMigrations } from "./migration.policy.ts";
import type { JoinNode, WorkflowFact, WorkflowNode, WorkflowPlan, WorkflowRead } from "./plan.types.ts";
import { checkArtifact, matches, reject, text, validOutput } from "./schema.policy.ts";
import { hears, validTranslator } from "./selection.policy.ts";

function at(plan: WorkflowPlan, id: string): WorkflowNode {
  const spec = plan.nodes[id];
  if (!Object.hasOwn(plan.nodes, id) || spec === undefined) {
    reject("target", `Unknown node: ${id}`, [id]);
  }
  return spec;
}

function joined(plan: WorkflowPlan, id: string): JoinNode {
  const spec = at(plan, id);
  if (spec.kind !== "join") {
    reject("join", "A fork must name its join", [id]);
  }
  return spec;
}

function expected(plan: WorkflowPlan, node: WorkflowNode): readonly string[] {
  switch (node.kind) {
    case "end":
    case "abort":
      return [];
    case "observe":
    case "agent":
      return ["accepted"];
    case "human":
      if (node.protects.length > 0) {
        return ["approved", "rejected"];
      }
      return ["accepted"];
    case "activity":
    case "decision":
    case "decide":
      return node.outcomes;
    case "branch":
      return ["yes", "no"];
    case "fork":
      return joined(plan, node.join).members;
    case "join":
      return ["accepted", "failed", "cancelled", "replaced", "resolved"];
    default:
      throw new Error("Unknown workflow kind");
  }
}

function readType(plan: WorkflowPlan, read: WorkflowRead): string {
  const source = at(plan, read.node);
  if (read.field === "$pipeFacts") {
    if (source.kind !== "agent" && source.kind !== "observe") {
      reject("projection", "Only an agent or observation has pipe facts", [read.node]);
    }
    return "array";
  }
  if (read.field === "$") {
    return "object";
  }
  if (read.field === "$outcome") {
    return "string";
  }
  const type = source.result[read.field];
  if (type === undefined || !Object.hasOwn(source.result, read.field)) {
    reject("field", `Undeclared output field: ${read.field}`, [read.node]);
  }
  return type;
}

function checkReads(plan: WorkflowPlan, id: string, node: WorkflowNode): void {
  for (const read of node.reads) {
    const type = readType(plan, read);
    if (read.fallback !== undefined && !matches(type, read.fallback)) {
      reject("fallback", "Fallback and output types differ", [read.node, id]);
    }
  }
  for (const gate of node.requires) {
    const spec = at(plan, gate);
    if (spec.kind !== "human" || spec.protects.length === 0) {
      reject("gate", "A receipt must come from a protecting human gate", [gate, id]);
    }
  }
}

function gateShape(plan: WorkflowPlan, id: string, node: WorkflowNode): void {
  if (node.kind === "human" && node.protects.length > 0) {
    if (node.result.approved !== "boolean") {
      reject("gate", "A gate requires a boolean approved field", [id]);
    }
    for (const read of node.protects) {
      readType(plan, read);
      if (read.fallback !== undefined) {
        reject("gate", "A gate cannot protect a fallback", [id]);
      }
    }
  }
}

function condition(plan: WorkflowPlan, id: string, node: WorkflowNode): void {
  if (node.kind !== "branch") {
    return;
  }
  const [read] = node.reads;
  if (node.reads.length !== 1 || read === undefined || readType(plan, read) !== typeof node.equals) {
    reject("branch", "A branch needs one read matching the comparison", [id]);
  }
  if (
    read.field === "$outcome" &&
    read.fallback !== node.equals &&
    !at(plan, read.node).edges.some((edge) => edge.outcome === node.equals)
  ) {
    reject("branch", "Tested outcome is not declared", [read.node, id]);
  }
}

function checkShape(plan: WorkflowPlan, id: string, node: WorkflowNode): void {
  const labels = expected(plan, node);
  const outcomes = new Set(node.edges.map((e) => e.outcome));
  if (node.edges.length !== labels.length || !labels.every((name) => outcomes.has(name))) {
    reject("outcomes", `Expected exactly these outcomes: ${labels.join(", ")}`, [id]);
  }
  if (node.kind === "join" && node.edges[0]?.outcome !== "accepted") {
    reject("join", "The first join edge must accept", [id]);
  }
  if (node.kind === "fork" && node.edges.some((e) => e.max !== undefined)) {
    reject("fork", "A launch edge cannot repeat", [id]);
  }
  if (
    node.kind === "join" &&
    Object.keys(node.result).length > 0 &&
    (Object.keys(node.result).length !== 1 ||
      node.result.hasBlockingFindings !== "boolean" ||
      !node.members.every((name) => at(plan, name).result.hasBlockingFindings === "boolean"))
  ) {
    reject("join", "Panel aggregation needs a boolean from every member", [id]);
  }
  if (!("attempts" in node) && Object.keys(node.result).length > 0) {
    reject("node", "Control steps cannot declare outputs", [id]);
  }
}

function sessionNames(node: WorkflowNode): readonly string[] {
  if (node.kind === "agent") {
    return [node.session];
  }
  if (node.kind === "decide") {
    return node.pool;
  }
  return [];
}

function checkNode(plan: WorkflowPlan, id: string, node: WorkflowNode): void {
  if (node.kind === "observe" && plan.translator !== undefined && !hears(plan.translator, node.fact)) {
    reject("translator", "The workflow filters out the awaited fact", [id, node.fact]);
  }
  for (const name of sessionNames(node)) {
    if (!Object.hasOwn(plan.sessions, name)) {
      reject("session", `Unknown session: ${name}`, [id, name]);
    }
  }
  for (const edge of node.edges) {
    at(plan, edge.target);
    if (edge.exhausted !== undefined) {
      at(plan, edge.exhausted);
    }
  }
  checkShape(plan, id, node);
  gateShape(plan, id, node);
  checkReads(plan, id, node);
  condition(plan, id, node);
}

function checkFact(plan: WorkflowPlan, fact: WorkflowFact): void {
  const spec = at(plan, fact.node);
  if (!(validOutput(spec.result, fact.output) && spec.edges.some((e) => e.outcome === fact.outcome))) {
    reject("case", "Undeclared outcome or invalid recorded output", [fact.node, fact.outcome]);
  }
  if (
    spec.kind === "human" &&
    (spec.role !== fact.role ||
      (spec.protects.length > 0 && (fact.outcome === "approved") !== fact.output.approved))
  ) {
    reject("case", "Invalid role or contradictory verdict", [fact.node, fact.outcome]);
  }
}

function cases(plan: WorkflowPlan): void {
  const seen = new Set<string>();
  for (const record of plan.cases) {
    if (seen.has(record.name)) {
      reject("case", "Duplicate case name", [record.name]);
    }
    seen.add(record.name);
    if (record.initial?.some((fact) => ["human", "observe"].includes(at(plan, fact.node).kind)) === true) {
      reject("case", "A starting state cannot mint a human verdict or observation", [record.name]);
    }
    for (const fact of [...(record.initial ?? []), ...record.facts]) {
      checkFact(plan, fact);
    }
    for (const id of record.effects) {
      at(plan, id);
    }
  }
}

/** After replacing every counted jump by its exhaustion edge, no cycle may survive. */
function acyclic(plan: WorkflowPlan): void {
  const done = new Set<string>();
  const active = new Set<string>();
  function visit(id: string): void {
    if (active.has(id)) {
      reject("cycle", "Cycle without a decreasing budget", [...active, id]);
    }
    if (done.has(id)) {
      return;
    }
    active.add(id);
    for (const edge of at(plan, id).edges) {
      visit(edge.exhausted ?? edge.target);
    }
    active.delete(id);
    done.add(id);
  }
  for (const id of Object.keys(plan.nodes)) {
    visit(id);
  }
}

function roles(value: unknown): boolean {
  return Array.isArray(value) && value.every((role) => typeof role === "string" && role.trim().length > 0);
}

function checkRecovery(id: string, node: WorkflowNode): void {
  const isCall = node.kind === "activity" || node.kind === "decision";
  if ("diagnostic" in node && (!isCall || node.diagnostic !== "stderr")) {
    reject("diagnostic", "Only calls can share a stderr diagnostic", [id]);
  }
  if ("recovery" in node && ((!isCall && node.kind !== "agent") || node.recovery !== "retry-only")) {
    reject("recovery", "Expected retry-only on an agent, activity or decision", [id]);
  }
  if ("steers" in node && (node.kind !== "agent" || !roles(node.steers))) {
    reject("steer", "Only an agent step names the roles that may steer it", [id]);
  }
}

function structure(plan: WorkflowPlan): void {
  if (plan.group !== undefined && !text(plan.group)) {
    reject("group", "Expected the name of a seat group", ["group"]);
  }
  if (!validTranslator(plan.translator)) {
    reject("translator", "Expected unique fact names and known versioned interfaces", ["translator"]);
  }
  if (plan.translator?.artifact !== undefined) {
    checkArtifact(plan.translator.artifact, "translator");
  }
  at(plan, plan.start);
  if (plan.resolver?.pool.length === 0) {
    reject("resolver", "Resolver pool must not be empty", ["resolver"]);
  }
  for (const name of plan.resolver?.pool ?? []) {
    if (!Object.hasOwn(plan.sessions, name)) {
      reject("session", `Unknown resolver: ${name}`, ["resolver", name]);
    }
  }
  for (const [id, node] of Object.entries(plan.nodes)) {
    checkRecovery(id, node);
    checkNode(plan, id, node);
  }
  cases(plan);
  acyclic(plan);
  checkMigrations(plan);
}

export { at, joined, sessionNames, structure };
