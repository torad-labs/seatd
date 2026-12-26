import { expect } from "bun:test";
import type { createSessionHarness } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, JsonRecord, WakeupWatcher } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { CarriedLaunches } from "./acp-session-deps.types.ts";

/*
 * Shared scene helpers for the adoption-failure regression tests (rollback and unsolicited self-turn cursor tests):
 * an adoption that waits, then fails or succeeds, the frames an adoption failure produces, and the loss of `agy`
 * mid-session.
 */

const NEON = "claude-antigravity--gem-4-neon";
const ARGON = "claude-antigravity--gem-4-argon";
const ADOPTION_BOOM = "agy's transcript could not be read";

function refusedWith(words: string): JsonRecord {
  return { response: { subtype: "error", error: expect.stringContaining(words) } };
}

/** The settings read while no `agy` runs: what the next one starts with, and why the last could not start. */
function settingsSaying(model: string, reason: string): JsonRecord {
  return {
    response: {
      subtype: "success",
      response: { applied: { model }, errors: [expect.stringContaining(reason)] },
    },
  };
}

/** No command outlived an earlier connection, which is known once `settled` is. */
function noCarriedLaunches(settled: () => Promise<void>): CarriedLaunches {
  return {
    settled,
    rows: () => [],
    rowOf: () => undefined,
    stateOf: () => Promise.resolve(undefined),
    async *statesOf(): AsyncGenerator<never> {
      // Nothing is held, so nothing is read.
    },
    stop: () => Promise.resolve(undefined),
    watch: () => undefined,
    list: (): void => undefined,
    listed: () => [],
    forget: () => true,
    whereIs: () => Promise.resolve("absent"),
    isCarriedName: () => false,
    wasCarriedName: () => false,
  };
}

/**
 * The session's deps, for one whose adoption number `nth` (from 1) of an opened `agy` waits for `held` and then fails,
 * as `agy`'s transcript cannot be read, unless `isTaken`. Every other one succeeds at once.
 */
function adoptingDeps(
  deps: AcpSessionDeps,
  options: {
    readonly nth?: number;
    readonly held?: Promise<void>;
    readonly isTaken?: boolean;
    /** The adoption has reached the point where it waits. */
    onReached?(): void;
  } = {},
): AcpSessionDeps {
  const nth = options.nth ?? 1;
  let adoptions = 0;
  let watches = 0;
  return {
    ...deps,
    carriedLaunches: noCarriedLaunches(async (): Promise<void> => {
      adoptions += 1;
      if (adoptions === nth) {
        options.onReached?.();
        await options.held;
      }
    }),
    wakeupWatch: {
      watch: (): WakeupWatcher => {
        watches += 1;
        const isUnreadable = watches === nth && options.isTaken !== true;
        return {
          resumeFromEnd: (): Promise<void> => {
            if (isUnreadable) {
              return Promise.reject(new Error(ADOPTION_BOOM));
            }
            return Promise.resolve();
          },
          pollNow: (): Promise<void> => Promise.resolve(),
          stop: (): void => undefined,
        };
      },
    },
  };
}

/** Ends `agy` and waits until the session tells Desktop it lost the connection. */
async function loseAgy(
  harness: ReturnType<typeof createSessionHarness>,
  agy: { closeIncoming(): void },
): Promise<void> {
  agy.closeIncoming();
  await waitUntil(
    () =>
      harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
    "the session telling Desktop it lost agy",
  );
}

export { ADOPTION_BOOM, ARGON, adoptingDeps, loseAgy, NEON, refusedWith, settingsSaying };
