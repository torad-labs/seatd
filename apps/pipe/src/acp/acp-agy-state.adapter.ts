import type { AgyReadMode } from "../adapters/agy-state/agy-paths.policy.ts";
import { type AgyState, createAgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { readFileIdentity, watchDirectoryFile } from "../adapters/host-files/file-watch.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

function createTranslatorAgyState(home: string | undefined, mode: AgyReadMode): AgyState {
  return createAgyState({
    home,
    mode,
    resolvePath: realPathOf,
    statFile: readFileIdentity,
    watchFile: watchDirectoryFile,
  });
}

export { createTranslatorAgyState };
