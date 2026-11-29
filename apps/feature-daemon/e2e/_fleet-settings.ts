import type { AbsolutePath } from "#kernel/absolute-path.ts";

interface FleetSettings {
  readonly execPolicy: "any" | "profiles";
  readonly harnessProfiles: string;
  readonly transcriptHomeDir?: AbsolutePath;
  /** The test's confirm window, or the product's when it sets none. */
  readonly pasteConfirmWindowMs: number | undefined;
}

/** These legacy fleet scenarios request their safety policy and wake explicitly. */
export function fleetSettingsOf(options: {
  readonly execPolicy?: "any" | "profiles";
  readonly transcriptHomeDir?: AbsolutePath;
  readonly pasteConfirmWindowMs?: number;
}): FleetSettings {
  const settings = {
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
          recordsDir: `${options.transcriptHomeDir ?? "/home/tester"}/.claude/sessions`,
          projectsDir: `${options.transcriptHomeDir ?? "/home/tester"}/.claude/projects`,
        },
      },
    ]),
  };
  if (options.transcriptHomeDir === undefined) {
    return settings;
  }
  return { ...settings, transcriptHomeDir: options.transcriptHomeDir };
}
