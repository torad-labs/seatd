import { isRead, reachOf } from "../adapters-v2/agy/agy-leave.policy.ts";
import { openCard } from "./acp-card-close.service.ts";
import { permissionInputKey } from "./acp-card-decision.policy.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { type CanUseToolMcpMetadata, canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { type CallFacts, callFactsOf } from "./acp-permission-call.policy.ts";
import { unpromptedAnswerOf } from "./acp-permission-mode.policy.ts";
import {
  folderPlacesOf,
  isInsideFolders,
  type RuleVerdict,
  ruleVerdictOf,
} from "./acp-permission-rules.policy.ts";
import { promptAskedOf } from "./acp-prompt-asked.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { sessionPlacesOf, workPlacesOf } from "./acp-session-places.service.ts";
import { placeKeyOfCard } from "./acp-start-session-approval.service.ts";
import type { ToolCard } from "./acp-subagent.types.ts";
import { holdAsk, UNANSWERED } from "./acp-waiting-asks.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * `agy` runs no call before the session lets it: answered here by the launch rules, Desktop's rules, the permission
 * mode or what the call does (`agy-leave.policy.ts`), or asked of the person on Desktop, whose card holds `agy` until
 * it is answered.
 */

type AgyAsk = Extract<AgyNews, { readonly kind: "ask" }>;

/** A call as `agy` makes it, and what the permission rules read of it. */
interface AskedCall {
  readonly tool: string;
  readonly input: JsonRecord;
  readonly facts: CallFacts;
}

/** What `agy` reads as the result of a call it was not let run. */
const REFUSED = "The user's settings do not allow this call, so it was not run.";
const SERVER_OFF = "The user turned this MCP server off, so the call was not run.";

/**
 * What `agy` is answered here, with no card drawn: a refusal of a place the launch rules deny, what Desktop's rules
 * decide of the call (`ruleVerdictOf`), or what the permission mode decides. An ask rule is always Desktop's to
 * answer, unless the mode asks nobody. A mode that allows cannot approve a place on Desktop's behalf, so that one is
 * asked of Desktop.
 */
function ownAnswerOf(ask: {
  /** The rules of the place the card asks for; none when the card asks for no place. */
  readonly rules: AcpSessionState["launchRules"];
  readonly verdict: RuleVerdict | undefined;
  readonly unprompted: "allow" | "reject" | undefined;
  readonly placeKey: string | undefined;
}): "allow" | "reject" | undefined {
  if (ask.rules?.isDenied === true || ask.verdict === "deny") {
    return "reject";
  }
  if (ask.verdict === "ask") {
    // A mode that asks nobody rejects what a rule says must be asked.
    if (ask.unprompted === "reject") {
      return "reject";
    }
    return undefined;
  }
  if (ask.verdict === "allow") {
    return "allow";
  }
  if (ask.unprompted === "allow" && ask.placeKey !== undefined) {
    return undefined;
  }
  return ask.unprompted;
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

/**
 * Answers `agy`'s ask with no card, refused when there is a reason to, and tells the drawer what `agy` was told of the call: it runs the call only when
 * told it may, so a refused call was never run, and its turn's end ends its row (`DrawerLeaveMethods`).
 */
function answerItself(live: LiveSession, ask: AgyAsk, refusal: string | undefined): void {
  if (!ask.isSubagents) {
    live.drawer.noteLeaveAnswered(ask.id, refusal === undefined);
  }
  if (refusal === undefined) {
    live.connection.allow(ask.id);
  } else {
    live.connection.refuse(ask.id, refusal);
  }
}

/** Whether the person turned off the server whose tool is called. An `agy` it was given to still offers its tools. */
function isServerOff(state: AcpSessionState, serverName: string | undefined): boolean {
  if (serverName === undefined) {
    return false;
  }
  const called = agyCatalogNameOf(serverName);
  return [...state.serversOff].some((name) => agyCatalogNameOf(name) === called);
}

/**
 * Only Desktop's own `ccd_session` server starts sessions. Another server whose name `agy` spells the same way shows a
 * card of the same name, and its approval funds no launch.
 */
function isDesktopSessionServer(server: CanUseToolMcpMetadata["mcpServer"]): boolean {
  return server?.name === "ccd_session" && server.source === "sdk";
}

function handlePermissionRequest(state: AcpSessionState, live: LiveSession, ask: AgyAsk): void {
  if (!ask.isSubagents) {
    state.wakeup?.onAgentAsk();
  }
  const card = live.drawer.cardForCall(ask.call, "driver");
  if (isServerOff(state, card.mcpServerName)) {
    answerItself(live, ask, SERVER_OFF);
    return;
  }
  const facts = callFactsOf(card.name, ask.call, card.mcpServerName);
  const unprompted = unpromptedOf(state, live, {
    tool: stringField(ask.call, "name") ?? "",
    input: recordField(ask.call, "rawInput") ?? {},
    facts,
  });
  // A shell permission mode cannot approve a place on Desktop's behalf.
  let rules: AcpSessionState["launchRules"];
  if (card.name === START_SESSION) {
    rules = state.launchRules;
  }
  const placeKey = placeKeyOfCard(card, rules?.shouldAsk);
  const verdict = verdictOf(state, facts);
  const own = ownAnswerOf({ rules, verdict, unprompted, placeKey });
  if (own === "allow") {
    answerItself(live, ask, undefined);
    return;
  }
  if (own === "reject") {
    answerItself(live, ask, REFUSED);
    return;
  }
  const isHeld = holdAsk(state, {
    callId: ask.id,
    ask: (): void => handlePermissionRequest(state, live, ask),
    refuse: (): void => live.connection.refuse(ask.id, UNANSWERED),
  });
  if (!isHeld) {
    askDesktop(state, live, { ask, card, facts, placeKey, verdict, rules, unprompted });
  }
}

/** What Desktop is asked about a call of `agy`'s that the rules and the permission mode left open. */
interface DesktopAsk {
  readonly ask: AgyAsk;
  readonly card: ToolCard;
  readonly facts: CallFacts;
  readonly placeKey: string | undefined;
  readonly verdict: RuleVerdict | undefined;
  readonly rules: AcpSessionState["launchRules"];
  readonly unprompted: "allow" | "reject" | undefined;
}

/** Draws the card on Desktop and waits there for the person's answer to `agy`'s request. */
function askDesktop(state: AcpSessionState, live: LiveSession, asked: DesktopAsk): void {
  const { ask, card, facts, placeKey, verdict, rules, unprompted } = asked;
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  // `agy` names the call by its own id, which it may use again for another call. Desktop is asked about the card it
  // was shown, by the id that card was drawn with; `agy` is answered by its own id, whatever the card's is.
  const toolUseId = live.drawer.presentCallAwaitingLeave(ask.id, card);
  const questionId = state.deps.uuid();
  // In bypass the session would allow this call, but the place, or a call an ask rule names, needs Desktop's decision.
  let origin: "desktop" | "driver" = "driver";
  if (unprompted === "allow" && (placeKey !== undefined || verdict === "ask")) {
    origin = "desktop";
  }
  const metadata = canUseToolMcpMetadataOf(card.mcpServerName, state, origin);
  openCard(state, questionId, {
    kind: "permission",
    callId: ask.id,
    isSubagents: ask.isSubagents,
    inputKey: placeKey ?? permissionInputKey(card.input),
    toolUseId,
    placeKey,
    isDesktopLaunch: isDesktopSessionServer(metadata.mcpServer),
    // A deny Desktop writes while the card is open still refuses the call, whatever Desktop answers the card.
    isDeniedNow: (): boolean =>
      (card.name === START_SESSION && state.launchRules?.isDenied === true) ||
      verdictOf(state, facts) === "deny",
  });
  // Told before Desktop is asked: the prompt is open from here, in the turn open on this connection now.
  state.interaction.openPrompt(
    live.connection,
    promptAskedOf(card, { prompt: questionId, native: ask.id, ask: "permission", call: toolUseId }),
  );
  tellSessionState(state, live);
  const isRuleAsk = rules?.shouldAsk === true || verdict === "ask";
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card, ...metadata, isRuleAsk }));
}

export { handlePermissionRequest };
