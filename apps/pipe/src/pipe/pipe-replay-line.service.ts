import { addedFolderOfLine, withSyntheticRequestId } from "./pipe-control-replay.policy.ts";
import { payOnInitialize } from "./pipe-model-switch-clear.service.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import { boundReplayLineOf, folderBindingOf } from "./pipe-permission-replay.policy.ts";

/*
 * A control line a model switch replays to the next program: under a synthetic `request_id`, whose answer is absorbed
 * rather than shown to Desktop, and for a permissions write with only the folders still at the real place they were
 * granted for (`pipe-permission-replay.policy.ts`), bound when the write was kept. A folder Desktop added on its own
 * (`add_directory`) is held to the same: one that has moved since is not given again, and the log says so.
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

/** Binds the folder a line adds to the session as the line is kept for replay. */
function rememberAddedFolder(state: SwitchState, line: string): void {
  const folder = addedFolderOfLine(line);
  if (folder !== undefined) {
    state.addedPlaces.set(folder, state.deps.realPlaceOf?.(folder));
  }
}

/** Whether a line adds a folder that is not where it was when Desktop added it, or that cannot be known to be. */
function isAddedFolderMoved(state: SwitchState, line: string): boolean {
  const folder = addedFolderOfLine(line);
  if (folder === undefined) {
    return false;
  }
  const bound = state.addedPlaces.get(folder);
  return bound === undefined || bound !== state.deps.realPlaceOf?.(folder);
}

function prepareReplayLine(state: SwitchState, line: string): string | undefined {
  if (isAddedFolderMoved(state, line)) {
    state.deps.err(
      "seatd-pipe: a folder added to the session has moved since, so the next program is not given it",
    );
    return undefined;
  }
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

export { prepareReplayLine, rememberAddedFolder, rememberFolders };
