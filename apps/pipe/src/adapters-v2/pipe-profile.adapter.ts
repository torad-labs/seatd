import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { TERMINAL_ADAPTER, terminalAdapter } from "../terminal/terminal-adapter.service.ts";
import { createAcpAdapter } from "./acp/acp-adapter.service.ts";
import { isBridged } from "./bridged-program.policy.ts";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { declarativeAdapter } from "./declarative-adapter.service.ts";
import { executableAdapter } from "./executable-adapter.adapter.ts";
import { timeoutOf } from "./helper-timeout.policy.ts";
import { jsonlAdapter } from "./jsonl-adapter.service.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";

/** The adapter a launch profile names, opened for `owner`; none for `raw`. */
async function openAdapter(
  spec: unknown,
  options: { readonly owner: string; readonly signal?: AbortSignal | undefined },
): Promise<PipeAdapter | undefined> {
  const { owner, signal } = options;
  if (spec === undefined || spec === null || spec === "raw") {
    return undefined;
  }
  if (spec === "claude-stream" || isBridged(spec)) {
    return claudeStreamAdapter(owner, spec);
  }
  if (spec === TERMINAL_ADAPTER) {
    return terminalAdapter(owner);
  }
  if (spec === "acp") {
    return createAcpAdapter({ owner, cwd: process.cwd() });
  }
  if (!isObject(spec)) {
    throw new Error(`no adapter is named ${String(spec)}`);
  }
  if (spec.kind === "executable") {
    const { argv } = spec;
    if (!(Array.isArray(argv) && argv.length > 0 && argv.every(isName))) {
      throw new Error("an executable adapter needs its argv");
    }
    return await executableAdapter({ argv, signal, timeoutMs: timeoutOf(spec.timeoutMs) });
  }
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
