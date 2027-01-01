import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { TERMINAL_ADAPTER, terminalAdapter } from "../terminal/terminal-adapter.service.ts";
import { createAcpAdapter } from "./acp/acp-adapter.service.ts";
import { createAgentTurnAdapter } from "./agent-turn-adapter.service.ts";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { declarativeAdapter } from "./declarative-adapter.service.ts";
import { executableAdapter } from "./executable-adapter.adapter.ts";
import { timeoutOf } from "./helper-timeout.policy.ts";
import { jsonlAdapter } from "./jsonl-adapter.service.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { programAdapter } from "./program-adapter.service.ts";

/** The adapters a profile may give by name alone. */
const NAMED: ReadonlyMap<unknown, (owner: string) => PipeAdapter> = new Map([
  ["agy", (owner: string): PipeAdapter => claudeStreamAdapter(owner, "agy")],
  ["claude-stream", (owner: string): PipeAdapter => claudeStreamAdapter(owner, "claude-stream")],
  ["codex", (owner: string): PipeAdapter => claudeStreamAdapter(owner, "codex")],
  [TERMINAL_ADAPTER, terminalAdapter],
  ["acp", (owner: string): PipeAdapter => createAcpAdapter({ owner, cwd: process.cwd() })],
  [
    "pipe-agent:agy",
    (owner: string): PipeAdapter => createAgentTurnAdapter(claudeStreamAdapter(owner, "agy")),
  ],
  [
    "pipe-agent:claude-stream",
    (owner: string): PipeAdapter => createAgentTurnAdapter(claudeStreamAdapter(owner, "claude-stream")),
  ],
  [
    "pipe-agent:codex",
    (owner: string): PipeAdapter => createAgentTurnAdapter(claudeStreamAdapter(owner, "codex")),
  ],
  [
    "pipe-agent:acp",
    (owner: string): PipeAdapter => createAgentTurnAdapter(createAcpAdapter({ owner, cwd: process.cwd() })),
  ],
]);

/** The adapter a launch profile names, opened for `owner`; none for `raw`. */
async function openAdapter(
  spec: unknown,
  options: { readonly owner: string; readonly signal?: AbortSignal | undefined },
): Promise<PipeAdapter | undefined> {
  const { owner, signal } = options;
  if (spec === undefined || spec === null || spec === "raw") {
    return undefined;
  }
  const named = NAMED.get(spec);
  if (named !== undefined) {
    return named(owner);
  }
  if (!isObject(spec)) {
    throw new Error(`no adapter is named ${String(spec)}`);
  }
  if (spec.kind === "program-stdio") {
    return programAdapter("stdio", spec.actions, spec.stdio);
  }
  if (spec.kind === "program-jsonl") {
    return programAdapter("jsonl", spec.actions);
  }
  if (spec.kind === "agent-turn") {
    const inner = await openAdapter(spec.inner, options);
    if (inner === undefined) {
      throw new Error("an agent-turn adapter needs an inner adapter");
    }
    return createAgentTurnAdapter(inner);
  }
  if (spec.kind === "executable") {
    const { argv } = spec;
    if (!(Array.isArray(argv) && argv.length > 0 && argv.every(isName))) {
      throw new Error("an executable adapter needs its argv");
    }
    return await executableAdapter({ argv, signal, timeoutMs: timeoutOf(spec.timeoutMs) });
  }
  return catalogAdapter(spec);
}

function catalogAdapter(spec: Readonly<Record<string, unknown>>): PipeAdapter {
  const { catalog, field } = spec;
  if (!isAdapterCatalog(catalog)) {
    throw new Error("invalid profile catalog");
  }
  if (spec.kind === "jsonl" && isName(field)) {
    return jsonlAdapter(catalog, field);
  }
  if (spec.kind !== "declarative") {
    throw new Error("unknown adapter kind");
  }
  return declarativeAdapter(spec);
}

export { openAdapter };
