import { changeCardOf } from "../acp/acp-change-card.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { CardChoice } from "./check-card.policy.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { desktopAnswerOf } from "./check-desktop-tools.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import type { Observation, ObservationSource, SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * The lines a run sees when the person changes the model while the agent has work running, for the scene of
 * `_check-change-scene.ts`: Desktop's side of the translator, the looks at the run's processes, and the card of a
 * change that waits, in the words of the translator's own card writer and answered by the check's own stand-in
 * Desktop.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
const BEFORE = "claude-antigravity--gem-4-carbon";
const PICKED = "claude-antigravity--gem-4-neon";
/** That model by the name the person's picker shows it under, which is what a card says of it. */
const PICKED_SHOWN = "Gemini Neon";
/** The model in force, by the name the picker shows. */
const BEFORE_LABEL = "Gem 4 Carbon";
const TASK = "task-1";
/** The time the session opens at. */
const OPENED_AT = 0;
/** Where each stands in the agent's transcript. */
const STEP = { command: 3, read: 5, reply: 6, again: 8 } as const;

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
  const models = [
    { value: BEFORE, displayName: "Gemini Carbon", supportedEffortLevels: ["low", "high"] },
    { value: PICKED, displayName: PICKED_SHOWN, supportedEffortLevels: ["low", "high"] },
  ];
  return seen(OPENED_AT, "desktopOut", {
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

/** A look at the run's processes that found `running` of them running `command`. */
function looked(at: number, running: number, command = CHECK.backgroundCommand): Observation {
  return seen(at, "processes", { command, running });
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
function readAndAnswered(
  at: { readonly read: number; readonly pong: number },
  model: string,
): readonly Observation[] {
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
  return [seen(at.read, "transcript", wireObject(read)), seen(at.pong, "transcript", wireObject(reply))];
}

/** The measures of the answer that failed, each by its name and its note. */
function failuresOf(answer: QuestionResult): readonly (readonly [string, string | undefined])[] {
  return answer.measures
    .filter(({ verdict }) => verdict === "failed")
    .map(({ name, note }) => [name, note] as const);
}

/** The names of the measures of the answer that failed. */
function namesOf(answer: QuestionResult): readonly string[] {
  return failuresOf(answer).map(([name]) => name);
}

function notesOf({ measures }: QuestionResult): readonly (string | undefined)[] {
  return measures.map(({ note }) => note);
}

/** A card of a change that waits: its request's id, and what the translator wrote it for. */
interface Card {
  readonly id: string;
  /** The changes that wait, as the person named them. */
  readonly changes: readonly string[];
  /** How many messages are held behind the change as it is written. */
  readonly held: number;
  /** The person chose to wait before it was written, so it is the card that stays. */
  readonly isWaiting: boolean;
}

/** The card as Desktop is sent it: the translator's own words, in the request Desktop asks a person with. */
function carded(at: number, card: Card): Observation {
  const { question, choices } = changeCardOf({
    changes: card.changes,
    model: BEFORE_LABEL,
    work: [CHECK.backgroundCommand],
    held: card.held,
    isWaiting: card.isWaiting,
  });
  const options = choices.map(({ label, description }) => ({ label, description }));
  const request = wireObject([
    ["subtype", "can_use_tool"],
    ["tool_name", "AskUserQuestion"],
    ["input", { questions: [{ question, header: "Change", options, multiSelect: false }] }],
  ]);
  const record = wireObject([
    ["type", "control_request"],
    ["request_id", card.id],
    ["request", request],
  ]);
  return seen(at, "desktopOut", record);
}

/** What the stand-in Desktop answers the card with, for a person of `choice`; nothing where they leave it open. */
function cardAnswered(at: number, card: Observation, choice?: CardChoice): readonly Observation[] {
  const answer = desktopAnswerOf([card], { record: card.record, choice });
  if (answer === undefined) {
    return [];
  }
  return [seen(at, "desktopIn", answer)];
}

/** The translator withdrawing the card. */
function withdrawn(at: number, id: string): Observation {
  const record = wireObject([
    ["type", "control_cancel_request"],
    ["request_id", id],
  ]);
  return seen(at, "desktopOut", record);
}

export {
  answered,
  asked,
  BEFORE,
  CHECK,
  cardAnswered,
  carded,
  delegated,
  echoed,
  FIRST,
  failuresOf,
  LATER,
  looked,
  namesOf,
  notesOf,
  offered,
  PICKED,
  PICKED_SHOWN,
  readAndAnswered,
  STEP,
  seen,
  sent,
  shown,
  taskEnded,
  taskFrame,
  taskStarted,
  withdrawn,
};
