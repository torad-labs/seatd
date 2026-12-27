import type { ScopeName } from "#kernel/scope-name.ts";

/** The prefix and suffix of every seat scope's unit; the id's grammar is the kernel's (kernel/scope-name.ts). */
const SCOPE_PREFIX = "seatd-spawn-";
const SCOPE_SUFFIX = ".scope";
const PROPERTY_BLOCK_BREAK = /\n\s*\n/u;
const ROOT_TAG_PREFIX = "r";
const ROOT_TAG_HEX = 8;

/** A root's tag, which every scope its daemon starts names: `r` and the first 8 hex digits of the SHA-256 of its real path. */
export function rootTagOf(rootPath: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(rootPath).digest("hex");
  return `${ROOT_TAG_PREFIX}${digest.slice(0, ROOT_TAG_HEX)}`;
}

/** Whether `unit` is named as a seat scope: the seat scope prefix and suffix are all this checks. */
export function isScopeName(unit: string): unit is ScopeName {
  return unit.startsWith(SCOPE_PREFIX) && unit.endsWith(SCOPE_SUFFIX);
}

/**
 * Read only identity and state. list-units includes descriptions derived from whole argv, so a
 * few large prompts can exhaust the control-command output cap even when there are few scopes.
 * show expands the glob over loaded units, including scopes left by an older daemon.
 */
export const LIST_SCOPES_ARGS: readonly string[] = [
  "--user",
  "show",
  "--no-pager",
  "--property=Id,ActiveState,SubState",
  `${SCOPE_PREFIX}*${SCOPE_SUFFIX}`,
];

/**
 * Keep active, running scopes; deactivating scopes are already on their way out. Missing or
 * duplicate properties cannot prove a scope dead, so malformed output makes the scan unknown.
 */
export function parseLiveScopes(stdout: string): readonly ScopeName[] | undefined {
  const live: ScopeName[] = [];
  if (stdout.trim() === "") {
    return live;
  }
  for (const block of stdout.trim().split(PROPERTY_BLOCK_BREAK)) {
    const fields = new Map<string, string>();
    for (const row of block.split("\n")) {
      const separator = row.indexOf("=");
      const key = row.slice(0, separator);
      if (separator < 1 || fields.has(key)) {
        return undefined;
      }
      fields.set(key, row.slice(separator + 1));
    }
    const unit = fields.get("Id");
    const active = fields.get("ActiveState");
    const sub = fields.get("SubState");
    if (
      unit === undefined ||
      !isScopeName(unit) ||
      active === undefined ||
      active === "" ||
      sub === undefined ||
      sub === ""
    ) {
      return undefined;
    }
    if (active === "active" && sub === "running") {
      live.push(unit);
    }
  }
  return live;
}
