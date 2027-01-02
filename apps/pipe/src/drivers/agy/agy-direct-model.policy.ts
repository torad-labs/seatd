import type { AgyRoster } from "../../acp/acp.types.ts";

import { desktopModelOf, upstreamModelOf } from "../../acp/acp-args.policy.ts";

const ALIAS_SUFFIX = /\[\d+[km]\]$/iu;

/** Interpret a picker alias only when a single offered model round-trips. */
function resolvePicker(name: string, prefix: string, roster: AgyRoster): string {
  const model = upstreamModelOf(name, roster, prefix);
  const offered = roster.models.filter(
    (entry) => desktopModelOf(entry.id, prefix) === name.replace(ALIAS_SUFFIX, ""),
  );
  if (offered.length !== 1 || offered[0]?.id !== model) {
    throw new Error("No unique AGY model for the Desktop selection");
  }
  return model;
}

export { resolvePicker };
