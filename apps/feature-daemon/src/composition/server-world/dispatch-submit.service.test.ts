import { describe, expect, test } from "bun:test";
import { harness, refusalOf, seatNamed, typedInto } from "./_dispatch-world.ts";

/*
 * `submit` types text into a seat and presses Enter, so a seat it must not type into is refused before a key goes:
 * a login shell would execute the text. The seats are the daemon's own, started through its seat service.
 */

const SHELL = "shell-c";

describe("submit through the dispatcher", () => {
  test("refuses a login shell seat, where Enter would execute the text, and types nothing into it", async () => {
    const world = harness();
    await world.run("declare", { seat: SHELL, provider: "shell", workDir: "/home/m/x" });
    await world.run("start", { seat: SHELL });

    const refusal = refusalOf(await world.run("submit", { seat: SHELL, text: "rm -rf build" }));

    expect(refusal.code).toBe("BACKEND_DENIED");
    expect(refusal.reason).toContain("login shell");
    expect(typedInto(world, seatNamed(SHELL))).toBe("");
  });

  test("refuses a seat the daemon has no screen for as an unknown seat", async () => {
    const world = harness();

    const refusal = refusalOf(await world.run("submit", { seat: "ghost", text: "hello" }));

    expect(refusal.code).toBe("UNKNOWN_SEAT");
  });
});
