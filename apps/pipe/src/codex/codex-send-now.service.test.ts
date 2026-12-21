import { expect, test } from "bun:test";
import { findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import { holdOf, type Phase } from "./_codex-send-now-phases.ts";
import {
  DEFAULT_EDGES,
  finishEveryTurn,
  firstMessageRunning,
  HANDOFF,
  interruptedTurns,
  openWorld,
  RENAME,
  renameLine,
  resultsOf,
  sendNowLine,
  turnIdOf,
  userLine,
} from "./_codex-send-now-world.ts";

/*
 * Send now on a Codex session, as the person sees it: what Desktop is answered, which turn is stopped, and the order in
 * which Codex is given the person's messages and serves their requests. Each row is one phase the session can be in
 * when Send now arrives and one place the named message can have, every pair a person can reach
 * (`codex-send-now.policy.ts` decides every pair). A message cannot be `running` while none is being given to Codex,
 * nor wait in a session that is idle with nothing waiting, so those pairs have no row.
 */

type Position =
  | "running"
  | "next"
  | "behind-messages"
  | "behind-requests"
  | "behind-request-and-message"
  | "unknown";

/**
 * The lines that put the named message in its place, the message Send now names, and what Codex is given after the
 * phase's own when Send now is applied: the named message goes ahead of the messages before it, never ahead of a
 * request asked before it.
 */
interface Placement {
  readonly lines: readonly JsonRecord[];
  readonly named: string;
  readonly givenAfter: readonly string[];
}

const PLACEMENTS: readonly (readonly [Position, Placement])[] = [
  ["running", { lines: [], named: "u-1", givenAfter: [] }],
  ["next", { lines: [userLine("u-2")], named: "u-2", givenAfter: ["u-2"] }],
  [
    "behind-messages",
    { lines: [userLine("u-2"), userLine("u-3")], named: "u-3", givenAfter: ["u-3", "u-2"] },
  ],
  [
    "behind-requests",
    { lines: [renameLine("rename-1"), userLine("u-2")], named: "u-2", givenAfter: [RENAME, "u-2"] },
  ],
  [
    "behind-request-and-message",
    {
      lines: [userLine("u-2"), renameLine("rename-1"), userLine("u-3"), userLine("u-4")],
      named: "u-4",
      // Answered too_late, it keeps its place: nothing is moved part of the way.
      givenAfter: ["u-2", RENAME, "u-3", "u-4"],
    },
  ],
  ["unknown", { lines: [], named: "u-none", givenAfter: [] }],
];

/** Desktop's answer, and whether the message being given to Codex (`u-1`) is stopped for the one sent now. */
type Outcome = readonly ["applied" | "too_late", "stops u-1" | "stops nothing"];

const APPLIED: Outcome = ["applied", "stops nothing"];
const APPLIED_STOPPING: Outcome = ["applied", "stops u-1"];
const TOO_LATE: Outcome = ["too_late", "stops nothing"];

const ROWS: readonly (readonly [Phase, Position, Outcome])[] = [
  ["not-initialized", "next", APPLIED],
  ["not-initialized", "behind-messages", APPLIED],
  ["not-initialized", "behind-requests", APPLIED],
  ["not-initialized", "behind-request-and-message", TOO_LATE],
  ["not-initialized", "unknown", TOO_LATE],

  ["codex-starting", "running", TOO_LATE],
  ["codex-starting", "next", APPLIED_STOPPING],
  ["codex-starting", "behind-messages", APPLIED_STOPPING],
  ["codex-starting", "behind-requests", APPLIED_STOPPING],
  ["codex-starting", "behind-request-and-message", TOO_LATE],
  ["codex-starting", "unknown", TOO_LATE],

  ["handoff-running", "running", TOO_LATE],
  ["handoff-running", "next", APPLIED_STOPPING],
  ["handoff-running", "behind-messages", APPLIED_STOPPING],
  ["handoff-running", "behind-requests", APPLIED_STOPPING],
  ["handoff-running", "behind-request-and-message", TOO_LATE],
  ["handoff-running", "unknown", TOO_LATE],

  ["before-turn", "running", TOO_LATE],
  ["before-turn", "next", APPLIED_STOPPING],
  ["before-turn", "behind-messages", APPLIED_STOPPING],
  ["before-turn", "behind-requests", APPLIED_STOPPING],
  ["before-turn", "behind-request-and-message", TOO_LATE],
  ["before-turn", "unknown", TOO_LATE],

  ["user-turn-running", "running", TOO_LATE],
  ["user-turn-running", "next", APPLIED_STOPPING],
  ["user-turn-running", "behind-messages", APPLIED_STOPPING],
  ["user-turn-running", "behind-requests", APPLIED_STOPPING],
  ["user-turn-running", "behind-request-and-message", TOO_LATE],
  ["user-turn-running", "unknown", TOO_LATE],

  ["after-turn", "running", TOO_LATE],
  ["after-turn", "next", APPLIED],
  ["after-turn", "behind-messages", APPLIED],
  ["after-turn", "behind-requests", APPLIED],
  ["after-turn", "behind-request-and-message", TOO_LATE],
  ["after-turn", "unknown", TOO_LATE],

  ["idle-with-queue", "next", APPLIED],
  ["idle-with-queue", "behind-messages", APPLIED],
  ["idle-with-queue", "behind-requests", APPLIED],
  ["idle-with-queue", "behind-request-and-message", TOO_LATE],
  ["idle-with-queue", "unknown", TOO_LATE],

  ["idle-empty", "unknown", TOO_LATE],
];

function placementOf(position: Position): Placement {
  const placement = PLACEMENTS.find(([name]) => name === position)?.[1];
  if (placement === undefined) {
    throw new Error(`no way to place a message ${position}`);
  }
  return placement;
}

function stoppedOf([, stops]: Outcome): "u-1" | undefined {
  if (stops === "stops u-1") {
    return "u-1";
  }
  return undefined;
}

/** How each message's turn ends for the person: cancelled when the session stopped it, otherwise finished. */
function stopReasonsOf(expected: readonly string[], stopped: string | undefined): readonly string[] {
  return expected
    .filter((given) => given !== RENAME && given !== HANDOFF)
    .map((given) => {
      if (given === stopped) {
        return "cancelled";
      }
      return "end_turn";
    });
}

for (const [phase, position, outcome] of ROWS) {
  test(`Send now in ${phase} on a message ${position}: answered ${outcome[0]}, ${outcome[1]}`, async () => {
    const hold = holdOf(phase);
    const placement = placementOf(position);
    const expected = [...hold.before, ...placement.givenAfter];
    const stopped = stoppedOf(outcome);
    const world = openWorld(hold.edges);
    await hold.reach(world);
    for (const line of placement.lines) {
      world.stdin.push(line);
    }
    world.stdin.push(sendNowLine("send-now", placement.named));
    await waitUntil(() => findControlReply(world.emitted, "send-now") !== undefined, "Send now answered");
    const reply = recordField(findControlReply(world.emitted, "send-now"), "response");
    // Nothing is stopped while a message is being prepared: never the silent handoff, never a turn not yet started.
    const stoppedEarly = interruptedTurns(world);

    hold.release(world);
    await finishEveryTurn(world, expected, stopped);
    world.stdin.end();
    await world.running;

    expect(recordField(reply, "response")).toEqual({ outcome: outcome[0] });
    expect(world.given).toEqual(expected);
    const stoppedTurns = stoppedEarly.filter((turnId) => turnId !== turnIdOf(expected, "u-1"));
    expect(stoppedTurns).toEqual([]);
    expect(interruptedTurns(world)).toEqual(
      expected.filter((given) => given === stopped).map((given) => turnIdOf(expected, given)),
    );
    const results = resultsOf(world);
    expect(results.map((frame) => frame.stop_reason)).toEqual([...stopReasonsOf(expected, stopped)]);
    expect(results.map((frame) => frame.is_error)).toEqual(
      results.map((frame) => frame.stop_reason === "cancelled"),
    );
  });
}

test("a message sent at priority now while Codex works stops the turn, but still waits for a rename asked before it", async () => {
  const world = openWorld(DEFAULT_EDGES);
  await firstMessageRunning(world);
  world.stdin.push(renameLine("rename-1"));
  world.stdin.push({ ...userLine("u-2"), priority: "now" });
  await finishEveryTurn(world, ["u-1", RENAME, "u-2"], "u-1");
  world.stdin.end();
  await world.running;

  expect(world.given).toEqual(["u-1", RENAME, "u-2"]);
  expect(interruptedTurns(world)).toEqual(["turn-1"]);
  expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["cancelled", "end_turn"]);
});
