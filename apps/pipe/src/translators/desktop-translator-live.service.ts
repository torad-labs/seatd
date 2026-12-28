import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import {
  finishedBlockFrames,
  resultFrame,
  streamEventFrame,
  thinkingTokensFrame,
} from "../acp/acp-frames.policy.ts";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import {
  blockDeltaEvent,
  blockStartEvent,
  messageEndEvents,
  messageStartEvent,
  toolUseStartEvents,
  writtenBlockOf,
} from "../acp/acp-message-events.policy.ts";
import type { DesktopHost, LiveMessage, OpenTurn } from "./desktop-translator.types.ts";
import type { OwedMessage } from "./desktop-translator-messages.service.ts";
import { userEchoFrame } from "./desktop-translator-turn.policy.ts";
import { framedWire } from "./translator-wire.policy.ts";

/*
 * What the model writes in its turn, as Desktop shows it while it is written: a message opens with the first piece,
 * and each block is committed as it closes. Only a program that tells each piece (`said`) has live messages.
 */

/** How often Desktop is told that the model still thinks. */
const THINKING_BEAT_MS = 1000;

type LiveHost = Pick<
  DesktopHost,
  "activeTurn" | "context" | "live" | "model" | "nextUuid" | "now" | "sessionId" | "thinkingBeatAt"
>;

function framesOf(host: LiveHost): { readonly sessionId: string; uuid(): string } {
  return { sessionId: host.sessionId, uuid: (): string => host.nextUuid() };
}

function streamed(host: LiveHost, events: readonly JsonRecord[]): string[] {
  return events.map((event) => framedWire(streamEventFrame(framesOf(host), event)));
}

/** Whether the program tells what the model writes as it writes it. */
function isLiveProgram(host: LiveHost): boolean {
  return host.context?.catalog.facts.said !== undefined;
}

function openMessage(host: LiveHost, events: JsonRecord[], id?: string): LiveMessage {
  if (host.live === undefined) {
    host.live = { id: id ?? `msg_${host.nextUuid()}`, blocks: [], lostResults: [], open: undefined };
    events.push(messageStartEvent(host.live.id, host.model));
  }
  return host.live;
}

function closeBlock(host: LiveHost, live: LiveMessage, uuid?: string): string[] {
  const { open } = live;
  if (open === undefined) {
    return [];
  }
  let block: JsonRecord;
  if (open.kind === "tool_use") {
    ({ block } = open);
  } else {
    block = writtenBlockOf(open.kind, open.text);
  }
  const index = live.blocks.length;
  live.blocks.push(block);
  live.open = undefined;
  return finishedBlockFrames(framesOf(host), block, {
    id: live.id,
    model: host.model,
    index,
    uuid: uuid ?? host.nextUuid(),
  }).map((frame) => framedWire(frame));
}

function closeLive(host: LiveHost, stopReason: string, uuid?: string): string[] {
  const { live } = host;
  if (live === undefined) {
    return [];
  }
  const frames = closeBlock(host, live, uuid);
  host.live = undefined;
  return [...frames, ...streamed(host, messageEndEvents(stopReason)), ...live.lostResults];
}

/** Closes the open message in the middle of its turn, which goes on. */
function endMessage(host: LiveHost): string[] {
  let stopReason = "pause_turn";
  if (
    host.live?.open?.kind === "tool_use" ||
    host.live?.blocks.some((block) => block.type === "tool_use") === true
  ) {
    stopReason = "tool_use";
  }
  return closeLive(host, stopReason);
}

function handleSaidFact(
  host: LiveHost,
  { turn, kind, text, isEnd = false }: Extract<CoreFact, { readonly name: "said" }>["payload"],
): string[] {
  if (host.activeTurn?.turn !== turn) {
    return [];
  }
  const frames = write(host, host.activeTurn, { kind, text });
  if (isEnd) {
    frames.push(...endMessage(host));
  }
  return frames;
}

function write(
  host: LiveHost,
  turn: Pick<OpenTurn, "spoken">,
  { kind, text }: { readonly kind: "text" | "thinking"; readonly text: string },
): string[] {
  if (text.length === 0) {
    return [];
  }
  const events: JsonRecord[] = [];
  const live = openMessage(host, events);
  const frames: string[] = [];
  if (live.open?.kind !== kind) {
    frames.push(...closeBlock(host, live));
    live.open = { kind, text: "" };
    events.push(blockStartEvent(live.blocks.length, writtenBlockOf(kind, "")));
  }
  live.open.text += text;
  events.push(blockDeltaEvent(live.blocks.length, kind, text));
  frames.push(...streamed(host, events));
  if (kind === "text") {
    turn.spoken += text;
  } else if (host.thinkingBeatAt === undefined || host.now - host.thinkingBeatAt >= THINKING_BEAT_MS) {
    host.thinkingBeatAt = host.now;
    frames.push(framedWire(thinkingTokensFrame(framesOf(host))));
  }
  return frames;
}

/** A call the model made, in the message it was writing. */
function liveCall(
  host: LiveHost,
  call: { readonly id: string; readonly name: string; readonly input: Fields },
): string[] {
  const { id, name, input: given } = call;
  let input: JsonRecord = {};
  if (isJsonRecord(given)) {
    input = given;
  }
  const events: JsonRecord[] = [];
  const live = openMessage(host, events);
  const frames = closeBlock(host, live);
  events.push(...toolUseStartEvents(live.blocks.length, { id, name, input }));
  live.open = { kind: "tool_use", block: { type: "tool_use", id, name, input } };
  frames.push(...streamed(host, events));
  // The agy record follows the call with its saved UUID. Other drivers have no transcript to join.
  if (host.context?.catalog.facts.messageBoundary === undefined) {
    frames.push(...closeBlock(host, live));
  }
  return frames;
}

function savedBlock(host: DesktopHost, live: LiveMessage, uuid: string): string[] {
  if (live.open?.kind === "text" && host.activeTurn !== undefined) {
    host.activeTurn.committedThrough = host.activeTurn.spoken.length;
  }
  return closeBlock(host, live, uuid);
}

/** The agent can identify a message, but all its blocks still come from the turn's own facts. */
function messageBoundary(host: DesktopHost, { id, status, uuid, reason, index }: Fields): string[] {
  const hook = host.hookReply;
  if ((host.activeTurn === undefined && hook === undefined) || !isName(id)) {
    return [];
  }
  if (status === "opened" && host.live === undefined) {
    const events: JsonRecord[] = [];
    openMessage(host, events, id);
    const frames = streamed(host, events);
    if (hook !== undefined) {
      frames.push(...write(host, { spoken: "" }, { kind: "text", text: hook.text }));
    }
    return frames;
  }
  if (status === "block" && host.live?.id === id && isName(uuid) && index === host.live.blocks.length) {
    return savedBlock(host, host.live, uuid);
  }
  if (status === "closed" && host.live?.id === id && isName(uuid) && isName(reason)) {
    const frames = closeLive(host, reason, uuid);
    if (hook !== undefined) {
      host.hookReply = undefined;
      const { input, model, window, error } = hook;
      frames.push(
        framedWire(
          resultFrame(framesOf(host), {
            userMessageUuid: input,
            stopReason: reason,
            error,
            durationMs: 0,
            usage: EMPTY_USAGE,
            model,
            window,
          }),
        ),
      );
    }
    return frames;
  }
  return [];
}

/** A steer can be shown before its receipt. Showing the original message never proves the program read it. */
function echoOf(host: DesktopHost, message: OwedMessage | undefined, isShown = false): string[] {
  if (!isShown && host.context?.catalog.facts.inputShown !== undefined) {
    return [];
  }
  if (message === undefined || message.isEchoed) {
    return [];
  }
  message.isEchoed = true;
  return [
    ...closeLive(host, "pause_turn"),
    userEchoFrame(host.sessionId, message.line, { uuid: message.uuid }),
  ];
}

export { closeLive, echoOf, handleSaidFact, isLiveProgram, liveCall, messageBoundary };
