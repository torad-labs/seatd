import { isControlKind } from "@seatd/protocol/pipe-actions";
import type { CheckObjective, Endpoint, EndpointTemplate } from "./program.types.ts";
import { named } from "./requirements.policy.ts";
import { isRecord, text } from "./schema.policy.ts";

function fields(value: unknown, keys: readonly string[]): void {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  ) {
    throw new Error(`Expected endpoint fields: ${keys.join(", ")}`);
  }
}

function launch(template: EndpointTemplate): EndpointTemplate {
  fields(template, ["id", "cwd", "workspace", "argv", "adapter"]);
  const { id, cwd, workspace, argv, adapter } = template;
  if (
    !(
      named(id) &&
      text(cwd) &&
      cwd.startsWith("/") &&
      text(adapter) &&
      (workspace === "shared" || workspace === "isolated")
    )
  ) {
    throw new Error("Invalid endpoint template");
  }
  if (
    !(
      Array.isArray(argv) &&
      text(argv[0]) &&
      [...argv].every((arg) => typeof arg === "string" && !arg.includes("\0"))
    )
  ) {
    throw new Error(`${id}: expected endpoint argv`);
  }
  return { id, cwd, workspace, argv: [...argv], adapter };
}

function pin(value: Endpoint, timeoutMs: number): Endpoint {
  fields(value, ["template", "catalog", "actions", "cleanupMs"]);
  const { catalog, actions, cleanupMs } = value;
  const template = launch(value.template);
  fields(catalog, ["adapter", "revision"]);
  const { adapter, revision } = catalog;
  if (
    !text(adapter) ||
    (adapter !== template.adapter && !template.adapter.startsWith("{") && template.adapter !== "profile") ||
    !text(revision)
  ) {
    throw new Error(`${template.id}: expected matching endpoint catalog and revision`);
  }
  if (!Number.isSafeInteger(cleanupMs) || cleanupMs < 1 || !Number.isSafeInteger(timeoutMs + cleanupMs)) {
    throw new Error(`${template.id}: expected bounded endpoint cleanup`);
  }
  if (!(Array.isArray(actions) && actions.every(named)) || new Set(actions).size !== actions.length) {
    throw new Error(`${template.id}: expected distinct endpoint actions`);
  }
  return { template, catalog: { adapter, revision }, actions: actions.toSorted(), cleanupMs };
}

function matchEndpoint(endpoint: Endpoint, declared: Endpoint, objective: CheckObjective): void {
  const aliases = new Set((objective.routes ?? []).map((route) => route.redirect));
  const original = { ...endpoint, actions: endpoint.actions.filter((action) => !aliases.has(action)) };
  const candidate = JSON.stringify(pin(declared, objective.timeoutMs));
  if (candidate !== JSON.stringify(endpoint) && candidate !== JSON.stringify(original)) {
    throw new Error("Endpoint does not match the launch objective");
  }
}

/** Only the independently admitted objective can authorize an executable and its ordinary actions. */
function endpointFor(
  objective: CheckObjective,
  requests: ReadonlySet<string>,
  declared?: Endpoint,
): Endpoint | undefined {
  if (objective.endpoint === undefined) {
    if (declared !== undefined) {
      throw new Error("Supply the endpoint in the independent objective");
    }
    return undefined;
  }
  const endpoint = pin(objective.endpoint, objective.timeoutMs);
  if (declared !== undefined) {
    matchEndpoint(endpoint, declared, objective);
  }
  const required = new Set(requests);
  for (const duty of objective.duties ?? []) {
    required.add(duty.action);
  }
  for (const { redirect } of objective.routes ?? []) {
    if (redirect !== undefined) {
      required.add(redirect);
    }
  }
  for (const action of required) {
    if (isControlKind(action) || !endpoint.actions.includes(action)) {
      throw new Error(`${endpoint.template.id}: reserved or missing endpoint action ${action}`);
    }
  }
  if (required.size !== endpoint.actions.length) {
    throw new Error(`${endpoint.template.id}: unused endpoint actions`);
  }
  return endpoint;
}

export { endpointFor };
