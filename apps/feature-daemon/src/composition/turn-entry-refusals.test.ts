import { describe, expect, test } from "bun:test";
import { type BridgeWorld, bridgeWorld, enterText } from "./_turn-bridge-world.ts";

describe("a terminal that takes no input while the seat lives on", () => {
  function terminalOf(world: BridgeWorld): {
    refuseInput(reason: "holderUnreachable" | "holderLost" | undefined): void;
  } {
    const process = world.features.launcher.processes.at(-1);
    if (process === undefined) {
      throw new Error("the bridge world has no process");
    }
    return process;
  }

  test.each([
    { failure: "holderUnreachable", reason: "terminal-input-refused" },
    { failure: "holderLost", reason: "terminal-input-uncertain" },
  ] as const)("erase and interrupt distinguish $failure from a missing seat", async ({ failure, reason }) => {
    const world = await bridgeWorld();
    world.program.setBox("kept");
    terminalOf(world).refuseInput(failure);
    const erased = await world.drive(world.entry.erase(world.seat, "kept"));
    expect(erased).toMatchObject({ kind: "notErased", detail: expect.stringContaining(reason) });
    expect(world.program.box()).toBe("kept");
    world.program.setWorking(true);
    const interrupt = await world.drive(world.entry.interrupt(world.seat));
    expect(interrupt).toEqual({ kind: "refused", reason });
    expect(world.program.escapes()).toBe(0);
  });

  test("when it takes no key, the message is refused with nothing typed, not answered as a seat that ended", async () => {
    const world = await bridgeWorld();
    terminalOf(world).refuseInput("holderUnreachable");

    const answer = await enterText(world, "hello");

    expect(answer).toMatchObject({ kind: "refused", reason: "terminal-input-refused" });
    expect(world.program.received()).toEqual([]);
  });

  test("when it refuses a key after taking some, the answer is uncertain, so the message is never typed again", async () => {
    const world = await bridgeWorld();
    const terminal = terminalOf(world);
    const process = world.features.launcher.processes.at(-1);
    world.features.launcher.runProgram(process?.pid ?? 0, (bytes: Uint8Array): void => {
      world.program.input(bytes);
      terminal.refuseInput("holderUnreachable");
    });

    const answer = await enterText(world, "hello");

    expect(answer).toMatchObject({ kind: "uncertain", reason: "terminal-input-refused" });
    expect(world.program.received().filter((keys) => keys === "\r")).toHaveLength(0);
  });
});
