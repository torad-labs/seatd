import { type AgyState, createAgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { readFileIdentity, watchDirectoryFile } from "../adapters/host-files/file-watch.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

function createTranslatorAgyState(home: string | undefined): AgyState {
  return createAgyState({
    home,
    resolvePath: realPathOf,
    statFile: readFileIdentity,
    watchFile: watchDirectoryFile,
  });
}

export { createTranslatorAgyState };
