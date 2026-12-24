import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { witnessed } from "./_check-interaction-witness.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/* What a run sees of agy, as agy 1.6.3 and the translator write it, for the check's judging tests. */

/** Past every other step of a test's run. */
const READ_INDEX = 90;

/** A step of agy's: the place of its own record in the transcript, and the command it runs. */
interface Step {
  readonly index: number;
  readonly command: string;
}

function callOf({ command }: Step): JsonRecord {
  return { name: "run_command", args: wireObject([["CommandLine", JSON.stringify(command)]]) };
}

/** Where in the transcript, and when, agy was told something. */
interface ToldAt {
  readonly index: number;
  readonly at: number;
}

/** The planner's record that chose `step`, and those it started `together` with it, written as they start. */
function stepStarted(at: number, step: Step, ...together: readonly Step[]): Observation {
  const record = wireObject([
    ["step_index", step.index - 1],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", "DONE"],
    ["created_at", new Date(at).toISOString()],
    ["tool_calls", [step, ...together].map(callOf)],
  ]);
  return { at, source: "transcript", record };
}

/** The step's own record, written when it gave agy back its turn. */
function stepEnded(at: number, step: Step): Observation {
  const record = wireObject([
    ["step_index", step.index],
    ["source", "MODEL"],
    ["type", "GENERIC"],
    ["created_at", new Date(at).toISOString()],
  ]);
  return { at, source: "transcript", record };
}

/** A model step that chose no call, such as a long thought: dated when it started, written when it ended. */
function thought(index: number, time: { readonly startAt: number; readonly endAt: number }): Observation {
  const record = wireObject([
    ["step_index", index],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["created_at", new Date(time.startAt).toISOString()],
  ]);
  return { at: time.endAt, source: "transcript", record };
}

/**
 * What agy records at a step's end that is no step of its own: word that a background command ended, or the error it
 * meets when its model step came back empty.
 */
function toldOf(type: "SYSTEM_MESSAGE" | "ERROR_MESSAGE", { index, at }: ToldAt): Observation {
  const record = wireObject([
    ["step_index", index],
    ["source", "SYSTEM"],
    ["type", type],
    ["created_at", new Date(at).toISOString()],
  ]);
  return { at, source: "transcript", record };
}

/** agy's read of the message, dated `datedAt`: agy has dated one both when it was read and when it was given. */
function readStep(
  at: number,
  input: { readonly message: SentMessage; readonly datedAt: number },
): Observation {
  const record = wireObject([
    ["step_index", READ_INDEX],
    ["source", "SYSTEM_SDK"],
    ["type", "USER_INPUT"],
    ["created_at", new Date(input.datedAt).toISOString()],
    ["content", `<USER_REQUEST>\nSeatd check ${input.message.marker}.\n</USER_REQUEST>`],
  ]);
  return { at, source: "transcript", record };
}

/** The translator gave agy the message. */
function given(at: number, message: SentMessage): readonly Observation[] {
  return witnessed(at, ({ trace, connection }) => {
    trace.admit(message.uuid, { origin: "desktop", isAnonymous: false });
    trace.dispatch(connection, [message.uuid]);
  });
}

/** agy opened its pipe on the run's conversation. */
function pipeOpened(at: number): Observation {
  const record = wireObject([
    ["event", "init"],
    ["conversation_id", "c-1"],
  ]);
  return { at, source: "fromAgent", record };
}

export type { Step };
export { given, pipeOpened, readStep, stepEnded, stepStarted, thought, toldOf };
