import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { readTextSync } from "../../adapters/host-files/check-files.adapter.ts";
import { defaultTerminal, type TerminalProfile, terminalProfile } from "./agy-terminal-profile.policy.ts";

async function loadTerminalProfile(
  log: (message: string) => void,
  rootFlag?: string,
): Promise<TerminalProfile> {
  const root = await resolveRuntimeRoot({ rootFlag, env: Bun.env });
  if (!root.ok) {
    return defaultTerminal;
  }
  const source = readTextSync(pathInRoot(root.value, ROOT_FILE.harnessProfiles));
  if (source === undefined) {
    return defaultTerminal;
  }
  try {
    return terminalProfile(JSON.parse(source), log);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    log("Invalid native terminal profile. Using built-in controls.");
    return defaultTerminal;
  }
}

export { loadTerminalProfile };
