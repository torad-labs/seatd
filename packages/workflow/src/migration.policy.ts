import type { FieldSource, PlanMigration, WorkflowNode, WorkflowPlan } from "./plan.types.ts";
import { isRecord, matches, reject } from "./schema.policy.ts";

const DIGEST = /^[0-9a-f]{64}$/u;

function whole(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEdge(value: unknown): boolean {
  return isRecord(value) && typeof value.node === "string" && typeof value.outcome === "string";
}

function isMigration(value: unknown): value is PlanMigration {
  return (
    isRecord(value) &&
    typeof value.from === "string" &&
    DIGEST.test(value.from) &&
    (value.nodes === undefined ||
      (isRecord(value.nodes) && Object.values(value.nodes).every((name) => typeof name === "string"))) &&
    (value.outputs === undefined ||
      (isRecord(value.outputs) &&
        Object.values(value.outputs).every(
          (fields) =>
            isRecord(fields) &&
            Object.values(fields).every(
              (source) =>
                isRecord(source) && (typeof source.from === "string") !== Object.hasOwn(source, "value"),
            ),
        ))) &&
    (value.counters === undefined ||
      (Array.isArray(value.counters) &&
        value.counters.every(
          (move) =>
            isEdge(move) &&
            (move.to === undefined || isEdge(move.to)) &&
            (move.used === undefined || (move.to !== undefined && whole(move.used))),
        )))
  );
}

function checkOutput(
  node: WorkflowNode | undefined,
  fields: Readonly<Record<string, FieldSource>>,
  trace: string[],
): void {
  if (node === undefined || node.kind === "human") {
    reject("migration", "Only an existing step's own output can be carried over, never a verdict", trace);
  }
  for (const [field, source] of Object.entries(fields)) {
    const type = node.result[field];
    const isDeclared = type !== undefined && Object.hasOwn(node.result, field);
    if (!isDeclared || ("value" in source && !matches(type, source.value))) {
      reject("migration", `Undeclared field or wrong type: ${field}`, trace);
    }
  }
}

/** Everything of a migration that this plan alone can answer for. The rest needs the run (`run/migration.policy.ts`). */
function checkMigration(plan: WorkflowPlan, migration: PlanMigration): void {
  const trace = ["migrations", migration.from];
  const renamed = Object.values(migration.nodes ?? {});
  if (new Set(renamed).size !== renamed.length || !renamed.every((id) => Object.hasOwn(plan.nodes, id))) {
    reject("migration", "Two old steps cannot become one, and each must exist here", trace);
  }
  for (const [id, fields] of Object.entries(migration.outputs ?? {})) {
    checkOutput(plan.nodes[id], fields, [...trace, id]);
  }
  for (const { to } of migration.counters ?? []) {
    const edges = plan.nodes[to?.node ?? ""]?.edges ?? [];
    if (to !== undefined && !edges.some((edge) => edge.outcome === to.outcome && edge.max !== undefined)) {
      reject("migration", "A spent budget needs a bounded edge to go to", [...trace, to.node, to.outcome]);
    }
  }
}

function checkMigrations(plan: WorkflowPlan): void {
  const { migrations } = plan;
  if (migrations === undefined) {
    return;
  }
  if (!(Array.isArray(migrations) && migrations.every(isMigration))) {
    reject("migration", "Expected the old plan's digest with renames, outputs and counters", ["migrations"]);
  }
  if (new Set(migrations.map(({ from }) => from)).size !== migrations.length) {
    reject("migration", "One migration for each old plan", ["migrations"]);
  }
  for (const migration of migrations) {
    checkMigration(plan, migration);
  }
}

export { checkMigrations };
