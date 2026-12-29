import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { harness, refusalOf, replyOf, typedInto } from "./_dispatch-world.ts";

/*
 * `submit` types text into a seat and presses Enter, so a seat it must not type into is refused before a key goes:
 * a login shell would execute the text. The seats are the daemon's own, started through its seat service.
 */

const SHELL = "shell-c";

describe("submit through the dispatcher", () => {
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
