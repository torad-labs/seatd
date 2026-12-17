import {
  callIdOf,
  checkCards,
  checkQuiescence,
  FIRST_CALL,
  FIRST_OUTPUT,
  outputOf,
  type Play,
  turnResults,
} from "./_acp-background-turn-checks.ts";
import {
  type CallKind,
  type LateLine,
  orderOf,
  type TurnEvent,
  type TurnScript,
} from "./_acp-background-turn-model.ts";
import { replyDrawings, replyShowingsOf, replyTextOf, streamReply } from "./_acp-background-turn-reply.ts";
import {
  announcement,
  answer,
  commandCall,
  scheduleAnnouncement,
  scheduleCall,
  type TranscriptLines,
  written,
} from "./_acp-background-turn-scene.ts";
import { cardRequests, closeTurn, openTurn, quiet, settled } from "./_acp-background-turn-world.ts";
import { controlLine, updateEnvelope } from "./_acp-fake.ts";
import { promptCalls, queueFollowUp, type SteerWorld, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Plays one order of the background-turn model (`_acp-background-turn-model.ts`) through the real `runAcpSession`, a
 * scripted `agy` and a transcript the translator reads, on a manual clock, and says which of the model's invariants
 * it broke (`_acp-background-turn-checks.ts`):
 * - the turn does not end before `agy` replies, however long the clock runs;
 * - once `agy` replied and nothing further arrives, Desktop was told the turn ended, once, within two settle waits,
 *   whatever calls are still open and whatever ACP said after the reply, the session rests, and no turn of `agy`'s
 *   own began; and the person's next message is given to `agy` though `agy` still holds the turn's prompt;
 * - every call's card is answered once, so none spins: a foreground call `agy` answered before the turn ended with its
 *   own output, and never with `agy`'s words for a command it sent to the background.
 */

const TEXT: string = "Looking first.";
const ASK_ID = 5000;
const FIRST_COMMAND = "git status --short";
/** What ACP says after the reply as ACP lagging the transcript, read before the settle wait passes. */
const LAGGING_KINDS: ReadonlySet<TurnEvent["kind"]> = new Set(["announce", "thought"]);
/** The call ACP announces after all else that the transcript never records. */
const UNRECORDED_CALL = "call-unrecorded";

/** Long enough that no command a script runs ends on its own while the turn is played. */
const SLEEP_SECONDS = 400;
const commandOf = (call: number): string => `sleep ${SLEEP_SECONDS + call}`;
const promptOf = (call: number): string => `Check part ${call}`;

function kindOf(play: Play, event: TurnEvent): CallKind {
  if ("call" in event) {
    return play.script.calls[event.call] ?? "foreground";
  }
  return "foreground";
}

function stepCallOf(kind: CallKind, call: number): JsonRecord {
  if (kind === "schedule") {
    return scheduleCall(promptOf(call));
  }
  return commandCall(commandOf(call));
}

function resultLineOf(lines: TranscriptLines, kind: CallKind, call: number): string {
  if (kind === "foreground") {
    return lines.finish(outputOf(call));
  }
  if (kind === "background") {
    return lines.background(commandOf(call));
  }
  if (kind === "schedule") {
    return lines.scheduled(`Timer: 4m, Prompt: ${promptOf(call)}`);
  }
  return lines.detached(commandOf(call));
}

function announcementOf(kind: CallKind, call: number): JsonRecord {
  if (kind === "schedule") {
    return scheduleAnnouncement(callIdOf(call), promptOf(call));
  }
  return announcement(callIdOf(call), commandOf(call));
}

/** The text `agy` wrote before its calls, in the step that makes them. */
function stepTextOf(script: TurnScript): string {
  if (script.hasText) {
    return TEXT;
  }
  return "";
}

async function say(world: SteerWorld, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, text), `"${text}" drawn`);
}

async function reply(play: Play): Promise<void> {
  await quiet(play.world);
  if (turnResults(play) > 0) {
    play.broken.push("the turn ended before agy replied");
  }
  const text = replyTextOf(play.script);
  if (!play.isAcpLagging && text.length > 0) {
    await say(play.world, text);
  }
  // A step with no text still thinks: `agy` writes why it waits, so the step stands and is no thrown-away attempt.
  if (text.length === 0) {
    written(play.world, play.lines.planCalls([], ""));
    return;
  }
  written(play.world, play.lines.reply(text));
}

async function announce(play: Play, kind: CallKind, call: number): Promise<void> {
  play.world.agy.emit(announcementOf(kind, call));
  if (turnResults(play) > 0) {
    // With no turn open, the call is shown inside the person's next turn.
    await settled(play.world);
    return;
  }
  await waitUntil(() => wasDrawn(play.world, `"id":"${callIdOf(call)}"`), `the card of ${callIdOf(call)}`);
}

async function ask(play: Play, call: number): Promise<void> {
  play.world.agy.emit({
    jsonrpc: "2.0",
    id: ASK_ID,
    method: "session/request_permission",
    params: {
      toolCall: { toolCallId: callIdOf(call), kind: "execute", title: commandOf(call), rawInput: {} },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    },
  });
  await waitUntil(() => cardRequests(play.world.harness.emitted).length === 1, "the permission card");
}

function allow(play: Play): void {
  const [requestId] = cardRequests(play.world.harness.emitted);
  play.world.stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId ?? ""],
      [
        "response",
        wireObject([
          ["behavior", "allow"],
          ["updatedInput", {}],
        ]),
      ],
    ]),
  });
}

function answerCall(play: Play, call: number): void {
  if (turnResults(play) === 0) {
    play.answeredInTurn.add(call);
  }
  play.world.agy.emit(answer(callIdOf(call), outputOf(call)));
}

async function playEvent(play: Play, event: TurnEvent): Promise<void> {
  const kind = kindOf(play, event);
  const { world, lines, script } = play;
  if (event.kind === "text") {
    await say(world, TEXT);
  } else if (event.kind === "plan") {
    written(world, lines.planCalls(script.calls.map(stepCallOf), stepTextOf(script)));
  } else if (event.kind === "announce") {
    await announce(play, kind, event.call);
  } else if (event.kind === "ask") {
    await ask(play, event.call);
  } else if (event.kind === "allow") {
    allow(play);
  } else if (event.kind === "result") {
    written(world, resultLineOf(lines, kind, event.call));
  } else if (event.kind === "answer") {
    answerCall(play, event.call);
  } else if (event.kind === "waiting") {
    world.stdin.push(controlLine("wait-1", { subtype: "set_message_waiting", waiting: true }));
  } else if (event.kind === "thought") {
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hm." } }),
    );
  } else {
    await reply(play);
  }
}

async function expectThat(play: Play, isTrue: () => boolean, broken: string): Promise<void> {
  try {
    await waitUntil(isTrue, broken);
  } catch (error) {
    play.broken.push(`${broken} (${String(error)})`);
  }
}

/** What ACP says after all else, the transcript silent. */
function sayLate(play: Play, line: LateLine): void {
  const { world } = play;
  if (line === "thought") {
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hm." } }),
    );
  } else if (line === "repeat") {
    streamReply(play);
  } else if (line === "unrecorded") {
    world.agy.emit(announcement(UNRECORDED_CALL, "true"));
  } else {
    world.agy.emit(answer(UNRECORDED_CALL, "done"));
  }
}

/** The step a turn of two steps has first: one foreground command, announced, answered and done. */
async function playFirstStep(play: Play): Promise<void> {
  const { world, lines } = play;
  written(world, lines.planCalls([commandCall(FIRST_COMMAND)], ""));
  world.agy.emit(announcement(FIRST_CALL, FIRST_COMMAND));
  await waitUntil(() => wasDrawn(world, `"id":"${FIRST_CALL}"`), "the first step's card");
  world.agy.emit(answer(FIRST_CALL, FIRST_OUTPUT));
  written(world, lines.finish(FIRST_OUTPUT));
}

/**
 * The person's next message is given to `agy`. Every card is answered once: by then, or, when ACP told the turn's
 * calls only after the turn ended, once the next message's turn, in which they are shown, has ended. The reply's
 * text was shown once, never when `agy` ended its step in silence, and ACP's copies of it never
 * (`replyShowingsOf`).
 */
async function checkNextMessage(play: Play): Promise<void> {
  const { world, script } = play;
  const isShownNext = script.isLagPastTheEnd && play.isAcpLagging;
  if (!isShownNext) {
    checkCards(play);
  }
  queueFollowUp(world);
  await expectThat(play, () => promptCalls(world.agy).length === 2, "the next message was not given to agy");
  await quiet(world);
  if (isShownNext) {
    checkCards(play);
  }
  const showings = replyShowingsOf(script);
  const drawings = replyDrawings(play);
  if (drawings < showings.least || drawings > showings.most) {
    play.broken.push(`the reply was shown ${drawings} times`);
  }
}

/** Plays `script`'s order and the person's next message, and says every invariant it broke. */
async function playTurn(script: TurnScript): Promise<readonly string[]> {
  const { world, lines } = await openTurn();
  const order = orderOf(script);
  const replyAt = order.findIndex((event) => event.kind === "reply");
  const afterReply = order.slice(replyAt + 1);
  const lagging = afterReply.filter((late) => LAGGING_KINDS.has(late.kind));
  const isAcpLagging = lagging.length > 0;
  const play: Play = { world, lines, script, isAcpLagging, answeredInTurn: new Set(), broken: [] };
  try {
    if (script.hasFirstStep) {
      await playFirstStep(play);
    }
    for (const event of order.slice(0, replyAt + 1)) {
      await playEvent(play, event);
    }
    if (script.isLagPastTheEnd && isAcpLagging) {
      await quiet(world);
    }
    for (const event of lagging) {
      await playEvent(play, event);
    }
    if (isAcpLagging) {
      streamReply(play);
    }
    if (script.isEndAwaited) {
      await quiet(world);
      if (turnResults(play) !== 1) {
        play.broken.push("the turn did not end at agy's reply");
      }
    }
    for (const event of afterReply.filter((late) => !LAGGING_KINDS.has(late.kind))) {
      await playEvent(play, event);
    }
    for (const line of script.lateLines) {
      sayLate(play, line);
      await settled(world);
    }
    await quiet(world);
    checkQuiescence(play);
    await checkNextMessage(play);
  } finally {
    await closeTurn(world);
  }
  return play.broken;
}

export { playTurn };
