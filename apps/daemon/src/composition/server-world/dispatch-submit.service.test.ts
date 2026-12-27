import { describe, expect, test } from "bun:test";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import { settle } from "#features/submit/_submit-world.ts";
import { harness, refusalOf, replyOf, seatNamed, typedInto } from "./_dispatch-world.ts";
import { runAgentProgram } from "./_messaging-agent.ts";

/*
 * `submit` types text into a seat and presses Enter, so a seat it must not type into is refused before a key goes:
 * a login shell would execute the text. The seats are the daemon's own, started through its seat service.
 */

const SHELL = "shell-c";
const AGENT = "builder-a";

describe("submit through the dispatcher", () => {
  test("types the text into an agent seat and answers that it was submitted at the first attempt, with the screen it ended on", async () => {
    const world = harness();
    const { spawned } = await world.features.spawnSeat(AGENT);
    const process = world.features.processOf(seatNamed(AGENT));
    runAgentProgram({
      host: {
        emit: (chunk: Uint8Array): void => {
          process.emit(chunk);
        },
        runProgram: (onInput: (bytes: Uint8Array) => void): void => {
          world.features.launcher.runProgram(spawned.pid, onInput);
        },
      },
      onPaste: (): void => undefined,
    });

    const pending = world.run("submit", { seat: AGENT, text: "hello" });
    const reply = replyOf(await settle(world.features.clock, pending));

    const frame = world.features.screens.readFrame(seatNamed(AGENT));
    if (!frame.ok) {
      throw new Error("the seat has no screen");
    }
    expect(reply).toEqual({ submitted: true, attempts: 1, screenHash: renderScreenHash(frame.value.hash) });
  });

  test("submit refuses a missing screen and never executes text in a login shell, including wake text", async () => {
    const world = harness();
    const missing = refusalOf(await world.run("submit", { seat: "ghost", text: "hello" }));

    expect(missing.code).toBe("UNKNOWN_SEAT");
    await world.run("declare", { seat: SHELL, provider: "shell", workDir: "/home/m/x" });
    const started = replyOf(await world.run("start", { seat: SHELL }));
    expect(started.wakeSent).toBe(false);
    expect(typedInto(world, seatNamed(SHELL))).toBe("");
    const refusal = refusalOf(await world.run("submit", { seat: SHELL, text: "rm -rf build" }));

    expect(refusal.code).toBe("BACKEND_DENIED");
    expect(refusal.reason).toContain("login shell");
    expect(typedInto(world, seatNamed(SHELL))).toBe("");
  });
});
