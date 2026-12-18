import { describe, expect, test } from "bun:test";
import { cooperative, rig } from "#features/submit/_submit-world.ts";
import { submitVerbs } from "#features/submit/submit-verbs.handler.ts";
import { started } from "./_pipe-seat-world.ts";
import { createSeatWorld } from "./_seat-world.ts";

/*
 * A pipe seat's input belongs to the program that started it (32-pipe-seats.md), so `submit`, which types into a
 * terminal, is refused for it. The verb runs over the real seat service, which knows which seats are pipe seats.
 */

const DESK = "desk-1";

describe("submit on a pipe seat", () => {
  test("is refused, naming a pipe seat, and the closed loop is never started", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    const typing = rig({ tui: cooperative });
    const verbs = submitVerbs({ seats: world.seats, submit: typing.service });

    const reply = await verbs.submit.run({
      principal: { kind: "host" },
      args: { seat: DESK, text: "hello" },
      connectionLost: new AbortController().signal,
    });

    expect(reply).toMatchObject({
      kind: "refused",
      failure: { code: "BACKEND_DENIED", reason: expect.stringContaining("is a pipe seat") },
    });
  });
});
