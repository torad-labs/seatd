import type { AbsolutePath } from "#kernel/absolute-path.ts";

interface FleetSettings {
  readonly execPolicy: "any" | "profiles";
  readonly harnessProfiles: string;
  readonly transcriptHomeDir: AbsolutePath;
  /** The test's confirm window, or the product's when it sets none. */
  readonly pasteConfirmWindowMs: number | undefined;
}

/**
 * These legacy fleet scenarios request their safety policy and wake explicitly. The home is the one the scene's
 * root gives its seats, as the test named it or as `testHomeOf` places it: the profile's transcript folders and the
 * seats' `HOME` are the same place.
 */
export function fleetSettingsOf(options: {
  readonly execPolicy?: "any" | "profiles";
  readonly transcriptHomeDir: AbsolutePath;
  readonly pasteConfirmWindowMs?: number;
}): FleetSettings {
  return {
    transcriptHomeDir: options.transcriptHomeDir,
    execPolicy: options.execPolicy ?? "profiles",
    pasteConfirmWindowMs: options.pasteConfirmWindowMs,
    harnessProfiles: JSON.stringify([
      {
        provider: "claude",
        wakeText: "seat lifecycle wake — reply ok",
        // The scripted seats these scenarios run draw a bare input line and no input box, so their profile
        // names none: the closed loop reads their whole frame, and no paste waits for a box they never draw.
        inputBox: null,
        // Simulated PTYs have no kernel environment; this fixture has one fixed transcript home.
        transcripts: {
          format: "processRecords",
          recordsDir: `${options.transcriptHomeDir}/.claude/sessions`,
          projectsDir: `${options.transcriptHomeDir}/.claude/projects`,
        },
      },
    ]),
  };
}
