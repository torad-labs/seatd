import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import { holdOf, type Phase } from "./_codex-send-now-phases.ts";
import {
  finishEveryTurn,
  interruptedTurns,
  openWorld,
  resultsOf,
  sendNowLine,
  turnIdOf,
  userLine,
} from "./_codex-send-now-world.ts";

/*
 * The person's Stop on a Codex session, in every phase it can arrive in, as the person sees it: the message being
 * given to Codex ends stopped (cancelled), never as an error and never left running, and the silent handoff ahead of
 * it is never what is stopped; with nothing running, Stop changes nothing and waiting messages still run. And Send now
 * pressed while a message is prepared, then withdrawn, no longer stops that message. Codex's app-server is the fake at
 * the edge; each phase is held open at an edge as in `codex-send-now.service.test.ts`.
 */

/** Phases with the person's message `u-1` given to Codex or being prepared for it, and whether Stop ends it. */
const STOP_ROWS: readonly (readonly [Phase, "stops u-1" | "stops nothing"])[] = [
  ["not-initialized", "stops nothing"],
  ["codex-starting", "stops u-1"],
  ["handoff-running", "stops u-1"],
  ["before-turn", "stops u-1"],
  ["user-turn-running", "stops u-1"],
  ["after-turn", "stops nothing"],
  ["idle-with-queue", "stops nothing"],
  ["idle-empty", "stops nothing"],
];

function stopReasonsOf(expected: readonly string[], stopped: string | undefined): readonly string[] {
  return expected
    .filter((given) => given.startsWith("u-"))
    .map((given) => {
      if (given === stopped) {
        return "cancelled";
      }
      return "end_turn";
    });
}

/** A message waiting behind; none in an idle session with nothing waiting, where it would be given to Codex at once. */
function waitingIn(phase: Phase): readonly string[] {
  if (phase === "idle-empty") {
    return [];
  }
  return ["u-2"];
}

function stoppedOf(stops: "stops u-1" | "stops nothing"): "u-1" | undefined {
  if (stops === "stops u-1") {
    return "u-1";
  }
  return undefined;
}

for (const [phase, stops] of STOP_ROWS) {
  test(`Stop in ${phase} ${stops}, and the message waiting behind still runs`, async () => {
    const hold = holdOf(phase);
    const stopped = stoppedOf(stops);
    const waiting = waitingIn(phase);
    const expected = [...hold.before, ...waiting];
    const world = openWorld(hold.edges);
    await hold.reach(world);
    for (const uuid of waiting) {
      world.stdin.push(userLine(uuid));
    }
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => findControlReply(world.emitted, "stop") !== undefined, "Stop answered");
    const stoppedEarly = interruptedTurns(world);

    hold.release(world);
    await finishEveryTurn(world, expected, stopped);
    world.stdin.end();
    await world.running;

    expect(recordField(findControlReply(world.emitted, "stop"), "response")?.subtype).toBe("success");
    expect(world.given).toEqual(expected);
    expect(stoppedEarly.filter((turnId) => turnId !== turnIdOf(expected, "u-1"))).toEqual([]);
    expect(interruptedTurns(world)).toEqual(
      expected.filter((given) => given === stopped).map((given) => turnIdOf(expected, given)),
    );
    const results = resultsOf(world);
    expect(results.map((frame) => frame.stop_reason)).toEqual([...stopReasonsOf(expected, stopped)]);
    expect(results.map((frame) => frame.is_error)).toEqual(results.map(() => false));
  });
}

const PREPARING: readonly Phase[] = ["codex-starting", "handoff-running", "before-turn"];

for (const phase of PREPARING) {
  test(`Send now in ${phase}, then the message withdrawn: the message being prepared runs to its end`, async () => {
    const hold = holdOf(phase);
    const world = openWorld(hold.edges);
    await hold.reach(world);
    world.stdin.push(userLine("u-2"));
    world.stdin.push(sendNowLine("send-now", "u-2"));
    world.stdin.push(
      controlLine(
        "withdraw",
        wireObject([
          ["subtype", "cancel_async_message"],
          ["message_uuid", "u-2"],
        ]),
      ),
    );
    await waitUntil(
      () => findControlReply(world.emitted, "withdraw") !== undefined,
      "the withdrawal answered",
    );

    hold.release(world);
    await finishEveryTurn(world, hold.before, undefined);
    world.stdin.end();
    await world.running;

    expect(
      recordField(recordField(findControlReply(world.emitted, "send-now"), "response"), "response"),
    ).toEqual({
      outcome: "applied",
    });
    expect(
      recordField(recordField(findControlReply(world.emitted, "withdraw"), "response"), "response"),
    ).toEqual(
      wireObject([
        ["cancelled", true],
        ["message_uuid", "u-2"],
      ]),
    );
    expect(world.given).toEqual([...hold.before]);
    expect(interruptedTurns(world)).toEqual([]);
    expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["end_turn"]);
  });
}
