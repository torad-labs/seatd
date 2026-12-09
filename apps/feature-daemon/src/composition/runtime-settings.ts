import { isDenylistPatternCovered } from "#features/seats/spawn-env.policy.ts";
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

/** The loader variables no seat inherits unless `SEATD_ENV_DENYLIST` names its own list instead. */
const ENVIRONMENT_DENYLIST_DEFAULTS: readonly string[] = ["LD_*", "DYLD_*", "BASH_FUNC_*"];

/** Extra interpreter preload variables stripped when `SEATD_EXEC_POLICY=profiles` is active with default denylist. */
const PROFILE_INTERPRETER_DENYLIST: readonly string[] = [
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
];

/**
 * The most changes of activity the daemon keeps per seat before it drops the oldest: two hours of a change at every
 * 5-second sweep, so the last hour holds even when status and list readings see changes twice as often.
 */
export const DEFAULT_ACTIVITY_HISTORY_ENTRIES = 1440;

/** `SEATD_ACTIVITY_HISTORY_ENTRIES`, which raises or lowers that bound. */
export function activityHistorySettingsOf(env: Env): { readonly activityHistoryEntries: number } {
  return {
    activityHistoryEntries: numberSettingOf(env, {
      name: "SEATD_ACTIVITY_HISTORY_ENTRIES",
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

export function executionPolicyOf(env: Env): "any" | "profiles" {
  const value = envValue(env, "SEATD_EXEC_POLICY") ?? "any";
  if (value !== "any" && value !== "profiles") {
    throw new Error("SEATD_EXEC_POLICY must be any or profiles");
  }
  return value;
}

export function environmentDenylistOf(env: Env): readonly string[] {
  const raw = envValue(env, "SEATD_ENV_DENYLIST");
  if (raw === undefined) {
    if (executionPolicyOf(env) === "profiles") {
      return [...ENVIRONMENT_DENYLIST_DEFAULTS, ...PROFILE_INTERPRETER_DENYLIST];
    }
    return ENVIRONMENT_DENYLIST_DEFAULTS;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!(Array.isArray(parsed) && parsed.every((entry: unknown) => typeof entry === "string"))) {
    throw new Error("SEATD_ENV_DENYLIST must be a JSON array of variable names or prefix* patterns");
  }
  return parsed;
}

/**
 * The defaults `denylist`, the one a spawn is given, no longer refuses whole: a custom `SEATD_ENV_DENYLIST`
 * replaces the defaults rather than extending them. It is judged by what its patterns refuse, never by how they
 * are spelled, so `["*"]` keeps all three, and a list of some `LD_` names drops `LD_*`.
 */
export function droppedEnvironmentDenylistDefaultsOf(
  denylist: readonly string[] | undefined,
): readonly string[] {
  const chosen = denylist ?? ENVIRONMENT_DENYLIST_DEFAULTS;
  return ENVIRONMENT_DENYLIST_DEFAULTS.filter((pattern) => !isDenylistPatternCovered(pattern, chosen));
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
      name: "SEATD_SCROLLBACK_LINES",
      fallback: DEFAULTS.scrollbackLines,
      minimum: 0,
    }),
    submitLimits: {
      maxAttempts: numberSettingOf(env, {
        name: "SEATD_SUBMIT_MAX_ATTEMPTS",
        fallback: DEFAULTS.maxAttempts,
      }),
      waitMs: numberSettingOf(env, { name: "SEATD_SUBMIT_WAIT_MS", fallback: DEFAULTS.waitMs }),
      pollMs: numberSettingOf(env, { name: "SEATD_SUBMIT_POLL_MS", fallback: DEFAULTS.pollMs }),
    },
    notificationTimeoutMs: numberSettingOf(env, {
      name: "SEATD_WATCHDOG_TIMEOUT_MS",
      fallback: DEFAULT_NOTIFICATION_TIMEOUT_MS,
      minimum: DEFAULT_NOTIFICATION_TIMEOUT_MS,
    }),
    pasteConfirmWindowMs: numberSettingOf(env, {
      name: "SEATD_PASTE_CONFIRM_WINDOW_MS",
      fallback: DEFAULTS.pasteConfirmWindowMs,
    }),
    modalHoldWindowMs: numberSettingOf(env, {
      name: "SEATD_DIALOG_HOLD_WINDOW_MS",
      fallback: DEFAULTS.modalHoldWindowMs,
    }),
    inputWaitWindowMs: numberSettingOf(env, {
      name: "SEATD_INPUT_WAIT_WINDOW_MS",
      fallback: DEFAULTS.inputWaitWindowMs,
    }),
    draftWaitWindowMs: numberSettingOf(env, {
      name: "SEATD_DRAFT_WAIT_WINDOW_MS",
      fallback: DEFAULTS.draftWaitWindowMs,
    }),
  };
}
