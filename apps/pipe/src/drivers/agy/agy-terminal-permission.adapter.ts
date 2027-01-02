import { arrayField, canonicalJsonOf, isJsonRecord, recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { activePermission, fingerprint } from "./agy-prompt.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

function occurrence(
  planner: JsonRecord,
  owner: string,
  line: string,
): { input: JsonRecord; lineHash: string; inputHash: string } | undefined {
  const calls = arrayField(planner, "tool_calls");
  const matches = calls
    .filter(isJsonRecord)
    .filter(
      (candidate) => candidate.name === "run_command" && recordField(candidate, "args")?.CommandLine === line,
    );
  const [call] = matches;
  if (!call || matches.length !== 1) {
    return;
  }
  const input = required(recordField(call, "args"));
  const inputHash = fingerprint(canonicalJsonOf(input));
  // The command line alone is not an address. Scope its existing digest
  // to a single native call and all arguments, including the working folder.
  const lineHash = fingerprint(
    JSON.stringify([owner, planner.step_index, calls.indexOf(call), call.id, call.tool_call_id, inputHash]),
  );
  return { input, inputHash, lineHash };
}

function currentPermission(connection: TerminalOwner, frame: string): string | undefined {
  const owner = connection.currentOwner();
  const line = activePermission(frame, connection.keyboard.ui);
  if (owner === undefined || owner === "" || line === undefined || line === "") {
    return;
  }
  const path = join(connection.profile, "brain", owner, ".system_generated/logs/transcript_full.jsonl");
  const latest = ownerRows(path)?.findLast(
    (row) => row.type === "PLANNER_RESPONSE" || row.type === "USER_INPUT",
  );
  if (latest?.type === "PLANNER_RESPONSE" && latest.status === "DONE" && latest.source === "MODEL") {
    return occurrence(latest, owner, line)?.lineHash;
  }
  return undefined;
}

function permission(connection: TerminalOwner, planner: JsonRecord, frame: string, owner: string): void {
  const line = activePermission(frame, connection.keyboard.ui);
  if (typeof planner.step_index !== "number" || line === undefined || line === "") {
    return;
  }
  const match = occurrence(planner, owner, line);
  if (match && connection.permission?.lineHash === match.lineHash) {
    return;
  }
  if (connection.permission?.reply) {
    connection.observe({ kind: "withdrawn", id: connection.permission.reply.id });
  }
  if (!match) {
    connection.permission = undefined;
    return;
  }
  const id = crypto.randomUUID();
  connection.permission = {
    lineHash: match.lineHash,
    planner: planner.step_index,
    reply: { id, inputHash: match.inputHash },
  };
  connection.observe({ kind: "ask", id, call: id, name: "run_command", input: match.input });
}

export { currentPermission, permission };
