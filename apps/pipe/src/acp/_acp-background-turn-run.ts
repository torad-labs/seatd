import { type CallKind, orderOf, type TurnEvent, type TurnScript } from "./_acp-background-turn-model.ts";
import {
  announcement,
  answer,
  answersTo,
  commandCall,
  resultsOf,
  scheduleAnnouncement,
  scheduleCall,
  type TranscriptLines,
  written,
} from "./_acp-background-turn-scene.ts";
import { cardRequests, closeTurn, openTurn } from "./_acp-background-turn-world.ts";
import { controlLine, updateEnvelope } from "./_acp-fake.ts";
import { promptCalls, queueFollowUp, type SteerWorld, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Plays one order of the background-turn model (`_acp-background-turn-model.ts`) through the real `runAcpSession`, a
 * scripted `agy` and a transcript the translator reads, and says which of the model's invariants it broke:
 * - the turn does not end before `agy` replies;
 * - once `agy` replied, Desktop is told the turn ended, once, whatever calls are still open, and the person's next
 *   message is given to `agy` though `agy` still holds the turn's prompt;
 * - every call's card is answered once, so none spins: a foreground call `agy` answered before the turn ended with its
 *   own output, and never with `agy`'s words for a command it sent to the background.
 */

const MODEL_SETTLE_MS = 10;
/** Long past the settle wait: a turn the translator would end by now has ended. */
const MODEL_QUIET_MS = 40;
const TEXT: string = "Looking first.";
const REPLY = "Started; I will report when it ends.";
const BACKGROUND_WORDS = "running as a background task";
const ASK_ID = 5000;

interface Play {
  readonly world: SteerWorld;
  readonly lines: TranscriptLines;
  readonly script: TurnScript;
  /** The foreground calls `agy` answered over ACP before Desktop was told the turn ended. */
  readonly answeredInTurn: Set<number>;
  readonly broken: string[];
}

const callIdOf = (call: number): string => `call-${call}`;
/** Long enough that no command a script runs ends on its own while the turn is played. */
const SLEEP_SECONDS = 400;
const commandOf = (call: number): string => `sleep ${SLEEP_SECONDS + call}`;
const promptOf = (call: number): string => `Check part ${call}`;
const outputOf = (call: number): string => `output of call ${call}`;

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

function turnResults(play: Play): number {
  return resultsOf(play.world.harness.emitted).length;
}

async function say(world: SteerWorld, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, text), `"${text}" drawn`);
}

async function reply(play: Play): Promise<void> {
  await Bun.sleep(MODEL_QUIET_MS);
  if (turnResults(play) > 0) {
    play.broken.push("the turn ended before agy replied");
  }
  await say(play.world, REPLY);
  written(play.world, play.lines.reply(REPLY));
}

async function announce(play: Play, kind: CallKind, call: number): Promise<void> {
  play.world.agy.emit(announcementOf(kind, call));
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

function checkCards(play: Play): void {
  const { emitted } = play.world.harness;
  for (const [call, kind] of play.script.calls.entries()) {
    const answers = answersTo(emitted, callIdOf(call));
    if (answers.length !== 1) {
      play.broken.push(`the card of ${callIdOf(call)} was answered ${answers.length} times`);
    }
    if (kind === "foreground" && answers.some((text) => text.includes(BACKGROUND_WORDS))) {
      play.broken.push(`the foreground card of ${callIdOf(call)} took agy's words for a background command`);
    }
    if (play.answeredInTurn.has(call) && !answers.some((text) => text.includes(outputOf(call)))) {
      play.broken.push(`the foreground card of ${callIdOf(call)} does not show its own output`);
    }
  }
}

/** Plays `script`'s order and the person's next message, and says every invariant it broke. */
async function playTurn(script: TurnScript): Promise<readonly string[]> {
  const { world, lines } = await openTurn(MODEL_SETTLE_MS);
  const play: Play = { world, lines, script, answeredInTurn: new Set(), broken: [] };
  const order = orderOf(script);
  const replyAt = order.findIndex((event) => event.kind === "reply");
  try {
    for (const event of order.slice(0, replyAt + 1)) {
      await playEvent(play, event);
    }
    if (script.isEndAwaited) {
      await expectThat(play, () => turnResults(play) === 1, "the turn did not end at agy's reply");
    }
    for (const event of order.slice(replyAt + 1)) {
      await playEvent(play, event);
    }
    await expectThat(play, () => turnResults(play) === 1, "the turn did not end at agy's reply");
    await Bun.sleep(MODEL_QUIET_MS);
    if (turnResults(play) !== 1) {
      play.broken.push(`Desktop was told ${turnResults(play)} results for the turn`);
    }
    checkCards(play);
    queueFollowUp(world);
    await expectThat(
      play,
      () => promptCalls(world.agy).length === 2,
      "the next message was not given to agy",
    );
  } finally {
    await closeTurn(world);
  }
  return play.broken;
}

export { playTurn };
