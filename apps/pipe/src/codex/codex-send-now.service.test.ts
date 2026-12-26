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
 * which Codex is given messages and serves requests. Each phase has the same queue probes; an empty queue
 * first tests the unknown id and the message in hand on the same held session
 * (`codex-send-now.policy.ts` decides every pair). A message cannot be `running` while none is being given to Codex,
 * nor wait in a session that is idle with nothing waiting, so those pairs have no row.
 */

type Position = "next" | "behind-messages" | "behind-requests" | "behind-request-and-message";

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
];

/** A message being prepared still owes a stop, but not until Codex gives the turn an id. */
const PHASES: readonly (readonly [Phase, "preparing" | "running" | "ended" | "none"])[] = [
  ["not-initialized", "none"],
  ["codex-starting", "preparing"],
  ["before-turn", "preparing"],
  ["user-turn-running", "running"],
  ["after-turn", "ended"],
  ["codex-restarting", "none"],
  ["idle-with-queue", "none"],
  ["idle-empty", "none"],
];

/** How each message's turn ends for the person: cancelled when the session stopped it, otherwise finished. */
function stopReasonsOf(expected: readonly string[], stopped: string | undefined): readonly string[] {
  return expected
    .filter((given) => given !== RENAME)
    .map((given) => {
      if (given === stopped) {
        return "cancelled";
      }
      return "end_turn";
    });
}

test("Send now cannot stop a turn or reorder work for an unknown or already taken message", async () => {
  for (const [phase, active] of PHASES) {
    const hold = holdOf(phase);
    const world = openWorld(hold.edges);
    await hold.reach(world);
    const targets = ["u-none"];
    if (active !== "none") {
      targets.push("u-1");
    }
    for (const target of targets) {
      world.stdin.push(sendNowLine(target, target));
      await waitUntil(() => findControlReply(world.emitted, target) !== undefined, `${phase}: ${target}`);
      const reply = recordField(findControlReply(world.emitted, target), "response");
      expect(recordField(reply, "response"), `${phase}: ${target}`).toEqual({ outcome: "too_late" });
    }
    hold.release(world);
    await finishEveryTurn(world, hold.before, undefined);
    world.stdin.end();
    await world.running;
    expect(world.given, phase).toEqual([...hold.before]);
    expect(interruptedTurns(world), phase).toEqual([]);
    expect(
      resultsOf(world).map((frame) => [frame.stop_reason, frame.is_error]),
      phase,
    ).toEqual(stopReasonsOf(hold.before, undefined).map((reason) => [reason, false]));
  }
});

test("Send now promotes a queued message only if it can run next, without crossing a request", async () => {
  for (const [phase, active] of PHASES.filter(([name]) => name !== "idle-empty")) {
    for (const [position, placement] of PLACEMENTS) {
      const label = `${phase}: ${position}`;
      const applied = position !== "behind-request-and-message";
      let stopped: string | undefined;
      let outcome = "too_late";
      if (applied) {
        outcome = "applied";
        if (active === "preparing" || active === "running") {
          stopped = "u-1";
        }
      }
      const hold = holdOf(phase);
      const expected = [...hold.before, ...placement.givenAfter];
      const world = openWorld(hold.edges);
      await hold.reach(world);
      for (const line of placement.lines) {
        world.stdin.push(line);
      }
      world.stdin.push(sendNowLine("send-now", placement.named));
      await waitUntil(() => findControlReply(world.emitted, "send-now") !== undefined, label);
      const reply = recordField(findControlReply(world.emitted, "send-now"), "response");
      expect(recordField(reply, "response"), label).toEqual({ outcome });
      expect(
        interruptedTurns(world).filter(() => active !== "running"),
        label,
      ).toEqual([]);

      hold.release(world);
      await finishEveryTurn(world, expected, stopped);
      world.stdin.end();
      await world.running;
      expect(world.given, label).toEqual(expected);
      expect(interruptedTurns(world), label).toEqual(
        expected.filter((given) => given === stopped).map((given) => turnIdOf(expected, given)),
      );
      expect(
        resultsOf(world).map((frame) => [frame.stop_reason, frame.is_error]),
        label,
      ).toEqual(stopReasonsOf(expected, stopped).map((reason) => [reason, reason === "cancelled"]));
    }
  }
});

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
