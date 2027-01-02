import type { AgyRoster } from "../../acp/acp.types.ts";

import { desktopModelOf, upstreamModelOf } from "../../acp/acp-args.policy.ts";

const ALIAS_SUFFIX = /\[\d+[km]\]$/iu;

/** The one model AGY offers under Desktop's name for it, when there is exactly one. */
function offeredModel(name: string, prefix: string, roster: AgyRoster): string | undefined {
  const model = upstreamModelOf(name, roster, prefix);
  const offered = roster.models.filter(
    (entry) => desktopModelOf(entry.id, prefix) === name.replace(ALIAS_SUFFIX, ""),
  );
  if (offered.length === 1 && offered[0]?.id === model) {
    return model;
  }
}
/** Interpret a picker alias only when a single offered model round-trips. */
function resolvePicker(name: string, prefix: string, roster: AgyRoster): string {
  const model = offeredModel(name, prefix, roster);
  if (model === undefined) {
    throw new Error("No unique AGY model for the Desktop selection");
  }
  return model;
}

export { offeredModel, resolvePicker };
