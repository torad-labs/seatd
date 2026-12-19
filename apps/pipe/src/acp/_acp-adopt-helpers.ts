import { expect } from "bun:test";
import { createFakeAgy, type createSessionHarness, ROSTER_RESULT, updateEnvelope } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Shared scene helpers for the adoption-failure regression tests (rollback and unsolicited self-turn cursor
 * tests): a held-then-failing or held-then-succeeding `agy`, the frames an adoption failure produces, and the
 * loss of `agy` mid-session.
 */

const NEON = "claude-antigravity--gem-4-neon";
const ARGON = "claude-antigravity--gem-4-argon";
const RESYNC_BOOM = "mode resync transport failed";

function refusedWith(words: string): JsonRecord {
  return { response: { subtype: "error", error: expect.stringContaining(words) } };
}

/** An `agy` that holds its open and throws `RESYNC_BOOM` on `session/set_mode` (`plan`). */
function throwingOnPlanAgy(
  openHeld: Promise<void>,
  options?: {
    readonly closeError?: Error;
    readonly resyncHeld?: Promise<void>;
    /** Emits an unsolicited agent message chunk while the mode resync is held. */
    readonly unsolicited?: string;
  },
): ReturnType<typeof createFakeAgy> {
  const raw = createFakeAgy(async (method, params, self): Promise<AcpAnswer> => {
    if (method === "session/new" || method === "session/resume") {
      await openHeld;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "plan") {
      if (options?.unsolicited !== undefined) {
        self.emit(
          updateEnvelope({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: options.unsolicited },
          }),
        );
      }
      await options?.resyncHeld;
      throw new Error(RESYNC_BOOM);
    }
    return { kind: "result", result: {} };
  });
  if (options?.closeError === undefined) {
    return raw;
  }
  const { closeError } = options;
  return {
    ...raw,
    connection: {
      ...raw.connection,
      close: (): void => {
        raw.connection.close();
        throw closeError;
      },
    },
  };
}

/** An `agy` whose held `set_mode plan` completes successfully after emitting `unsolicited`. */
function succeedingOnPlanAgy(
  openHeld: Promise<void>,
  unsolicited: string | undefined,
  resyncHeld: Promise<void>,
): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method, params, self): Promise<AcpAnswer> => {
    if (method === "session/new" || method === "session/resume") {
      await openHeld;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "plan") {
      if (unsolicited !== undefined) {
        self.emit(
          updateEnvelope({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: unsolicited },
          }),
        );
      }
      await resyncHeld;
      return { kind: "result", result: {} };
    }
    return { kind: "result", result: {} };
  });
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

export { ARGON, loseAgy, NEON, RESYNC_BOOM, refusedWith, succeedingOnPlanAgy, throwingOnPlanAgy };
