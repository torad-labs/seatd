import type { PipeOptions } from "../pipe/pipe-options.policy.ts";

/** How a program its starter runs for itself is started: with exactly the environment it was given. */
interface SeatlessStart {
  /** Whether the launcher's input is relayed to the program. Otherwise it has none, as from `/dev/null`. */
  readonly hasInput: boolean;
  /** Whether descriptor 3, which the launcher was given, is the program's. */
  readonly hasChannel: boolean;
  /** Whether what the program leaves running may still write. Otherwise its outputs are given up on as any other's. */
  readonly isReadToEnd: boolean;
}

/** What a seatless launch asks of its child stream; none for a launch of any other kind. */
function seatlessOf(asked: PipeOptions): SeatlessStart | undefined {
  if (asked.isSeatless !== true) {
    return undefined;
  }
  return {
    hasInput: asked.hasNoInput !== true,
    hasChannel: asked.hasChannel === true,
    isReadToEnd: asked.endWith === undefined,
  };
}

export type { SeatlessStart };
export { seatlessOf };
