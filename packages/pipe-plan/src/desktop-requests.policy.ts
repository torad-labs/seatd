/*
 * Reads, out of Claude Desktop's own bundle files, the names of every control request Desktop can send to a program it
 * launches, and the feature names it can read from such a program. `scripts/desktop-requests.ts` runs it on the
 * installed files; `fixtures/desktop-cli-protocol/desktop-requests.json` holds what it read from one version, and the
 * `seatd-pipe` translator's decision table is held to that list.
 *
 * Every request body Desktop builds, whichever function sends it (its SDK client's `request`, a raw JSON line, the
 * renderer's `controlRequest` and its wrappers), is an object literal whose first key is `subtype`, as minified
 * `{subtype:"name"`. Every such literal is read, so a new sender in a new shape is still found. Five names in that
 * shape are not requests, each for the reason `NOT_REQUESTS` gives. A body whose name is a variable,
 * `request:{subtype:<identifier>}`, cannot be read mechanically: each one is counted, and its names are read by hand
 * and recorded with the fixture, so a new one is noticed when the count changes.
 *
 * A feature Desktop reads from a program's `capabilities` is a string literal ending in `_v<number>`, in the main
 * process's bundle (`app.asar`), where Desktop launches programs and reads what they offer; every such literal there is
 * read, a superset that holds every feature name Desktop can check. The renderer also checks MCP capabilities
 * on the newest system init. Its unrelated UI version strings are not program features.
 */

const REQUEST_BODY = /\{subtype:"(?<name>[a-z0-9_]+)"/gu;
const NAMED_BY_VARIABLE = /request:\{subtype:[A-Za-z_$][\w$]*\}/gu;
const FEATURE_NAME = /"(?<name>[a-z][a-z0-9_]*_v[0-9]+)"/gu;

/** Names in a request body's shape that are not requests Desktop sends, each with what it is. */
const NOT_REQUESTS: ReadonlyMap<string, string> = new Map([
  ["success", "the outcome of an answer Desktop gives to a program's request"],
  ["error", "the outcome of an answer Desktop gives to a program's request"],
  ["informational", "a row Desktop draws in its own transcript"],
  ["local_command_output", "a row Desktop draws in its own transcript"],
  ["elicitation", "Desktop's own copy of a question a program asked it"],
]);

interface DesktopBundleScan {
  /** Every request name read, sorted, each once. */
  readonly requests: readonly string[];
  /** How many request bodies name their request by a variable, to be read by hand. */
  readonly namedByVariable: number;
  /** Every feature name read, sorted, each once. */
  readonly features: readonly string[];
}

function byName(left: string, right: string): number {
  return left.localeCompare(right);
}

function namesOf(text: string, pattern: RegExp): readonly string[] {
  return [...text.matchAll(pattern)].map((found) => found.groups?.name ?? "");
}

/**
 * What Desktop's bundle files, each read whole as text, say it can send and read: `main` is the main process's
 * bundle, `others` the renderer's.
 */
function scanDesktopBundles(main: string, others: readonly string[]): DesktopBundleScan {
  const requests = new Set<string>();
  let namedByVariable = 0;
  for (const text of [main, ...others]) {
    for (const name of namesOf(text, REQUEST_BODY)) {
      if (!NOT_REQUESTS.has(name)) {
        requests.add(name);
      }
    }
    namedByVariable += [...text.matchAll(NAMED_BY_VARIABLE)].length;
  }
  const features = new Set(namesOf(main, FEATURE_NAME));
  for (const renderer of others) {
    for (const name of namesOf(renderer, FEATURE_NAME)) {
      if (name === "mcp_read_resource_v1" || name === "mcp_tool_ui_meta_v1") {
        features.add(name);
      }
    }
  }
  return {
    requests: [...requests].toSorted(byName),
    namedByVariable,
    features: [...features].toSorted(byName),
  };
}

export type { DesktopBundleScan };
export { NOT_REQUESTS, scanDesktopBundles };
