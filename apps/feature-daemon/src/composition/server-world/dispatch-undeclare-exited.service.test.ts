import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  arrayAt,
  builder,
  DECLARE_ARGS,
  type Harness,
  harness,
  isJsonObject,
  replyOf,
  settle,
} from "./_dispatch-world.ts";

/*
 * A seat that exits on its own stays in `list`, among the newest natural exits, so a person can see how it ended. An
 * undeclare is its owner saying the seat is gone (19-contracts.md section 3.2): qgre's qgre-main-cloudrift-image exited
 * 0, its lead undeclared and stopped it, and `list` still showed it exited 0 with no way to clear it.
 */

/** The `list` row of builder-a, or undefined when `list` names no such seat. */
async function listedBuilder(world: Harness): Promise<JsonObject | undefined> {
  const rows = arrayAt(replyOf(await world.run("list", undefined)), "seats");
  return rows.filter(isJsonObject).find((row) => row.seat === builder);
}

/** builder-a declared and started, then exited on its own with code 0. */
async function exitedOnItsOwn(): Promise<Harness> {
  const world = harness();
  await world.run("start", DECLARE_ARGS);
  world.features.processOf(builder).exit({ code: 0, signal: undefined });
  await settle();
  return world;
}

describe("an exited seat's row in list", () => {
  test("stays while the seat is declared, so a person can see how it ended", async () => {
    const world = await exitedOnItsOwn();
    expect(await listedBuilder(world)).toMatchObject({ seat: "builder-a", exited: true, exitCode: 0 });
  });

  test("leaves list when the seat is undeclared, and the undeclare answers the declaration removed", async () => {
    const world = await exitedOnItsOwn();
    expect(replyOf(await world.run("undeclare", { seat: "builder-a" }))).toEqual({
      seat: "builder-a",
      removed: true,
    });
    expect(await listedBuilder(world)).toBeUndefined();
  });

  test("of a running seat is left as it was by an undeclare, and the seat runs on", async () => {
    const world = harness();
    await world.run("start", DECLARE_ARGS);
    const before = await listedBuilder(world);
    expect(before).toMatchObject({ seat: "builder-a", exited: false });
    await world.run("undeclare", { seat: "builder-a" });
    expect(await listedBuilder(world)).toEqual(before);
    expect(world.features.seats.isAlive(builder)).toBe(true);
  });
});
