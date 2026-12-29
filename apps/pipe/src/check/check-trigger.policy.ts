import type { AgentCheck } from "./check-data.types.ts";
import { isFullCheck, isSameBuild, isSameFile } from "./check-record.policy.ts";
import type { BuildMark, CheckRecord, CheckTrigger, FileMark } from "./check-record.types.ts";

/*
 * When a check runs by itself. Each moment has its own switch in the agent check's data (`onInstall`,
 * `onAgentChange`), both off unless a profile explicitly enables them.
 *
 * - Install (`seatd-pipe --check --trigger install`, which an installer runs after putting a build in place): each
 *   check whose agent, as installed now, has no record on this build yet.
 * - Agent change (a translator starting for a session): only when the agent was checked before and its file has
 *   changed since the latest record, and no run was already started for the file it is now. A root with no record
 *   is left to the install trigger and to the person, so a session never starts a first check of its own.
 *
 * Only a run of every question counts as a check here: one asked for some questions by name (`--only`) leaves the
 * build as unchecked as it was.
 */

/** Whether a check is due at a trigger, and if not, why not, in words the person reads; `why` is empty when due. */
interface Due {
  readonly isDue: boolean;
  readonly why: string;
}

function dueUnless(why: string | undefined): Due {
  return { isDue: why === undefined, why: why ?? "" };
}

function dueAtInstall(
  check: AgentCheck,
  input: {
    readonly records: readonly CheckRecord[];
    readonly build: BuildMark;
    readonly agentFile: FileMark;
  },
): Due {
  if (!check.isOnInstall) {
    return dueUnless("onInstall is off in its profile");
  }
  const isChecked = input.records.some(
    (record) => isSameBuild(record.build, input.build) && isSameFile(record.agent.file, input.agentFile),
  );
  if (isChecked) {
    return dueUnless("this build was already checked with this agent");
  }
  return dueUnless(undefined);
}

function dueAtAgentChange(
  check: AgentCheck,
  input: {
    readonly records: readonly CheckRecord[];
    readonly attempted: FileMark | undefined;
    readonly agentFile: FileMark;
  },
): Due {
  if (!check.isOnAgentChange) {
    return dueUnless("onAgentChange is off in its profile");
  }
  const latest = input.records.at(-1);
  if (latest === undefined) {
    return dueUnless("it was never checked here, which is the install's or the person's to start");
  }
  if (isSameFile(latest.agent.file, input.agentFile)) {
    return dueUnless("the agent has not changed since its latest check");
  }
  if (input.attempted !== undefined && isSameFile(input.attempted, input.agentFile)) {
    return dueUnless("a check of this agent was already started");
  }
  return dueUnless(undefined);
}

/** Whether `check` is due at `trigger`; a person's own command always is. */
function dueAt(
  trigger: CheckTrigger,
  input: {
    readonly check: AgentCheck;
    readonly records: readonly CheckRecord[];
    readonly attempted: FileMark | undefined;
    readonly build: BuildMark;
    readonly agentFile: FileMark;
  },
): Due {
  const checked = { ...input, records: input.records.filter(isFullCheck) };
  switch (trigger) {
    case "install":
      return dueAtInstall(input.check, checked);
    case "agentChange":
      return dueAtAgentChange(input.check, checked);
    default:
      return dueUnless(undefined);
  }
}

export type { Due };
export { dueAt };
