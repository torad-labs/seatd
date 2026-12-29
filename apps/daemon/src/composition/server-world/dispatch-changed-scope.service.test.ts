import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readListResult } from "@seatd/protocol/verb-results-roster";
import { readStatusResult } from "@seatd/protocol/verb-results-status";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { parseScopeName } from "#kernel/scope-name.ts";
import { type Harness, harness, replyOf, stringAt } from "./_dispatch-world.ts";

/*
 * What `list`, `seatInfo` and `status` say of a seat whose program moved to another scope (docs/architecture.md, "A
 * program that changes scope"): one field more, `changedScope`, last, and nothing at all for any other seat, so a
 * client built before the field reads every reply as it did.
 */

const MOVED = "desk-1";
const STAYED = "desk-2";
const MOVED_PID = 7100;
const STAYED_PID = 7200;

/** A pipe seat whose caller started its program. Returns the scope it was started in. */
async function startedPipe(
  world: Harness,
  seat: { readonly name: string; readonly pid: number },
): Promise<string> {
  const plan = replyOf(
    await world.run("pipeSpawn", {
      seat: seat.name,
      provider: "/bin/bash",
      workDir: "/home/m/x",
      extraArgs: [],
    }),
  );
  world.features.pids.run(seat.pid);
  const token = stringAt(plan, "token");
  replyOf(await world.run("pipeReport", { seat: seat.name, token, event: "started", pid: seat.pid }));
  return stringAt(plan, "scope");
}

/** Two pipe seats, the first's program moved out of its scope. */
async function movedWorld(): Promise<Harness> {
  const world = harness({ isCapping: true, lives: createProcessSignalsMemory() });
  const scope = parseScopeName(await startedPipe(world, { name: MOVED, pid: MOVED_PID }));
  await startedPipe(world, { name: STAYED, pid: STAYED_PID });
  if (!scope.ok) {
    throw new Error("the plan named no scope");
  }
  world.features.scopes.loseLeader(scope.value);
  return world;
}

/** The seat's part of each verb's reply, by the verb's name. */
async function answersOf(world: Harness, seat: string): Promise<ReadonlyMap<string, JsonObject>> {
  const { seats } = replyOf(await world.run("list", {}));
  if (!Array.isArray(seats)) {
    throw new Error("list answered no seats");
  }
  const row = seats.filter(isJsonObjectValue).find((listed) => listed.seat === seat);
  if (row === undefined) {
    throw new Error(`list has no row for ${seat}`);
  }
  return new Map([
    ["list", row],
    ["seatInfo", replyOf(await world.run("seatInfo", { seat }))],
    ["status", replyOf(await world.run("status", { seat }))],
  ]);
}

describe("a seat whose program moved to another scope", () => {
  test("is said to have changed scope by a last field, which no other seat's answer has", async () => {
    const world = await movedWorld();
    for (const [verb, answer] of await answersOf(world, MOVED)) {
      expect(Object.entries(answer).at(-1), verb).toEqual(["changedScope", true]);
    }
    for (const [verb, answer] of await answersOf(world, STAYED)) {
      expect(answer, verb).not.toHaveProperty("changedScope");
    }
  });

  test("is read as such by this build's clients, running as it did", async () => {
    const world = await movedWorld();
    const listed = readListResult(replyOf(await world.run("list", {})));
    const facts = readSeatInfoResult(replyOf(await world.run("seatInfo", { seat: MOVED })));
    const status = readStatusResult(replyOf(await world.run("status", { seat: MOVED })));
    if (!(listed.ok && facts.ok && status.ok)) {
      throw new Error("a reply did not read");
    }
    expect(listed.value.seats.map((row) => [row.seat, row.hasExited, row.hasChangedScope])).toEqual([
      [MOVED, false, true],
      [STAYED, false, undefined],
    ]);
    expect(facts.value).toMatchObject({ state: "live", pid: MOVED_PID, hasChangedScope: true });
    expect(status.value).toMatchObject({ process: { hasExited: false }, hasChangedScope: true });
  });
});
