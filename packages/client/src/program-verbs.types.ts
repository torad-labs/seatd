import type { WorkflowProgramClient } from "./workflow-client.types.ts";

export interface ProgramVerbs {
  readonly runProgram: WorkflowProgramClient["run"];
  readonly listPrograms: WorkflowProgramClient["list"];
  readonly inspectProgram: WorkflowProgramClient["inspect"];
  readonly stopProgram: WorkflowProgramClient["cancel"];
  readonly replayProgram: WorkflowProgramClient["replay"];
  readonly programMenu: WorkflowProgramClient["menu"];
  readonly chooseProgram: WorkflowProgramClient["select"];
  readonly programEvents: WorkflowProgramClient["deltas"];
  readonly ackProgramEvents: WorkflowProgramClient["ack"];
  readonly programs: WorkflowProgramClient;
}

export interface SubscribeOptions {
  readonly isExitDetailed?: boolean;
  /**
   * Behind `silent-for`: the stream also carries `silent` once the seat printed nothing for this many
   * milliseconds, and `resumed` when it prints again. Refused `BACKEND_DENIED` by a daemon without it.
   */
  readonly silentForMs?: number;
  readonly shouldWatchActivity?: boolean;
}
