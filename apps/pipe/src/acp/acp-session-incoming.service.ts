import type { AcpConnection, JsonRecord, JsonValue } from "./acp.types.ts";
import { openCard } from "./acp-card-close.service.ts";
import { permissionInputKey } from "./acp-card-decision.policy.ts";
import { permissionOutcomeOf, pickPermissionOption } from "./acp-control.policy.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { handleElicitationRequest } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { type CanUseToolMcpMetadata, canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import { callFactsOf } from "./acp-permission-call.policy.ts";
import { unpromptedAnswerOf } from "./acp-permission-mode.policy.ts";
import { type RuleVerdict, ruleVerdictOf } from "./acp-permission-rules.policy.ts";
import { detachDeadAcpSession, withdrawAgentRequest } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { handleNotification, isTurnUpdate } from "./acp-session-notices.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { placeKeyOfCard } from "./acp-start-session-approval.service.ts";
import type { ToolCard } from "./acp-subagent.types.ts";

/*
 * Drains incoming JSON-RPC notifications and requests from an `agy acp` connection: routes `session/update`
 * notifications to the roster, context tracker, turn drawer, wakeup coordinator and steering state, answers
 * `session/request_permission` and `elicitation/create`, and refuses any unknown request method with -32601.
 */

const JSON_RPC_METHOD_NOT_FOUND = -32_601;
/** `agy` withdrawing a request of its own that it no longer waits on (ACP's request cancellation). */
const WITHDRAWAL = "$/cancel_request";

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

/** What Desktop's last `permissions` write says of `call`; nothing when it sent none. */
function verdictOf(state: AcpSessionState, card: ToolCard, call: JsonRecord): RuleVerdict | undefined {
  const { permissionScope: scope } = state;
  if (scope === undefined) {
    return undefined;
  }
  return ruleVerdictOf(callFactsOf(card.name, call, card.mcpServerName), {
    scope,
    mode: state.permissionMode,
    cwd: state.deps.cwd,
    folders: state.permissionPlaces ?? [],
    realPlaceOf: state.deps.realPlaceOf,
  });
}

/**
 * Answers `agy`'s ask with no card, and tells the drawer what `agy` was told of the call: it runs the call only when
 * told it may, so a refused call was never run, and its turn's end ends its row (`DrawerLeaveMethods`).
 */
function answerItself(
  live: NonNullable<AcpSessionState["live"]>,
  ask: { readonly id: JsonValue; readonly call: JsonRecord; readonly options: readonly JsonValue[] },
  answer: "allow" | "reject",
): void {
  const picked = pickPermissionOption(ask.options, answer);
  const callId = stringField(ask.call, "toolCallId");
  if (callId !== undefined) {
    live.drawer.noteLeaveAnswered(callId, answer === "allow" && picked !== undefined);
  }
  live.connection.respond(ask.id, permissionOutcomeOf(picked));
}

/**
 * Only Desktop's own `ccd_session` server starts sessions. Another server whose name `agy` spells the same way shows a
 * card of the same name, and its approval funds no launch.
 */
function isDesktopSessionServer(server: CanUseToolMcpMetadata["mcpServer"]): boolean {
  return server?.name === "ccd_session" && server.source === "sdk";
}

function handlePermissionRequest(
  state: AcpSessionState,
  connection: AcpConnection,
  request: { readonly id: JsonValue; readonly params: JsonRecord },
): void {
  const { live } = state;
  if (live === undefined || !ownsUpdate(state, connection, request.params)) {
    connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  const options = arrayField(request.params, "options");
  const call = recordField(request.params, "toolCall");
  const unprompted = unpromptedAnswerOf(state.permissionMode);
  if (call === undefined) {
    live.connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  const card = live.drawer.cardForCall(call, "acp");
  // A shell permission mode cannot approve a place on Desktop's behalf.
  let rules: AcpSessionState["launchRules"];
  if (card.name === START_SESSION) {
    rules = state.launchRules;
  }
  const placeKey = placeKeyOfCard(card, rules?.shouldAsk);
  const verdict = verdictOf(state, card, call);
  const own = ownAnswerOf({ rules, verdict, unprompted, placeKey });
  if (own !== undefined) {
    answerItself(live, { id: request.id, call, options }, own);
    return;
  }
  askDesktop(state, live, { request, call, card, options, placeKey, verdict, rules, unprompted });
}

/** What Desktop is asked about one of `agy`'s permission requests that the rules and the permission mode left open. */
interface DesktopAsk {
  readonly request: { readonly id: JsonValue; readonly params: JsonRecord };
  readonly call: JsonRecord;
  readonly card: ToolCard;
  readonly options: ReturnType<typeof arrayField>;
  readonly placeKey: string | undefined;
  readonly verdict: RuleVerdict | undefined;
  readonly rules: AcpSessionState["launchRules"];
  readonly unprompted: ReturnType<typeof unpromptedAnswerOf>;
}

/** Draws the card on Desktop and waits there for the person's answer to `agy`'s request. */
function askDesktop(
  state: AcpSessionState,
  live: NonNullable<AcpSessionState["live"]>,
  ask: DesktopAsk,
): void {
  const { request, call, card, options, placeKey, verdict, rules, unprompted } = ask;
  const callId = stringField(call, "toolCallId");
  if (callId === undefined) {
    live.connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  // `agy` names the call by its own id, which it may use again for another call. Desktop is asked about the card it
  // was shown, by the id that card was drawn with; `agy` is answered by its request's id, whatever the card's is.
  const toolUseId = live.drawer.presentCallAwaitingLeave(callId, card);
  const questionId = state.deps.uuid();
  // In bypass ACP would allow this call, but the place, or a call an ask rule names, still needs Desktop's decision.
  let origin: "desktop" | "acp" = "acp";
  if (unprompted === "allow" && (placeKey !== undefined || verdict === "ask")) {
    origin = "desktop";
  }
  const metadata = canUseToolMcpMetadataOf(card.mcpServerName, state, origin);
  openCard(state, questionId, {
    kind: "permission",
    agyRequestId: request.id,
    options,
    inputKey: placeKey ?? permissionInputKey(card.input),
    toolUseId,
    placeKey,
    callId,
    isDesktopLaunch: isDesktopSessionServer(metadata.mcpServer),
    // A deny Desktop writes while the card is open still refuses the call, whatever Desktop answers the card.
    isDeniedNow: (): boolean =>
      (card.name === START_SESSION && state.launchRules?.isDenied === true) ||
      verdictOf(state, card, call) === "deny",
  });
  tellSessionState(state, live);
  const isRuleAsk = rules?.shouldAsk === true || verdict === "ask";
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card, ...metadata, isRuleAsk }));
}

function ownsUpdate(state: AcpSessionState, connection: AcpConnection, params: JsonRecord): boolean {
  const { live } = state;
  return (
    live === undefined ||
    (live.connection === connection &&
      (params.sessionId === undefined || params.sessionId === live.acpSessionId))
  );
}

/** A notification from `agy`: withdrawing a request of its own, or one the session's notices handle. */
function handleAgentNotice(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  notice: {
    readonly connection: AcpConnection;
    readonly method: string;
    readonly params: JsonRecord | undefined;
  },
): void {
  const { connection, method, params } = notice;
  if (method === WITHDRAWAL && connection === state.live?.connection && params?.requestId !== undefined) {
    withdrawAgentRequest(state, params.requestId);
  } else if (params !== undefined && ownsUpdate(state, connection, params)) {
    handleNotification(state, wakeup, method, params);
  }
}

function handleIncomingAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  incoming: { readonly connection: AcpConnection; readonly message: JsonRecord },
): void {
  const { connection, message } = incoming;
  const isCurrentConnection =
    connection === state.live?.connection || state.openingConnections.has(connection);
  if (!isCurrentConnection) {
    refuseLetGo(connection, message);
    return;
  }
  const method = stringField(message, "method");
  const params = recordField(message, "params");
  if (method === undefined) {
    return;
  }
  if (message.id === undefined) {
    handleAgentNotice(state, wakeup, { connection, method, params });
    return;
  }
  if (params === undefined) {
    refuseUnknown(connection, message.id, method);
    return;
  }
  if (method === "session/request_permission") {
    handlePermissionRequest(state, connection, { id: message.id, params });
    return;
  }
  if (method === "elicitation/create") {
    if (!ownsUpdate(state, connection, params)) {
      connection.respond(message.id, { action: "cancel" });
      return;
    }
    if (state.isTurnRunning) {
      state.hasTurnDrawnOutput = true;
    }
    handleElicitationRequest(state, connection, { id: message.id, params });
    return;
  }
  refuseUnknown(connection, message.id, method);
}

/**
 * A request from an `agy` the session has let go, a lost one or the one a closing session is ending, is still answered
 * on its own connection, as nobody will: a card is cancelled, a question declined, anything else refused. Its
 * notifications are dropped.
 */
function refuseLetGo(connection: AcpConnection, message: JsonRecord): void {
  const { id } = message;
  if (id === undefined) {
    return;
  }
  const method = stringField(message, "method") ?? "";
  if (method === "session/request_permission") {
    connection.respond(id, permissionOutcomeOf(undefined));
  } else if (method === "elicitation/create") {
    connection.respond(id, { action: "cancel" });
  } else {
    refuseUnknown(connection, id, method);
  }
}

function refuseUnknown(connection: AcpConnection, id: JsonValue, method: string): void {
  connection.refuse(id, {
    code: JSON_RPC_METHOD_NOT_FOUND,
    message: `Unsupported ACP request method: ${method}`,
  });
}

function drainIncomingAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  connection: AcpConnection,
  opening: JsonRecord[],
): void {
  const iterator = connection.incoming()[Symbol.asyncIterator]();
  const step = (): void => {
    void iterator.next().then(
      (next) => {
        if (next.done) {
          detachDeadAcpSession(state, connection);
          return;
        }
        const message = next.value;
        const params = recordField(message, "params");
        const update = recordField(params, "update");
        // session/load streams historical turn data. Never replay it as a new turn. Hold only session
        // notifications until the handshake identifies their owner; requests must still be answered now.
        if (
          state.openingConnections.has(connection) &&
          message.id === undefined &&
          !isTurnUpdate(stringField(update, "sessionUpdate"))
        ) {
          opening.push(message);
        } else {
          handleIncomingAcp(state, wakeup, { connection, message });
        }
        step();
      },
      (error: unknown) => {
        state.deps.log(`seatd-pipe: incoming ACP stream failed: ${describeError(error)}`);
        detachDeadAcpSession(state, connection);
      },
    );
  };
  step();
}

export { drainIncomingAcp, handleIncomingAcp };
