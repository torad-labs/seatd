import type { ProgramClient } from "./program-client.types.ts";

export interface ProgramVerbs {
  readonly runProgram: ProgramClient["run"];
  readonly listPrograms: ProgramClient["list"];
  readonly inspectProgram: ProgramClient["inspect"];
  readonly stopProgram: ProgramClient["cancel"];
  readonly replayProgram: ProgramClient["replay"];
  readonly programMenu: ProgramClient["menu"];
  readonly chooseProgram: ProgramClient["select"];
  readonly programEvents: ProgramClient["deltas"];
  readonly ackProgramEvents: ProgramClient["ack"];
  readonly programs: ProgramClient;
}

export interface SubscribeOptions {
  readonly isExitDetailed?: boolean;
  /**
   * Behind `silent-for`: the stream also carries `silent` once the seat printed nothing for this many
   * milliseconds, and `resumed` when it prints again. Refused `BACKEND_DENIED` by a daemon without it.
   */
  readonly silentForMs?: number;
  readonly shouldWatchActivity?: boolean;
  /**
   * Behind `subscribe-filter`: narrows the single-seat stream at the daemon socket boundary to these event kinds
   * (omitting high-rate `"output"` frames when not listed). Refused `BACKEND_DENIED` by a daemon without it.
   */
  readonly events?: readonly string[];
}
