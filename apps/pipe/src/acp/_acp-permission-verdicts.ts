import type { JsonRecord } from "./acp.types.ts";
import type { CallFacts } from "./acp-permission-call.policy.ts";
import { folderPlacesOf, type RuleVerdict, ruleVerdictOf } from "./acp-permission-rules.policy.ts";
import { type PermissionScope, permissionScopeOf } from "./acp-permission-scope.policy.ts";

/*
 * What the tests of Desktop's permission rules (#135) share: a write read as the session reads it, a call `agy` names,
 * and what the rules say of it in a session at work in `CWD`. The file system is the edge: `realPlaceOf` is a table of
 * links, and a path it does not know cannot be proven.
 */

const HOME = "/home/zq";
const CWD = "/work/proj";
/** The real place of each path whose spelling is not its place: a link and what it points to. */
const LINKS: ReadonlyMap<string, string> = new Map([
  ["/work/proj/out", "/etc"],
  ["/work/granted-link", "/work/granted-real"],
]);
const UNREADABLE = "/work/proj/unreadable";

function realPlaceOf(path: string): string | undefined {
  if (path === UNREADABLE || path.startsWith(`${UNREADABLE}/`)) {
    return undefined;
  }
  for (const [link, target] of LINKS) {
    if (path === link || path.startsWith(`${link}/`)) {
      return `${target}${path.slice(link.length)}`;
    }
  }
  return path;
}

function scopeOf(permissions: JsonRecord): PermissionScope {
  const scope = permissionScopeOf({ permissions }, HOME);
  if (scope === undefined) {
    throw new Error("the write was refused");
  }
  return scope;
}

function verdict(
  permissions: JsonRecord,
  facts: Partial<CallFacts> & { readonly tool: string },
  mode = "default",
): RuleVerdict | undefined {
  const scope = scopeOf(permissions);
  const folders = folderPlacesOf([CWD, ...scope.folders], realPlaceOf);
  return ruleVerdictOf(
    { command: undefined, paths: [], url: undefined, ownTool: facts.tool, mcpServer: undefined, ...facts },
    { scope, mode, cwd: CWD, workPlaces: [CWD], folders, realPlaceOf },
  );
}

/** A call `agy` itself names as `tool`. */
const callOf = (tool: string, facts: Partial<CallFacts>): CallFacts => ({
  tool,
  ownTool: tool,
  mcpServer: undefined,
  paths: [],
  command: undefined,
  url: undefined,
  ...facts,
});
const read = (path: string): CallFacts => callOf("Read", { paths: [path] });
const bash = (command: string): CallFacts => callOf("Bash", { command });

export { bash, CWD, callOf, HOME, read, scopeOf, verdict };
