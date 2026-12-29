import type { Step } from "./_check-agy-records.ts";
import { CHECK, STEP } from "./_check-change-frames.ts";
import type { ScenarioName } from "./check-data.types.ts";
import type { SentRequest } from "./check-timeline.types.ts";

/*
 * When each thing of a run with a change of model is seen, and what the check sent in it, for the scene of
 * `_check-change-scene.ts` and the tests that break it. The change waits for the agent's work, so each scenario has its
 * own time at which the change is answered, and what follows of the message sent after it is told from that time
 * (`timesOf`).
 */

const RAN_BEFORE = "gemini-4-carbon-high";
const RAN_PICKED = "gemini-4-neon-high";
const MODEL: SentRequest = { label: "the model change", requestId: "r-model" };
const EFFORT: SentRequest = { label: "the effort change", requestId: "r-effort" };
const STOP: SentRequest = { label: "the task's stop", requestId: "r-stop" };
const ENDLESS: string = CHECK.endlessCommand;
const COMMAND: Step = { index: STEP.command, command: "sleep 6 && echo m-first" };
const AT = {
  first: 100,
  started: 4000,
  replied: 6000,
  look: 6500,
  change: 7000,
  card: 7100,
  wait: 7150,
  stays: 7200,
  stopLook: 7250,
  stop: 7300,
  later: 7500,
  stopGone: 7600,
  heldCard: 7600,
  choice: 7650,
  staysHeld: 7700,
  gone: 7900,
  commandEnded: 10_000,
  firstDone: 10_400,
  turnEnded: 10_500,
  cut: 20_000,
  ended: 50_000,
  spoken: 51_000,
  woke: 51_500,
  held: 67_700,
  dropped: 67_800,
  endedLast: 190_000,
  end: 200_000,
  next: 205_000, // In the scenario played after this one.
} as const;
/** How long after the change was answered each thing of the message sent after it comes. */
const AFTER = { given: 100, read: 400, pong: 3400, looked: 3900, stopped: 4000, gone: 4300 } as const;

type ChangeName = Extract<ScenarioName, `change${string}`>;

/** When each scenario's message after the change is sent, and when its change is answered. */
const WHEN: Readonly<Record<ChangeName, { readonly later: number; readonly made: number }>> = {
  changeMidTurn: { later: AT.later, made: 10_600 },
  changeBackground: { later: AT.later, made: 51_600 },
  changeSubagent: { later: AT.later, made: 51_600 },
  changeStopTask: { later: 7750, made: 7700 },
  changeEndlessNow: { later: AT.later, made: 8000 },
  changeEndlessKeep: { later: AT.later, made: 7700 },
  changeEndlessWait: { later: AT.later, made: 67_850 },
};

/** When a scenario's change is answered, and when each thing of the message sent after it is seen. */
interface Times {
  readonly later: number;
  readonly made: number;
  readonly given: number;
  readonly read: number;
  readonly pong: number;
  /** The look at the run's processes once the message was answered. */
  readonly looked: number;
  /** The check's own stop of a command that never ends, and the look that finds it gone. */
  readonly stopped: number;
  readonly gone: number;
}

function timesOf(name: ChangeName): Times {
  const { later, made } = WHEN[name];
  return {
    later,
    made,
    given: made + AFTER.given,
    read: made + AFTER.read,
    pong: made + AFTER.pong,
    looked: made + AFTER.looked,
    stopped: made + AFTER.stopped,
    gone: made + AFTER.gone,
  };
}

export type { ChangeName };
export { AT, COMMAND, EFFORT, ENDLESS, MODEL, RAN_BEFORE, RAN_PICKED, STOP, timesOf };
