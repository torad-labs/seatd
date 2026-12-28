import type { CoreFact, CorePayloads } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import { commandLifecycleFrame } from "../acp/acp-command-lifecycle.policy.ts";
import type { DesktopHost, OpenTurn } from "./desktop-translator.types.ts";
import { closeLive, echoOf } from "./desktop-translator-live.service.ts";
import type { OwedMessage } from "./desktop-translator-messages.service.ts";
import { tellState } from "./desktop-translator-state.service.ts";
import {
  assistantTextFrame,
  resultOwnerOf,
  turnEndingOf,
  turnResultFrame,
  unrunMessageFrame,
} from "./desktop-translator-turn.policy.ts";
import { usedFieldsOf } from "./desktop-translator-usage.service.ts";
import { framedWire } from "./translator-wire.policy.ts";

/* The turns of a session and the messages in them, as Desktop is told of them. */

type Payload<Name extends keyof CorePayloads> = Extract<CoreFact, { readonly name: Name }>["payload"];

function lifecycleOf(host: DesktopHost, message: OwedMessage, state: "queued" | "started"): string[] {
  if (!message.isDesktops) {
    return [];
  }
  return [framedWire(commandLifecycleFrame(host.sessionId, { uuid: message.uuid, state }))];
}

const LOST_MESSAGE = "The program was lost before it said whether it took this message.";

/** What went wrong with a message no turn ran. One its sender took back was stopped, and nothing went wrong. */
function errorOf(status: "withdrawn" | "dropped", reason: unknown): string | undefined {
  if (status === "withdrawn") {
    return undefined;
  }
  const words = "The message was dropped before a turn ran it";
  if (isName(reason)) {
    return `${words}: ${reason}`;
  }
  return `${words}.`;
}

/** Answers a message that went no further as one no turn ran, unless it was answered or a turn has it. */
function unrunMessage(host: DesktopHost, uuid: string, error: string | undefined): string[] {
  if (!host.messages.settle(uuid)) {
    return [];
  }
  const frames = [
    unrunMessageFrame(
      host.sessionId,
      { uuid, ...(error !== undefined && { error }) },
      { uuid: host.nextUuid() },
    ),
  ];
  // A message a turn gave back left Desktop with a session that runs until that message is answered.
  if (!host.messages.isOwedAgain) {
    frames.push(...tellState(host));
  }
  return frames;
}

/** A turn has the message. One that is over already answered for all it had. */
function takenIn(host: DesktopHost, message: OwedMessage, turn: string | undefined): string[] {
  const { activeTurn } = host;
  const has = turn ?? activeTurn?.turn;
  const frames = echoOf(host, message);
  if (has !== undefined) {
    host.messages.enter(message.uuid, has);
    if (has !== activeTurn?.turn) {
      host.messages.endTurn(has, null);
    }
  }
  return frames;
}

function handleInputFact(host: DesktopHost, { input, status, turn, reason }: Payload<"input">): string[] {
  const { activeTurn } = host;
  if (status === "absorbed" && activeTurn !== undefined && activeTurn.turn === (turn ?? activeTurn.turn)) {
    activeTurn.spokenBefore = activeTurn.spoken.length;
  }
  const message = host.messages.get(input);
  if (message === undefined) {
    return [];
  }
  switch (status) {
    case "accepted":
      if (message.isQueued) {
        return [];
      }
      message.isQueued = true;
      return lifecycleOf(host, message, "queued");
    case "dispatched":
      host.messages.dispatch(input);
      return [];
    case "entered":
    case "absorbed":
      return takenIn(host, message, turn);
    case "uncertain":
      // Given into a turn that nobody saw it read in, it ends with that turn, as any other the turn had.
      if (turn === undefined) {
        return unrunMessage(host, input, LOST_MESSAGE);
      }
      return takenIn(host, message, turn);
    case "requeued":
      host.messages.giveBack(input);
      return [];
    case "withdrawn":
    case "dropped":
      if (host.activeTurn?.opener === input && message.turn === host.activeTurn.turn) {
        // The turn it opened answers for it, and may end without saying why itself.
        if (isName(reason)) {
          host.activeTurn.refusal = reason;
        }
        return [];
      }
      return unrunMessage(host, input, errorOf(status, reason));
    default:
      return [];
  }
}

/** What the model had said by the turn's end: its reply, or as much of one as a Stop let it write. */
function saidIn({
  status,
  reply,
  detail,
}: Pick<Payload<"turnEnded">, "status" | "reply" | "detail">): string {
  if (status === "interrupted") {
    return detail ?? "";
  }
  if (status === "succeeded") {
    return reply ?? "";
  }
  return "";
}

/**
 * Whether Desktop was shown `said` while the model wrote it. A reply is the last the model wrote. With nothing written
 * since it took a message in, it is told what it was before that message, or what no one was shown: all of the words
 * before, or a reply to the message. A stopped turn's words are all it wrote.
 */
function isShown(
  said: string,
  status: Payload<"turnEnded">["status"],
  { spoken, spokenBefore, committedThrough }: Pick<OpenTurn, "spoken" | "spokenBefore" | "committedThrough">,
): boolean {
  if (status === "interrupted") {
    return spoken.length > 0;
  }
  // The driver can finish both replies before agy reports reading the steer. The session credits
  // just the follow-up as its reply, but Desktop already has the block containing both.
  if (spokenBefore > 0 && committedThrough < spokenBefore && spoken.slice(spokenBefore).trim().length === 0) {
    return spoken.trim() === said.trim();
  }
  return spoken.trimEnd().endsWith(said.trim());
}

/** Ends the open turn, answering the message that opened it if that is still owed an answer. */
function endOpenTurn(
  host: DesktopHost,
  end: Pick<Payload<"turnEnded">, "status" | "reply" | "detail">,
): string[] {
  const { activeTurn } = host;
  if (activeTurn === undefined) {
    return [];
  }
  const { turn, opener, isToolCut, refusal, use } = activeTurn;
  const isGivenBack = end.status === "requeued" || host.messages.get(opener)?.isGivenBack === true;
  if (end.status === "requeued") {
    host.messages.giveBack(opener);
  }
  const message = host.messages.get(opener);
  const isOwed = host.messages.endTurn(turn, opener);
  host.activeTurn = undefined;
  host.lastUse = use;
  host.openCalls.clear();
  const hasTranscript =
    host.options.shouldIncludeReply !== true && host.context?.catalog.facts.messageBoundary !== undefined;
  const ending = turnEndingOf({ ...end, detail: end.detail ?? refusal, isToolCut, hasTranscript });
  const frames = closeLive(host, ending.stopReason ?? "end_turn");
  const said = saidIn(end);
  if (said.length > 0 && !isShown(said, end.status, activeTurn)) {
    frames.push(assistantTextFrame(host.sessionId, said, { uuid: host.nextUuid(), model: host.model }));
  }
  const userMessageUuid = resultOwnerOf(opener, isOwed, hasTranscript);
  // A successful answer must show its opener once, even when no read of that opener was observable.
  if (isOwed && ending.errors === undefined && !isGivenBack) {
    frames.push(...echoOf(host, message, true));
  }
  // A message that was given back is answered by the turn that runs it, and Desktop is told of no end until then.
  if (!isGivenBack) {
    frames.push(
      turnResultFrame({
        sessionId: host.sessionId,
        uuid: host.nextUuid(),
        userMessageUuid,
        ending,
        used: usedFieldsOf(use, host.contextTokens),
        spendUsd: host.spendUsd,
        contextTokens: host.contextTokens,
      }),
    );
  }
  if (end.status !== "requeued") {
    frames.push(...tellState(host));
  }
  return frames;
}

function handleTurnOpenedFact(
  host: DesktopHost,
  { id: fact, payload }: Extract<CoreFact, { readonly name: "turnOpened" }>,
): string[] {
  const { turn, opener } = payload;
  if (host.activeTurn?.turn === turn) {
    return [];
  }
  const frames = endOpenTurn(host, {
    status: "lost",
    reply: null,
    detail: "the program opened another turn before it ended this one",
  });
  host.activeTurn = {
    turn,
    opener,
    fact,
    use: { model: undefined, counts: undefined, window: undefined, tokens: undefined, durationMs: undefined },
    spoken: "",
    spokenBefore: 0,
    committedThrough: 0,
    isInterrupted: false,
    isToolCut: false,
    refusal: undefined,
  };
  const message = host.messages.get(opener);
  if (message === undefined) {
    return [...frames, ...tellState(host)];
  }
  host.messages.enter(message.uuid, turn);
  frames.push(...echoOf(host, message), ...tellState(host));
  if (!message.isStarted) {
    message.isStarted = true;
    frames.push(...lifecycleOf(host, message, "started"));
  }
  return frames;
}

/** Only the open turn can end: another's ending is one that was told already. */
function handleTurnEndedFact(host: DesktopHost, { turn, ...end }: Payload<"turnEnded">): string[] {
  if (host.activeTurn?.turn !== turn) {
    return [];
  }
  const { status, reply, detail } = end;
  return endOpenTurn(host, { status, reply, ...(detail !== undefined && { detail }) });
}

function interruptAction(host: DesktopHost, id: string, turn: string): TranslatorAction {
  return host.makeAction(id, "interrupt", { payload: { turn }, target: { kind: "turn", id: turn } });
}

/** The interrupt a Stop is still owed, once a turn has a message the Stop reached before any turn did. */
function heldInterruptOf(host: DesktopHost): TranslatorAction[] {
  const { activeTurn } = host;
  if (
    activeTurn === undefined ||
    !host.messages.takeStop(activeTurn.turn) ||
    activeTurn.isInterrupted ||
    !host.hasAction("interrupt")
  ) {
    return [];
  }
  activeTurn.isInterrupted = true;
  return [interruptAction(host, host.nextActionId("interrupt"), activeTurn.turn)];
}

/** The program is gone, so its open turn and the messages nobody will run now end here, each once. */
function endAbandoned(
  host: DesktopHost,
  end: { readonly error: string; readonly hasSuccessor: boolean },
): string[] {
  const frames = endOpenTurn(host, { status: "lost", reply: null, detail: end.error });
  for (const uuid of host.messages.abandon(end.hasSuccessor)) {
    frames.push(unrunMessageFrame(host.sessionId, { uuid, error: end.error }, { uuid: host.nextUuid() }));
  }
  frames.push(...tellState(host));
  return frames;
}

export {
  endAbandoned,
  handleInputFact,
  handleTurnEndedFact,
  handleTurnOpenedFact,
  heldInterruptOf,
  interruptAction,
  unrunMessage,
};
