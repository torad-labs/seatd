import type { SessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import type { AgentAnswer, AgyConnection, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The scene of the configuration tests (`acp-session-config-verdict.service.test.ts`,
 * `acp-session-switch-effort.service.test.ts`): an `agy` that answers each prompt with a line, refuses what a test
 * names in its own words, can hold its open and can end under a request, and a session that starts the `agy`s a test
 * gives it.
 */

/** Event-loop turns a queued control needs to reach the point where it waits, with nothing else for it to wait on. */
const SETTLE_TURNS = 20;

interface AgyScript {
  /** What this `agy` refuses, in its words; undefined for what it takes. */
  refuse?(method: string, params: JsonRecord): string | undefined;
  /** Why this `agy` opens without the effort asked for, in its words; undefined for one it takes. */
  refuseEffort?(effort: string): string | undefined;
  /** Its answer to the session's open waits for this. */
  readonly openHeld?: Promise<void>;
}

interface ScriptedAgy extends FakeAgy {
  /** From now on, this `agy` exits when it is next asked `method`, as one that exits under a request does. */
  endAt(method: string): void;
}

function isOpenMethod(method: string): boolean {
  return method === "open" || method === "reopen";
}

function scriptedAgy(script: AgyScript = {}): ScriptedAgy {
  let endsAt: string | undefined;
  const answerOf = (method: string, params: JsonRecord, self: FakeAgy): AgentAnswer => {
    if (method === endsAt) {
      self.closeIncoming();
      return { kind: "ended" };
    }
    const refusal = script.refuse?.(method, params);
    if (refusal !== undefined) {
      return { kind: "refused", message: refusal };
    }
    if (isOpenMethod(method)) {
      const effort = stringField(params, "effort");
      if (effort !== undefined) {
        const message = script.refuseEffort?.(effort);
        if (message !== undefined) {
          self.emit({ kind: "effort_refused", effort, message });
        }
      }
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(
        updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello." } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  };
  const fake = createFakeAgy((method, params, self): AgentAnswer | Promise<AgentAnswer> => {
    if (isOpenMethod(method) && script.openHeld !== undefined) {
      return script.openHeld.then(() => answerOf(method, params, self));
    }
    return answerOf(method, params, self);
  });
  return {
    ...fake,
    endAt: (method: string): void => {
      endsAt = method;
    },
  };
}

/** What starting `agy` gives: an `agy`, a start that fails with a reason, or one that throws. */
type AgyStart = FakeAgy | { readonly reason: string } | Error;

/** The session's deps, starting whatever `next` gives at each start. */
function startingWith(harness: SessionHarness, next: () => AgyStart): SessionHarness["deps"] {
  return {
    ...harness.deps,
    startAgy: (): { readonly connection: AgyConnection | undefined; readonly reason: string } => {
      const start = next();
      if (start instanceof Error) {
        throw start;
      }
      if ("reason" in start) {
        return { connection: undefined, reason: start.reason };
      }
      return { connection: start.connection, reason: "" };
    },
  };
}

/** The session's deps over the starts given, in order; the last one serves every later start. */
function startingInTurn(
  harness: SessionHarness,
  starts: readonly [AgyStart, ...AgyStart[]],
): SessionHarness["deps"] {
  let spawns = 0;
  return startingWith(harness, (): AgyStart => {
    const start = starts[Math.min(spawns, starts.length - 1)] ?? starts[0];
    spawns += 1;
    return start;
  });
}

/** Lets the session run until it waits on something only the test can give. */
async function letSessionRun(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Bun.sleep(0);
  }
}

/** Each model, or each effort, `agy` was asked for in turn: at an open, or while it ran. */
function askedOf(agy: FakeAgy, setting: "model" | "effort"): string[] {
  return agy.calls.map((call) => stringField(call.params, setting)).filter((value) => value !== undefined);
}

function userLine(uuid: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content: "Say hello" } };
}

function turnResults(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => line.type === "result");
}

export type { AgyStart, ScriptedAgy };
export { askedOf, letSessionRun, scriptedAgy, startingInTurn, startingWith, turnResults, userLine };
