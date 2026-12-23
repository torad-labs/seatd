import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { TrackedTaskMeta } from "./acp-task.types.ts";
import type {
  ControlOwner,
  LifecycleEvent,
  LifecycleKind,
  LifecyclePhase,
  ScheduleKind,
  TaskLifecycle,
} from "./acp-task-lifecycle.types.ts";

/*
 * The rules of an invocation's record (`acp-task-lifecycle.types.ts`): where each event takes it, what an invocation
 * is by its call's own fields, and whether a task name may be tied to it. Nothing here reads a title, a description
 * or the order calls came in. A name that cannot be tied to exactly one invocation is refused, and changes nothing.
 */

const SCHEDULE_TOOL_NAME = "schedule";

/**
 * Where each event takes an invocation. Work `agy` released is no part of a turn, so an interrupt leaves it as it is;
 * an invocation that ended stays ended, whatever is said of it after.
 */
const TRANSITIONS: Readonly<Record<LifecyclePhase, Readonly<Record<LifecycleEvent, LifecyclePhase>>>> = {
  foreground: { released: "released", interrupted: "unconfirmed", ended: "ended" },
  released: { released: "released", interrupted: "released", ended: "ended" },
  unconfirmed: { released: "released", interrupted: "unconfirmed", ended: "ended" },
  ended: { released: "ended", interrupted: "ended", ended: "ended" },
};

function nextPhaseOf(phase: LifecyclePhase, event: LifecycleEvent): LifecyclePhase {
  return TRANSITIONS[phase][event];
}

/** What the call is, by its own name and the task its card carries; never by what its title says. */
function kindOfCall(
  call: { readonly name: string | undefined },
  trackedTask: TrackedTaskMeta | undefined,
): LifecycleKind {
  if (call.name === SCHEDULE_TOOL_NAME) {
    return "schedule";
  }
  if (trackedTask?.taskType === "local_agent") {
    return "subagent";
  }
  if (trackedTask?.taskType === "local_bash") {
    return "command";
  }
  if (trackedTask?.taskType === "local_workflow") {
    return "workflow";
  }
  return "tool";
}

/** Which schedule a `schedule` call's own arguments make: one with a cron expression recurs, any other fires once. */
function scheduleKindOfCall(update: JsonRecord): ScheduleKind | undefined {
  if (stringField(update, "name") !== SCHEDULE_TOOL_NAME) {
    return undefined;
  }
  const cron = stringField(recordField(update, "rawInput"), "CronExpression")?.trim() ?? "";
  if (cron.length > 0) {
    return "cron";
  }
  return "timer";
}

/** Who holds what can stop an invocation of each kind, as `agy` made it. */
const OWNERS: Readonly<Record<LifecycleKind, ControlOwner>> = {
  command: "launch",
  subagent: "subagent",
  workflow: "none",
  schedule: "native_schedule",
  tool: "none",
};

function ownerOfKind(kind: LifecycleKind): ControlOwner {
  return OWNERS[kind];
}

/**
 * The id Desktop knows an invocation's call by. The first use of a call id keeps it; a later use gets an id of its
 * own, so one conversation never holds two calls of one id, which no model could be given back.
 */
function faceIdOf(
  call: { readonly callId: string; readonly sequence: number },
  isTaken: (id: string) => boolean,
): string {
  if (call.sequence === 1 && !isTaken(call.callId)) {
    return call.callId;
  }
  let suffix = call.sequence;
  let faceId = `${call.callId}_r${suffix}`;
  while (isTaken(faceId)) {
    suffix += 1;
    faceId = `${call.callId}_r${suffix}`;
  }
  return faceId;
}

/** What is known when a task name is to be tied to an invocation. */
interface AliasClaim {
  /** The invocation the name was given for: the call whose own result named it, or the call it is said to be of. */
  readonly claimant: TaskLifecycle;
  /** The invocation already known by the name, when one is. */
  readonly holder: TaskLifecycle | undefined;
  /** The call the connection's witness recorded the name for; nothing when it recorded none, or was not asked. */
  readonly witnessed: string | "ambiguous" | undefined;
  /**
   * The invocation that holds the launch the witness recorded the name with, while it has not ended. A call id may
   * have been used again since the name was recorded, so the id alone does not say which use the name is of.
   */
  readonly launchHolder?: TaskLifecycle | undefined;
  /**
   * The claim is not the call's own word, no launch was recorded for the name, and `agy`'s words for the task call
   * it a schedule: a call that is no schedule is then contradicted by the only thing that says what the task is.
   */
  readonly isSaidSchedule?: boolean | undefined;
}

type AliasRefusal =
  | "not_a_launch"
  | "has_another_alias"
  | "held_by_another"
  | "witnessed_for_another"
  | "said_to_be_a_schedule"
  | "already_ended";

type AliasVerdict =
  /** The name becomes the invocation's. */
  | { readonly kind: "bind" }
  /** The name is a task's that no call was tied to; this invocation takes that task as its own. */
  | { readonly kind: "adopt" }
  /** The invocation already has the name. */
  | { readonly kind: "known" }
  /** The name is not tied to the invocation, and nothing changes. */
  | { readonly kind: "refuse"; readonly reason: AliasRefusal };

const LEAVES_A_TASK: ReadonlySet<LifecycleKind> = new Set(["command", "workflow", "schedule"]);

/**
 * Whether a task name may be tied to an invocation. Only a command, a workflow run or a schedule leaves a task; an invocation has one
 * task name; a name is one invocation's; a name the witness recorded for another call, or for another use of this
 * call's id that still holds the launch recorded with it, is not this one's; and a call chosen for a task with
 * nothing exact behind the choice is not its call when `agy` calls the task another thing.
 */
function aliasVerdictOf(claim: AliasClaim): AliasVerdict {
  const { claimant, holder, witnessed } = claim;
  if (holder === claimant) {
    return { kind: "known" };
  }
  if (!LEAVES_A_TASK.has(claimant.kind)) {
    return { kind: "refuse", reason: "not_a_launch" };
  }
  if (claimant.alias !== undefined) {
    return { kind: "refuse", reason: "has_another_alias" };
  }
  if (claimant.phase === "ended") {
    return { kind: "refuse", reason: "already_ended" };
  }
  if (witnessed !== undefined && witnessed !== "ambiguous" && witnessed !== claimant.callId) {
    return { kind: "refuse", reason: "witnessed_for_another" };
  }
  const { launchHolder } = claim;
  if (launchHolder !== undefined && launchHolder !== claimant && launchHolder !== holder) {
    return { kind: "refuse", reason: "witnessed_for_another" };
  }
  if (claim.isSaidSchedule === true && claimant.kind !== "schedule") {
    return { kind: "refuse", reason: "said_to_be_a_schedule" };
  }
  if (holder === undefined) {
    return { kind: "bind" };
  }
  if (holder.phase === "ended") {
    return { kind: "refuse", reason: "already_ended" };
  }
  if (holder.hasCall) {
    return { kind: "refuse", reason: "held_by_another" };
  }
  return { kind: "adopt" };
}

/**
 * One line that says what was decided of an invocation, by ids alone: the Desktop request that asked (none for what
 * `agy` did), the connection, the invocation, who owns its control, and the outcome. No prompt, command line or
 * message text is in it.
 */
function lifecycleLineOf(entry: {
  readonly requestId?: string | undefined;
  /** The connection's own number; none when the connection gives none. */
  readonly generation: string | undefined;
  readonly record: TaskLifecycle | undefined;
  readonly outcome: string;
}): string {
  const { record } = entry;
  let task = "-";
  if (record !== undefined) {
    task = `${record.callId}#${record.sequence}`;
  }
  return (
    `seatd-pipe: task-lifecycle request=${entry.requestId ?? "-"} generation=${entry.generation ?? "unknown"} ` +
    `task=${task} ` +
    `kind=${record?.kind ?? "-"} owner=${record?.owner ?? "-"} outcome=${entry.outcome}`
  );
}

export type { AliasClaim, AliasRefusal, AliasVerdict };
export {
  aliasVerdictOf,
  faceIdOf,
  kindOfCall,
  lifecycleLineOf,
  nextPhaseOf,
  ownerOfKind,
  scheduleKindOfCall,
};
