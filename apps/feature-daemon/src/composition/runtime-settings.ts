import { envDenylistOf, execPolicyOf, isDenylistPatternCovered } from "@seatd/protocol/seatd-environment";
import { DEFAULT_ENV_DENYLIST, SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { SubmitLimits } from "#features/submit/submit.types.ts";
import { type Env, envValue } from "./daemon-environment.ts";
import { numberSettingOf } from "./setting-values.ts";

const DEFAULTS = {
  maxAttempts: 3,
  waitMs: 2000,
  pollMs: 5,
  pasteConfirmWindowMs: 180_000,
  modalHoldWindowMs: 20_000,
  inputWaitWindowMs: 60_000,
  draftWaitWindowMs: 20_000,
  scrollbackLines: 10_000,
};

const DEFAULT_NOTIFICATION_TIMEOUT_MS = 15_000;

/**
 * The most changes of activity the daemon keeps per seat before it drops the oldest: two hours of a change at every
 * 5-second sweep, so the last hour holds even when status and list readings see changes twice as often.
 */
export const DEFAULT_ACTIVITY_HISTORY_ENTRIES = 1440;

/** `SEATD_ACTIVITY_HISTORY_ENTRIES`, which raises or lowers that bound. */
export function activityHistorySettingsOf(env: Env): { readonly activityHistoryEntries: number } {
  return {
    activityHistoryEntries: numberSettingOf(env, {
      name: SEATD_VARIABLE.activityHistoryEntries.current,
      fallback: DEFAULT_ACTIVITY_HISTORY_ENTRIES,
    }),
  };
}

/** `HOME`: trust judges a seat-writable home by it, so the daemon needs it even under a named root. */
export function homeDirOf(env: Env): string {
  const homeDir = envValue(env, "HOME");
  if (homeDir === undefined) {
    throw new Error("HOME is not set; the daemon needs it to place its root and to judge a seat's home");
  }
  return homeDir;
}

/** `SEATD_EXEC_POLICY`, as the environment contract reads it; a value it refuses stops the daemon. */
export function executionPolicyOf(env: Env): "any" | "profiles" {
  const policy = execPolicyOf(env);
  if (!policy.ok) {
    throw new Error(policy.error);
  }
  return policy.value;
}

/** The denylist every spawn is given, as the environment contract reads it; a value it refuses stops the daemon. */
export function environmentDenylistOf(env: Env): readonly string[] {
  const denylist = envDenylistOf(env);
  if (!denylist.ok) {
    throw new Error(denylist.error);
  }
  return denylist.value;
}

/**
 * The defaults `denylist`, the one a spawn is given, no longer refuses whole: a custom `SEATD_ENV_DENYLIST`
 * replaces the defaults rather than extending them. It is judged by what its patterns refuse, never by how they
 * are spelled, so `["*"]` keeps all three, and a list of some `LD_` names drops `LD_*`.
 */
export function droppedEnvironmentDenylistDefaultsOf(
  denylist: readonly string[] | undefined,
): readonly string[] {
  const chosen = denylist ?? DEFAULT_ENV_DENYLIST;
  return DEFAULT_ENV_DENYLIST.filter((pattern) => !isDenylistPatternCovered(pattern, chosen));
}

export function deliverySettingsOf(env: Env): {
  readonly submitLimits: SubmitLimits;
  readonly notificationTimeoutMs: number;
  readonly pasteConfirmWindowMs: number;
  readonly modalHoldWindowMs: number;
  readonly inputWaitWindowMs: number;
  readonly draftWaitWindowMs: number;
  readonly scrollbackLines: number;
} {
  return {
    scrollbackLines: numberSettingOf(env, {
      name: SEATD_VARIABLE.scrollbackLines.current,
      fallback: DEFAULTS.scrollbackLines,
      minimum: 0,
    }),
    submitLimits: {
      maxAttempts: numberSettingOf(env, {
        name: SEATD_VARIABLE.submitMaxAttempts.current,
        fallback: DEFAULTS.maxAttempts,
      }),
      waitMs: numberSettingOf(env, { name: SEATD_VARIABLE.submitWaitMs.current, fallback: DEFAULTS.waitMs }),
      pollMs: numberSettingOf(env, { name: SEATD_VARIABLE.submitPollMs.current, fallback: DEFAULTS.pollMs }),
    },
    notificationTimeoutMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.watchdogTimeoutMs.current,
      fallback: DEFAULT_NOTIFICATION_TIMEOUT_MS,
      minimum: DEFAULT_NOTIFICATION_TIMEOUT_MS,
    }),
    pasteConfirmWindowMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.pasteConfirmWindowMs.current,
      fallback: DEFAULTS.pasteConfirmWindowMs,
    }),
    modalHoldWindowMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.dialogHoldWindowMs.current,
      fallback: DEFAULTS.modalHoldWindowMs,
    }),
    inputWaitWindowMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.inputWaitWindowMs.current,
      fallback: DEFAULTS.inputWaitWindowMs,
    }),
    draftWaitWindowMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.draftWaitWindowMs.current,
      fallback: DEFAULTS.draftWaitWindowMs,
    }),
  };
}
