import { isRead, reachOf } from "../adapters-v2/agy/agy-leave.policy.ts";
import { openCard } from "./acp-card-close.service.ts";
import { permissionInputKey } from "./acp-card-decision.policy.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { DESKTOP_REFUSED } from "./acp-desktop-approval.service.ts";
import { checkWithDesktop, desktopServerOf, endHookCalls } from "./acp-desktop-check.service.ts";
import { desktopCallKey } from "./acp-desktop-grants.service.ts";
import { type HookVerdict, NO_VERDICT } from "./acp-desktop-hooks.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { isDenied, ownAnswerOf, type Ruling } from "./acp-permission-answer.policy.ts";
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
import { sessionPlacesOf } from "./acp-session-places.service.ts";
import type { WaitingAsk } from "./acp-session-state.types.ts";
import type { ToolCard } from "./acp-subagent.types.ts";
import { holdAsk, UNANSWERED } from "./acp-waiting-asks.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * `agy` runs no call before the session lets it: answered here by the launch rules, Desktop's rules, the permission
 * mode or what the call does (`agy-leave.policy.ts`), or asked of the person on Desktop, whose card holds `agy` until
 * it is answered. A call of a tool Desktop serves goes through Desktop's own check first (`acp-desktop-check.service.ts`).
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

/** All that decides one ask of `agy`'s. */
interface Asked extends Ruling {
  readonly ask: AgyAsk;
  readonly card: ToolCard;
  readonly facts: CallFacts;
}

/** The Desktop side of an ask about a tool Desktop serves: the id Desktop knows the call by, and what it decided. */
interface DesktopSide {
  readonly toolUseId: string;
  readonly verdict: HookVerdict;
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
    cwd: state.deps.cwd,
    folders: sessionPlacesOf(state),
    realPlaceOf: state.deps.realPlaceOf,
  });
}

/** Whether the call goes only where it may go with nobody asked (`reachOf`). */
function staysInReach(state: AcpSessionState, live: LiveSession, asked: AskedCall): boolean {
  const { facts } = asked;
  const { cwd, home, realPlaceOf } = state.deps;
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
    own.push(live.connection.images);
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
 * Answers `agy`'s ask with no card, and tells the drawer what `agy` was told of the call: it runs the call only when
 * told it may, so a refused call was never run, and its turn's end ends its row (`DrawerLeaveMethods`).
 */
function answerItself(live: LiveSession, ask: AgyAsk, answer: "allow" | "reject"): void {
  if (ask.subagent === undefined) {
    live.drawer.noteLeaveAnswered(ask.id, answer === "allow");
  }
  if (answer === "allow") {
    live.connection.allow(ask.id);
  } else {
    live.connection.refuse(ask.id, REFUSED);
  }
}

function askedOf(state: AcpSessionState, live: LiveSession, ask: AgyAsk): Asked {
  const card = live.drawer.cardForCall(ask.call, "driver");
  const facts = callFactsOf(card.name, ask.call, card.mcpServerName);
  const unprompted = unpromptedOf(state, live, {
    tool: stringField(ask.call, "name") ?? "",
    input: recordField(ask.call, "rawInput") ?? {},
    facts,
  });
  let rules: AcpSessionState["launchRules"];
  if (card.name === START_SESSION) {
    rules = state.launchRules;
  }
  return { ask, card, facts, verdict: verdictOf(state, facts), rules, unprompted };
}

function handlePermissionRequest(state: AcpSessionState, live: LiveSession, ask: AgyAsk): void {
  if (ask.subagent === undefined) {
    state.wakeup?.onAgentAsk();
  }
  const asked = askedOf(state, live, ask);
  const serverName = desktopServerOf(state, asked.card.mcpServerName);
  if (serverName !== undefined && !isDenied(asked)) {
    if (!isHeld(state, live, ask)) {
      checkThenDecide(state, live, { asked, serverName });
    }
    return;
  }
  decide(state, live, asked);
}

/** Whether the ask waits for a turn's end to be written, or was refused after a Stop. */
function isHeld(state: AcpSessionState, live: LiveSession, ask: AgyAsk): boolean {
  return holdAsk(state, {
    callId: ask.id,
    isSubagents: ask.subagent !== undefined,
    ask: (): void => handlePermissionRequest(state, live, ask),
    refuse: (): void => live.connection.refuse(ask.id, UNANSWERED),
  });
}

/**
 * Asks Desktop's own check about a call of a tool Desktop serves, and decides the call by it. `agy` waits meanwhile, and
 * the ask can end first as any that waits does: `agy` withdraws it, the turn is stopped, or the session ends. The end of
 * a turn does not end a subagent's, which works on past it.
 */
function checkThenDecide(
  state: AcpSessionState,
  live: LiveSession,
  { asked, serverName }: { readonly asked: Asked; readonly serverName: string },
): void {
  const { ask, card } = asked;
  let toolUseId = ask.id;
  // A subagent's call has a row in the session's turn only once the person is asked about it.
  if (ask.subagent === undefined) {
    if (state.isTurnRunning) {
      state.hasTurnDrawnOutput = true;
    }
    toolUseId = live.drawer.presentCallAwaitingLeave(ask.id, card);
  }
  const waiting: WaitingAsk = {
    callId: ask.id,
    isSubagents: ask.subagent !== undefined,
    // A turn's end that was being written is done; Desktop's check is not.
    ask: (): void => {
      state.waitingAsks.add(waiting);
    },
    refuse: (): void => {
      endHookCalls(state, toolUseId);
      live.drawer.noteLeaveRefused(toolUseId);
      live.connection.refuse(ask.id, UNANSWERED);
    },
  };
  state.waitingAsks.add(waiting);
  const { name, input } = card;
  const checked = checkWithDesktop(state, { toolUseId, name, input, serverName, subagent: ask.subagent });
  void checked.then(
    (verdict) => {
      if (state.waitingAsks.delete(waiting)) {
        // The rules and the mode are read again: Desktop may have changed them while it checked.
        decide(state, live, askedOf(state, live, ask), { toolUseId, verdict });
      }
    },
    (error: unknown) => {
      state.deps.log(`seatd-pipe: Desktop could not be asked about ${name}: ${describeError(error)}`);
      if (state.waitingAsks.delete(waiting)) {
        live.connection.refuse(ask.id, describeError(error));
      }
    },
  );
}

function decide(state: AcpSessionState, live: LiveSession, asked: Asked, desktop?: DesktopSide): void {
  const { ask, card } = asked;
  const checked = desktop?.verdict ?? NO_VERDICT;
  if (checked.decision === "deny") {
    live.drawer.noteLeaveAnswered(ask.id, false);
    live.connection.refuse(ask.id, checked.reason ?? DESKTOP_REFUSED);
    return;
  }
  const own = ownAnswerOf(asked, checked.decision);
  if (own === undefined) {
    if (!isHeld(state, live, ask)) {
      askDesktop(state, live, { asked, desktop });
    }
    return;
  }
  if (own === "allow" && desktop !== undefined) {
    state.desktopGrants.bank({
      callKey: desktopCallKey(card.name, card.input),
      toolUseId: desktop.toolUseId,
      callId: ask.id,
      input: checked.input,
      isSubagents: ask.subagent !== undefined,
    });
  }
  answerItself(live, ask, own);
}

/** Draws the card on Desktop and waits there for the person's answer to `agy`'s request. */
function askDesktop(
  state: AcpSessionState,
  live: LiveSession,
  { asked, desktop }: { readonly asked: Asked; readonly desktop: DesktopSide | undefined },
): void {
  const { ask, facts, verdict, rules, unprompted } = asked;
  const checked = desktop?.verdict;
  const card: ToolCard = { ...asked.card, input: checked?.input ?? asked.card.input };
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  // `agy` names the call by its own id, which it may use again for another call. Desktop is asked about the card it
  // was shown, by the id that card was drawn with; `agy` is answered by its own id, whatever the card's is.
  const toolUseId = live.drawer.presentCallAwaitingLeave(ask.id, card);
  const questionId = state.deps.uuid();
  const isRuleAsk = rules?.shouldAsk === true || verdict === "ask";
  // Desktop's own check asks, or a rule does of a call the session would allow: the question is Desktop's alone.
  let origin: "desktop" | "driver" = "driver";
  if (checked?.decision === "ask" || (unprompted === "allow" && isRuleAsk)) {
    origin = "desktop";
  }
  let callKey: string | undefined;
  if (desktop !== undefined) {
    callKey = desktopCallKey(card.name, asked.card.input);
  }
  openCard(state, questionId, {
    kind: "permission",
    callId: ask.id,
    isSubagents: ask.subagent !== undefined,
    inputKey: permissionInputKey(card.input),
    toolUseId,
    desktopCallKey: callKey,
    desktopInput: checked?.input,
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
  let hookReason: string | undefined;
  if (checked?.decision === "ask") {
    hookReason = checked.reason;
  }
  const metadata = canUseToolMcpMetadataOf(card.mcpServerName, state, origin);
  state.deps.writeLine(
    canUseToolRequest(questionId, { toolUseId, card, ...metadata, isRuleAsk, hookReason }),
  );
}

export { handlePermissionRequest };
