import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { given, readStep, type Step, stepEnded, stepStarted } from "./_check-agy-records.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck, ScenarioName } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult, SentChange } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";
import type { Observation, ObservationSource, SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * A run in which the person changes the model while the agent has work running, for the tests of how it is judged
 * (`check-change.policy.test.ts`): what each scenario sees of a build that works, in named parts a test can break.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
const BEFORE = "claude-antigravity--gem-4-carbon";
const PICKED = "claude-antigravity--gem-4-neon";
const RAN_BEFORE = "gemini-4-carbon-high";
const RAN_PICKED = "gemini-4-neon-high";
const MODEL: SentRequest = { label: "the model change", requestId: "r-model" };
const EFFORT: SentRequest = { label: "the effort change", requestId: "r-effort" };
const STOP: SentRequest = { label: "the task's stop", requestId: "r-stop" };
const TASK = "task-1";
/** Where each stands in the agent's transcript. */
const STEP = { command: 3, read: 5, reply: 6, again: 8 } as const;
const COMMAND: Step = { index: STEP.command, command: "sleep 6 && echo m-first" };
const AT = {
  offered: 0,
  first: 100,
  started: 4000,
  replied: 6000,
  change: 7000,
  look: 7050,
  stop: 7100,
  gone: 7400,
  later: 7500,
  commandEnded: 10_000,
  cut: 20_000,
  afterPong: 14_500,
  read: 11_000,
  pong: 14_000,
  ended: 50_000,
  spoken: 53_000,
  endedLast: 190_000,
  end: 200_000,
  next: 205_000, // In the scenario played after this one.
} as const;

/** The parts of a run that works, by name. */
type Parts = Readonly<Record<string, readonly Observation[]>>;

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function seen(at: number, source: ObservationSource, record: JsonRecord): Observation {
  return { at, source, record };
}

function sent(at: number, message: SentMessage): Observation {
  return seen(at, "desktopIn", { type: "user", uuid: message.uuid });
}

function asked(at: number, request: SentRequest): Observation {
  return seen(
    at,
    "desktopIn",
    wireObject([
      ["type", "control_request"],
      ["request_id", request.requestId],
    ]),
  );
}

function answered(at: number, request: SentRequest, refusal?: string): Observation {
  let response: JsonRecord = { subtype: "success", response: {} };
  if (refusal !== undefined) {
    response = { subtype: "error", error: refusal };
  }
  return seen(at, "desktopOut", {
    type: "control_response",
    response: { ...response, ...wireObject([["request_id", request.requestId]]) },
  });
}

/** The models Desktop is offered as the session opens. */
function offered(): Observation {
  const models = [BEFORE, PICKED].map((value) => ({ value, supportedEffortLevels: ["low", "high"] }));
  return seen(AT.offered, "desktopOut", {
    type: "control_response",
    response: { subtype: "success", response: { models } },
  });
}

function taskFrame(
  at: number,
  subtype: string,
  fields: Readonly<Record<string, string | boolean>>,
): Observation {
  const record = wireObject([["type", "system"], ["subtype", subtype], ...Object.entries(fields)]);
  return seen(at, "desktopOut", record);
}

function taskStarted(at: number, id = TASK): Observation {
  return taskFrame(
    at,
    "task_started",
    Object.fromEntries([
      ["task_id", id],
      ["is_backgrounded", true],
    ]),
  );
}

function taskEnded(at: number, status: string): Observation {
  return taskFrame(
    at,
    "task_notification",
    Object.fromEntries([
      ["task_id", TASK],
      ["status", status],
    ]),
  );
}

function shown(at: number, text: string, model = PICKED): Observation {
  return seen(at, "desktopOut", { type: "assistant", message: { model, content: [{ type: "text", text }] } });
}

/** A look at the run's processes that found `running` of them running the background command. */
function looked(at: number, running: number): Observation {
  return seen(at, "processes", { command: CHECK.backgroundCommand, running });
}

function echoed(at: number, message: SentMessage): Observation {
  return seen(at, "desktopOut", { type: "user", uuid: message.uuid, isReplay: true });
}

/** The subagent's own shell command, as Desktop is shown it, under the call that started the subagent. */
function delegated(at: number, id: string): Observation {
  const input = { command: `${CHECK.backgroundCommand} && echo ${FIRST.marker}` };
  const record = wireObject([
    ["type", "assistant"],
    ["parent_tool_use_id", "call-1"],
    ["message", { content: [{ type: "tool_use", id, name: "Bash", input }] }],
  ]);
  return seen(at, "desktopOut", record);
}

/** The agent's read of the later message, and the model step that answers it, run by `model`. */
function readAndAnswered(model: string): readonly Observation[] {
  const read = [
    ["step_index", STEP.read],
    ["type", "USER_INPUT"],
    ["content", LATER.marker],
  ] as const;
  const reply = [
    ["step_index", STEP.reply],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["model", model],
  ] as const;
  return [seen(AT.read, "transcript", wireObject(read)), seen(AT.pong, "transcript", wireObject(reply))];
}

/** What every one of the scenarios sees: the change taken, and the message after it answered by the model picked. */
const TAKEN: Parts = {
  opening: [offered(), sent(AT.first, FIRST)],
  firstRead: [readStep(AT.first, { message: FIRST, datedAt: AT.first })],
  firstEcho: [echoed(AT.first, FIRST)],
  laterEcho: [echoed(AT.read, LATER)],
  change: [asked(AT.change, MODEL), answered(AT.change, MODEL)],
  later: [sent(AT.later, LATER), ...given(AT.later, LATER)],
  model: readAndAnswered(RAN_PICKED),
  reply: [shown(AT.pong, "PONG")],
};

const MID_TURN: Parts = {
  ...TAKEN,
  command: [stepStarted(AT.started, COMMAND), stepEnded(AT.commandEnded, COMMAND)],
  finished: [
    taskFrame(AT.commandEnded, "task_notification", {
      status: "completed",
      summary: `Command output:\n${FIRST.marker}`,
    }),
  ],
  result: [desktopResult(AT.pong, { uuid: FIRST.uuid })],
};

/** The first message's result comes before the next message, so it stays before it where both have one time. */
const BACKGROUND: Parts = {
  started: [taskStarted(AT.started)],
  firstReply: [shown(AT.replied, FIRST.reply, BEFORE)],
  firstResult: [desktopResult(AT.replied, { uuid: FIRST.uuid })],
  ...TAKEN,
  result: [desktopResult(AT.pong, { uuid: LATER.uuid })],
  ended: [taskEnded(AT.ended, "completed")],
  spoken: [shown(AT.spoken, "It has finished.")],
};

/** The step that started `command` in the background. */
function launched(command: string): readonly Observation[] {
  return [stepStarted(AT.started, { index: STEP.command, command })];
}

const SUBAGENT: Parts = { ...BACKGROUND, delegated: [delegated(AT.look, "sub-1")] };

const STOPPED: Parts = {
  ...BACKGROUND,
  command: launched(CHECK.backgroundCommand),
  change: [
    asked(AT.change, MODEL),
    asked(AT.change, EFFORT),
    answered(AT.change, MODEL),
    answered(AT.change, EFFORT),
  ],
  look: [looked(AT.look, 1)],
  stop: [asked(AT.stop, STOP), answered(AT.stop, STOP)],
  gone: [looked(AT.gone, 0)],
  ended: [taskEnded(AT.stop, "stopped")],
  spoken: [],
  lookAgain: [looked(AT.afterPong, 0)],
};

type ChangeName = Extract<ScenarioName, `change${string}`>;

const WORKS: Readonly<Record<ChangeName, Parts>> = {
  changeMidTurn: MID_TURN,
  changeBackground: {
    ...BACKGROUND,
    command: launched(`${CHECK.backgroundCommand} && echo ${FIRST.marker}`),
  },
  changeSubagent: SUBAGENT,
  changeStopTask: STOPPED,
};
const NAMES: readonly ChangeName[] = [
  "changeMidTurn",
  "changeBackground",
  "changeSubagent",
  "changeStopTask",
];

/** The question of `name` asked of a run that works but for the parts in `broken`. */
function answerOf(name: ChangeName, broken: Parts = {}): QuestionResult {
  const timeline = Object.values({ ...WORKS[name], ...broken })
    .flat()
    .toSorted((one, other) => one.at - other.at);
  let change: SentChange = {
    model: PICKED,
    effort: undefined,
    modelRequest: MODEL,
    effortRequest: undefined,
  };
  let stopTask: SentRequest | undefined;
  if (name === "changeStopTask") {
    change = { ...change, effort: "high", effortRequest: EFFORT };
    stopTask = STOP;
  }
  const run = { ...NOTHING_SENT, name, first: FIRST, later: LATER, change, stopTask, endAt: AT.end };
  return answerQuestion(timeline, { check: CHECK, run });
}

function failuresOf(answer: QuestionResult): readonly (readonly [string, string | undefined])[] {
  return answer.measures
    .filter(({ verdict }) => verdict === "failed")
    .map(({ name, note }) => [name, note] as const);
}

export {
  AT,
  answered,
  answerOf,
  asked,
  BEFORE,
  COMMAND,
  delegated,
  EFFORT,
  echoed,
  FIRST,
  failuresOf,
  LATER,
  looked,
  MODEL,
  NAMES,
  PICKED,
  RAN_BEFORE,
  readAndAnswered,
  STEP,
  STOP,
  seen,
  shown,
  taskEnded,
  taskFrame,
  taskStarted,
};
