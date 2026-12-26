import { isRead, reachOf } from "../adapters-v2/agy/agy-leave.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { CallFacts } from "./acp-permission-call.policy.ts";
import { unpromptedAnswerOf } from "./acp-permission-mode.policy.ts";
import {
  folderPlacesOf,
  isInsideFolders,
  type RuleVerdict,
  ruleVerdictOf,
} from "./acp-permission-rules.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { sessionPlacesOf, workPlacesOf } from "./acp-session-places.service.ts";

/* What the session as it is now says of a call `agy` asks leave for: its rules, its mode, its folders and its servers. */

/** A call as `agy` makes it, and what the permission rules read of it. */
interface AskedCall {
  readonly tool: string;
  readonly input: JsonRecord;
  readonly facts: CallFacts;
}

/** What Desktop's last `permissions` write says of the call; nothing when it sent none. */
function verdictOf(state: AcpSessionState, facts: CallFacts): RuleVerdict | undefined {
  const { permissionScope: scope } = state;
  if (scope === undefined) {
    return undefined;
  }
  return ruleVerdictOf(facts, {
    scope,
    mode: state.permissionMode,
    cwd: state.cwd,
    workPlaces: workPlacesOf(state),
    folders: sessionPlacesOf(state),
    realPlaceOf: state.deps.realPlaceOf,
  });
}

/** Whether the call goes only where it may go with nobody asked (`reachOf`). */
function staysInReach(state: AcpSessionState, live: LiveSession, asked: AskedCall): boolean {
  const { facts } = asked;
  const { cwd } = state;
  const { home, realPlaceOf } = state.deps;
  const reach = reachOf(asked, { mode: state.permissionMode, conversation: live.agySessionId });
  let kind: "read" | "edit" = "edit";
  if (isRead(asked.tool)) {
    kind = "read";
  }
  if (reach === "anywhere" || (kind === "read" && facts.paths.length === 0)) {
    return true;
  }
  const own = reach.own.map((folder) => `${home}/${folder}`);
  if (kind === "read") {
    own.push(live.connection.attached);
  }
  const folders = [...folderPlacesOf(own, realPlaceOf)];
  if (reach.isSessionOpen) {
    folders.push(...sessionPlacesOf(state));
  }
  return isInsideFolders(facts, { cwd, folders, realPlaceOf }, kind);
}

/** What is answered of the call with nobody asked. */
function unpromptedOf(
  state: AcpSessionState,
  live: LiveSession,
  asked: AskedCall,
): "allow" | "reject" | undefined {
  if (staysInReach(state, live, asked)) {
    return "allow";
  }
  return unpromptedAnswerOf(state.permissionMode);
}

/** Whether the person turned off the server whose tool is called. An `agy` it was given to still offers its tools. */
function isServerOff(state: AcpSessionState, serverName: string | undefined): boolean {
  if (serverName === undefined) {
    return false;
  }
  const called = agyCatalogNameOf(serverName);
  return [...state.serversOff].some((name) => agyCatalogNameOf(name) === called);
}

export type { AskedCall };
export { isServerOff, unpromptedOf, verdictOf };
