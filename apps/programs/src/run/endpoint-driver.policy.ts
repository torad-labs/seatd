import type { Endpoint } from "@seatd/program/reactions";
import type { ManagedTemplate } from "@seatd/protocol/managed-pipes";
import { endpointAction, type Spec } from "./endpoint-identity.policy.ts";
import type { Receipt } from "./reactions.policy.ts";

function stdioAdapterMappings(endpoint: Endpoint): Readonly<Record<string, unknown>> | undefined {
  if (endpoint.stdio === undefined && endpoint.timeouts === undefined) {
    return undefined;
  }
  const merged: Record<string, Record<string, unknown>> = {};
  for (const [action, spec] of Object.entries(endpoint.stdio ?? {})) {
    merged[action] = { ...spec };
  }
  for (const [action, timeoutMs] of Object.entries(endpoint.timeouts ?? {})) {
    merged[action] = { ...merged[action], timeoutMs };
  }
  if (Object.keys(merged).length === 0) {
    return undefined;
  }
  return merged;
}

/** Keep declaration metadata out of the strict managed launch envelope. */
function managedTemplate(endpoint: Endpoint, template: Endpoint["template"]): ManagedTemplate {
  const { id, cwd, workspace, argv, io } = template;
  let { adapter } = template;
  if ((io === "stdio" || io === "jsonl") && adapter === io) {
    let stdio: Readonly<Record<string, unknown>> | undefined = endpoint.stdio;
    if (io === "stdio") {
      stdio = stdioAdapterMappings(endpoint);
    }
    adapter = JSON.stringify({
      kind: `program-${io}`,
      actions: endpoint.actions,
      ...(stdio !== undefined && { stdio }),
    });
  }
  return { id, cwd, workspace, argv, adapter };
}

function stdioDiscriminatedOutcome(
  mapping: NonNullable<Endpoint["outcomes"]>[string],
  receipt: Receipt,
  hasConfiguredExit: boolean,
): string | undefined {
  if (mapping.outcomeField === undefined || receipt.fields?.timedOut === true) {
    return undefined;
  }
  const isSuccessOutcome = receipt.outcome === "process.ok" || receipt.outcome === "check.passed";
  if (!(isSuccessOutcome || hasConfiguredExit)) {
    return undefined;
  }
  const selected = receipt.fields?.[mapping.outcomeField];
  if (typeof selected === "string" && selected.length > 0) {
    return selected;
  }
  return undefined;
}

function resolveStdioOutcome(
  mapping: NonNullable<Endpoint["outcomes"]>[string],
  receipt: Receipt,
): string | undefined {
  const code = receipt.fields?.exitCode;
  let configuredExit: string | undefined;
  if (typeof code === "number" && mapping.exitCodes !== undefined) {
    configuredExit = mapping.exitCodes[code];
  }
  const discriminated = stdioDiscriminatedOutcome(mapping, receipt, configuredExit !== undefined);
  if (discriminated !== undefined) {
    return discriminated;
  }
  return configuredExit;
}

function declaredReceipt(spec: Pick<Spec, "endpoint" | "capId">, receipt: Receipt): Receipt {
  const { endpoint } = spec;
  const { outcome, request } = receipt;
  const mapping = endpoint.outcomes?.[endpointAction(spec, request.action)];
  if (!mapping) {
    return receipt;
  }
  const { io, adapter } = endpoint.template;
  if (io === "jsonl" || (io === "stdio" && adapter !== io)) {
    return receipt;
  }
  if (io === "stdio") {
    const stdioOutcome = resolveStdioOutcome(mapping, receipt);
    if (stdioOutcome !== undefined) {
      return { ...receipt, outcome: stdioOutcome };
    }
    if (outcome === "check.passed") {
      return { ...receipt, outcome: mapping.success };
    }
  }
  if (outcome === "process.ok" || outcome === "terminal.ok" || outcome === "turn.completed") {
    return { ...receipt, outcome: mapping.success };
  }
  if (outcome === "process.failed" || outcome === "terminal.failed" || outcome === "turn.failed") {
    if (mapping.failure !== undefined) {
      return { ...receipt, outcome: mapping.failure };
    }
    return receipt;
  }
  return receipt;
}

export { declaredReceipt, managedTemplate };
