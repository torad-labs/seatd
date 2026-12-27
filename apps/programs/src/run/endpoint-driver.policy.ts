import type { Endpoint } from "@seatd/program/reactions";
import type { ManagedTemplate } from "@seatd/protocol/managed-pipes";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import type { Receipt } from "./reactions.policy.ts";

/** Keep declaration metadata out of the strict managed launch envelope. */
function managedTemplate(endpoint: Endpoint, template: Endpoint["template"]): ManagedTemplate {
  const { id, cwd, workspace, argv, io } = template;
  let { adapter } = template;
  if ((io === "stdio" || io === "jsonl") && adapter === io) {
    adapter = JSON.stringify({ kind: `program-${io}`, actions: endpoint.actions, stdio: endpoint.stdio });
  }
  return { id, cwd, workspace, argv, adapter };
}

function declaredReceipt(endpoint: Endpoint, receipt: Receipt): Receipt {
  const { outcome, request } = receipt;
  const mapping = endpoint.outcomes?.[bareActionName(request.action)];
  if (!mapping) {
    return receipt;
  }
  const { io, adapter } = endpoint.template;
  if (io === "jsonl" || (io === "stdio" && adapter !== io)) {
    return receipt;
  }
  const code = receipt.fields?.exitCode;
  if (io === "stdio" && typeof code === "number" && mapping.exitCodes) {
    const declared = mapping.exitCodes[String(code)];
    if (declared !== undefined) {
      return { ...receipt, outcome: declared };
    }
  }
  if (outcome === "process.ok" || outcome === "terminal.ok" || outcome === "turn.completed") {
    return { ...receipt, outcome: mapping.success };
  }
  if (outcome === "process.failed" || outcome === "terminal.failed" || outcome === "turn.failed") {
    return { ...receipt, outcome: mapping.failure };
  }
  return receipt;
}

export { declaredReceipt, managedTemplate };
