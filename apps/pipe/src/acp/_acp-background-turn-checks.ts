import type { TurnScript } from "./_acp-background-turn-model.ts";
import { answersTo, resultsOf, type TranscriptLines } from "./_acp-background-turn-scene.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { type SteerWorld, sessionStates } from "./_acp-steer-scene.ts";

/*
 * What a played turn of the background-turn model (`_acp-background-turn-run.ts`) is checked against once nothing
 * further arrives: the turn ended, once, Desktop shows the session at rest and no turn of `agy`'s own began, and every
 * call's card was answered once, a foreground one with its own output and never with words for background work.
 */

const BACKGROUND_WORDS = "running as a background task";
/** The call of the step a turn of two steps has first, and what it prints. */
const FIRST_CALL = "call-first";
const FIRST_OUTPUT = "nothing to commit, working tree clean";

interface Play {
  readonly world: SteerWorld;
  readonly lines: TranscriptLines;
  readonly script: TurnScript;
  /** The driver lags the transcript past the reply: its reply's text comes after what it still says of before it. */
  readonly isDriverLagging: boolean;
  /** The foreground calls `agy` answered through the driver before Desktop was told the turn ended. */
  readonly answeredInTurn: Set<number>;
  readonly broken: string[];
}

const callIdOf = (call: number): string => `call-${call}`;
const outputOf = (call: number): string => `output of call ${call}`;

function turnResults(play: Play): number {
  return resultsOf(play.world.harness.emitted).length;
}

/**
 * Nothing further arrives and two settle waits have passed: Desktop was told the turn ended, once, and that the
 * session rests, and nothing said after it began a turn of `agy`'s own.
 */
function checkQuiescence(play: Play): void {
  if (turnResults(play) !== 1) {
    play.broken.push(`Desktop was told ${turnResults(play)} results for the turn`);
  }
  const states = sessionStates(play.world);
  const firstRest = states.indexOf("idle");
  if (firstRest < 0 || states.at(-1) !== "idle") {
    play.broken.push(`Desktop was left told the session is ${String(states.at(-1))}`);
  }
  if (firstRest >= 0 && states.slice(firstRest).includes("running")) {
    play.broken.push("what the driver said after the turn ended began a turn of agy's own");
  }
  for (const violation of endTurnFrameViolations(play.world.harness.emitted)) {
    play.broken.push(violation.subject);
  }
}

function checkCards(play: Play): void {
  const { emitted } = play.world.harness;
  if (
    play.script.hasFirstStep &&
    !answersTo(emitted, FIRST_CALL).some((text) => text.includes(FIRST_OUTPUT))
  ) {
    play.broken.push("the first step's card does not show its own output");
  }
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

export type { Play };
export { callIdOf, checkCards, checkQuiescence, FIRST_CALL, FIRST_OUTPUT, outputOf, turnResults };
