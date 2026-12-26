import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import {
  answer,
  DESK,
  leaveCommandRunning,
  questionAfter,
  setServers,
  startedWith,
  TWO,
  wasWithdrawn,
} from "./_codex-restart-work.ts";
import {
  ask,
  closeWorld,
  EXTERNAL,
  endTurn,
  lastCodex,
  openRestartWorld,
  type RestartWorld,
} from "./_codex-restart-world.ts";
import { gate } from "./_codex-send-now-world.ts";

/*
 * What arrives while a Codex session restarts its Codex for a connector: the person's Stop, more changes, and the end
 * of Desktop's input. Nothing is lost by it, and every request is answered once.
 */

const A_WHILE_MS = 5;

function message(text: string): JsonRecord {
  return { type: "user", uuid: `u-${text}`, message: { role: "user", content: text } };
}

function repliesTo(world: RestartWorld, id: string): readonly JsonRecord[] {
  return world.emitted.filter((line) => findControlReply([line], id) !== undefined);
}

function resultsOf(world: RestartWorld): readonly unknown[] {
  return world.emitted
    .filter((line) => line.type === "result")
    .map((line) => [line.user_message_uuid, line.stop_reason, line.is_error]);
}

function turnsGiven(world: RestartWorld): number {
  return lastCodex(world).calls.filter((call) => call.method === "turn/start").length;
}

test("Stop ends the message waiting for a restart, and it is kept as stopped with no message after it", async () => {
  for (const held of ["ending", "opening"] as const) {
    const world = await openRestartWorld();
    await leaveCommandRunning(world);
    await ask(world, setServers({ desk: DESK }));
    const step = gate();
    world[held] = step;
    answer(world, await questionAfter(world), "Restart now");
    await waitUntil(step.isReached, `restarting, at ${held}`);
    world.stdin.push(message("Deploy it"));
    await ask(world, { subtype: "interrupt" });
    expect(resultsOf(world).at(-1), held).toEqual(["u-Deploy it", "cancelled", true]);

    step.open();
    await waitUntil(
      () => world.transcript.some((line) => line.includes("Deploy it")),
      "the message recorded",
    );
    await closeWorld(world);
    expect(turnsGiven(world), held).toBe(0);
    expect(world.transcript.at(-1), held).toContain("[Request interrupted by user]");
  }
});

test("with Desktop's input closed during a restart, every change is answered once and the message still runs", async () => {
  const world = await openRestartWorld();
  world.opening = gate();
  world.stdin.push(controlLine("first", setServers({ desk: DESK })));
  await waitUntil(world.opening.isReached, "Codex being restarted");
  world.stdin.push(controlLine("second", setServers({ desk: DESK, one: EXTERNAL, two: TWO })));
  world.stdin.push(message("Go on"));
  world.stdin.end();
  await Bun.sleep(1);
  world.opening.open();
  await waitUntil(() => turnsGiven(world) === 1, "the message given to Codex");
  // The session keeps its Codex for as long as the turn runs.
  const seen = [world.running.then(() => "closed"), Bun.sleep(A_WHILE_MS).then(() => "open")];
  expect(await Promise.race(seen)).toBe("open");
  await endTurn(world);
  await world.running;
  expect(["first", "second"].map((id) => repliesTo(world, id).length)).toEqual([1, 1]);
  expect(resultsOf(world)).toMatchObject([[undefined, "end_turn", false]]);
});

test("with Desktop's input closed and nothing to run, the changes that wait are answered and none is asked about", async () => {
  const world = await openRestartWorld();
  world.opening = gate();
  world.stdin.push(controlLine("first", setServers({ desk: DESK })));
  await waitUntil(world.opening.isReached, "Codex being restarted");
  world.stdin.push(controlLine("second", setServers({ desk: DESK, two: TWO })));
  world.stdin.end();
  await Bun.sleep(1);
  world.opening.open();
  await world.running;
  expect(["first", "second"].map((id) => repliesTo(world, id).length)).toEqual([1, 1]);
  expect(startedWith(world)).toEqual([["desk", "one"], ["desk"]]);

  const asking = await openRestartWorld();
  await leaveCommandRunning(asking);
  await ask(asking, setServers({ desk: DESK }));
  const question = await questionAfter(asking);
  await closeWorld(asking);
  expect(wasWithdrawn(asking, question)).toBe(true);
});

test("a change made as a message restarts Codex is answered before that message's turn, not after it", async () => {
  const world = await openRestartWorld();
  world.opening = gate();
  // The rename is served as the change comes, and the message is next.
  world.stdin.push(controlLine("title", { subtype: "rename_session", title: "Parser" }));
  world.stdin.push(controlLine("first", setServers({ desk: DESK })));
  world.stdin.push(message("Work"));
  await waitUntil(world.opening.isReached, "Codex being restarted for the message");
  world.stdin.push(controlLine("second", setServers({ desk: DESK, two: TWO })));
  await waitUntil(() => repliesTo(world, "second").length === 1, "the later change held");
  expect(repliesTo(world, "first")).toHaveLength(0);
  world.opening.open();
  await waitUntil(() => turnsGiven(world) === 1, "the message's turn running");
  expect(repliesTo(world, "first")).toHaveLength(1);
  world.opening = undefined;
  await endTurn(world);
  const changed = (): boolean => startedWith(world).at(-1)?.includes("two") === true;
  await waitUntil(changed, "the later change made after the turn");
  await closeWorld(world);
});
