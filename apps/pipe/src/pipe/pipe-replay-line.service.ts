import { withSyntheticRequestId } from "./pipe-control-replay.policy.ts";
import { payOnInitialize } from "./pipe-model-switch-clear.service.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import { boundReplayLineOf, folderBindingOf } from "./pipe-permission-replay.policy.ts";

/*
 * A control line a model switch replays to the next program: under a synthetic `request_id`, whose answer is absorbed
 * rather than shown to Desktop, and for a permissions write with only the folders still at the real place they were
 * granted for (`pipe-permission-replay.policy.ts`), bound when the write was kept.
 */

const SYNTHETIC_REPLAY_PREFIX = "seatd-pipe-replay-";

/** Binds the folders of a permissions write as it is kept for replay; any other line leaves the binding as it was. */
function rememberFolders(state: SwitchState, line: string): void {
  const launch = {
    args: state.initial.plainArgs,
    home: state.deps.env.HOME,
    bound: state.folderBinding?.launchPlaces,
  };
  state.folderBinding = folderBindingOf(line, launch, state.deps.realPlaceOf) ?? state.folderBinding;
}

function prepareReplayLine(state: SwitchState, line: string): string {
  const syntheticId = `${SYNTHETIC_REPLAY_PREFIX}${crypto.randomUUID()}`;
  const context = { home: state.deps.env.HOME, realPlaceOf: state.deps.realPlaceOf };
  const bound = boundReplayLineOf(line, state.folderBinding, context);
  const rewritten = withSyntheticRequestId(bound, syntheticId);
  if (rewritten === undefined) {
    return bound;
  }
  state.stdoutRelay?.absorbResponse(syntheticId, payOnInitialize(state, line));
  return rewritten;
}

export { prepareReplayLine, rememberFolders };
