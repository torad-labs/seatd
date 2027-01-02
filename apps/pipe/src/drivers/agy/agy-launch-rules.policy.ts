import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";

/*
 * The tools Desktop's launch allows and refuses, as rules of AGY's own, which AGY is told for the session and keeps.
 * AGY reads the words of a command rule as the beginning of a command, so a rule for one exact command has no form of
 * AGY's that allows no more than it does.
 */

const RULE = /^(?<tool>[^()]+?)(?:\((?<scope>.*)\))?$/su;
const MCP_RULE = /^mcp__(?<server>.+?)(?:__(?<tool>.+))?$/u;
const PREFIX = /(?::| )\*$/u;
/** AGY's name for what each of Desktop's file tools does. */
const FILE_RULES: ReadonlyMap<string, string> = new Map([
  ["Read", "read_file(*)"],
  ["Edit", "write_file(*)"],
  ["Write", "write_file(*)"],
]);

function commandRule(scope: string | undefined, isRefusal: boolean): string | undefined {
  if (scope === undefined || scope === "*") {
    return "command(*)";
  }
  if (PREFIX.test(scope)) {
    return `command(${scope.replace(PREFIX, "")})`;
  }
  if (isRefusal) {
    return `command(${scope})`;
  }
  return undefined;
}
function nativeRule(rule: string, isRefusal: boolean): string | undefined {
  const mcp = MCP_RULE.exec(rule)?.groups;
  if (mcp?.server !== undefined) {
    return `mcp(${agyCatalogNameOf(mcp.server)}/${mcp.tool ?? "*"})`;
  }
  const { tool = "", scope } = RULE.exec(rule)?.groups ?? {};
  if (tool === "Bash") {
    return commandRule(scope, isRefusal);
  }
  // AGY has one rule for every way to write a file, which refuses more than the one that only writes whole files.
  if (scope !== undefined || (tool === "Write" && isRefusal)) {
    return undefined;
  }
  return FILE_RULES.get(tool);
}

interface ToldRules {
  readonly allow: string[];
  readonly deny: string[];
  readonly omitted: string[];
}
/** What AGY is told of the launch's rules, and those it has no form for, by name. */
function launchRules(rules: ClaudeLaunchArgs["toolRules"]): ToldRules {
  const told: ToldRules = { allow: [], deny: [], omitted: [] };
  const add = (list: string[], given: readonly string[], flag: string): void => {
    for (const rule of given) {
      const native = nativeRule(rule, list === told.deny);
      if (native === undefined) {
        told.omitted.push(`${flag}.${rule}`);
      } else if (!list.includes(native)) {
        list.push(native);
      }
    }
  };
  add(told.allow, rules?.allowed ?? [], "allowedTools");
  add(told.deny, rules?.refused ?? [], "disallowedTools");
  return told;
}

export { launchRules };
