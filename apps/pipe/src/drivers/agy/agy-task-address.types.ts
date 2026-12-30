import type { AgyHookRun } from "./agy-pipe.types.ts";

interface Row {
  readonly root: string;
  readonly task: string;
  readonly call: string;
  readonly category: "command" | "agent";
}
interface Termination {
  readonly requests: Set<string>;
  readonly root: string;
  readonly timer: ReturnType<typeof setTimeout>;
  hasAnswered: boolean;
}
interface Address {
  readonly run: AgyHookRun;
}

export type { Address, Row, Termination };
