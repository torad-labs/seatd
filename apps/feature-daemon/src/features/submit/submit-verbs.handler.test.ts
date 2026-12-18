import { describe, expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  cooperative,
  ENTER,
  hashOf,
  PASTE_END,
  PASTE_START,
  type Rig,
  rig,
  seat,
  settle,
} from "./_submit-world.ts";
import { submitFailureOf, submitVerbs } from "./submit-verbs.handler.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

describe("submit failures", () => {
  test("a submit on a gone seat names the screen", () => {
    expect(submitFailureOf({ kind: "seatGone", seat: seatNamed("ghost") }, "ghost")).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "no screen for seat: ghost",
    });
  });
  test("a refused terminal is BACKEND_DENIED, never an unknown seat, and does not claim nothing was sent", () => {
    const failure = submitFailureOf(
      { kind: "inputRefused", seat: seatNamed("eli-1"), reason: "holderLost" },
      "eli-1",
    );
    expect(failure.code).toBe("BACKEND_DENIED");
    expect(failure.reason).toContain("holderLost");
    expect(failure.reason).not.toContain("nothing was");
  });
  test("a paste marker fails the spawn code with the legacy text", () => {
    expect(submitFailureOf({ kind: "pasteMarkerInText" }, "ghost")).toEqual({
      code: "SPAWN_FAILED",
      reason: "submit text must not contain the bracketed-paste END marker ([201~)",
    });
  });
});

interface SubmitOver {
  readonly world: Rig;
  call(text: string, named?: string): Promise<VerbReply>;
}

/** The submit verb over the real submit service and the memory keyboard; the test says which seat is shell or pipe. */
function submitOver(kinds: { readonly shell?: SeatName; readonly pipe?: SeatName }): SubmitOver {
  const world = rig({ tui: cooperative });
  const verbs = submitVerbs({
    seats: {
      isShellSeat: (candidate: SeatName): boolean => candidate === kinds.shell,
      isPipeSeat: (candidate: SeatName): boolean => candidate === kinds.pipe,
    },
    submit: world.service,
  });
  return {
    world,
    call: (text: string, named: string = seat): Promise<VerbReply> =>
      verbs.submit.run({
        principal: { kind: "host" },
        args: { seat: named, text },
        connectionLost: new AbortController().signal,
      }),
  };
}

describe("the submit verb", () => {
  test("types the text into an agent seat and answers that it was submitted, with the screen it ended on", async () => {
    const { world, call } = submitOver({});

    const reply = await settle(world.clock, call("hello"));

    expect(reply).toEqual({
      kind: "reply",
      result: { submitted: true, attempts: 1, screenHash: renderScreenHash(hashOf(world.screen)) },
    });
    expect(world.keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`, ENTER]);
  });

  test("refuses a login shell seat, where Enter would execute the text, and types nothing", async () => {
    const { world, call } = submitOver({ shell: seat });

    const reply = await settle(world.clock, call("rm -rf build"));

    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(world.keyboard.sent(seat)).toEqual([]);
  });

  test("refuses a pipe seat, whose input belongs to its program, and types nothing", async () => {
    const { world, call } = submitOver({ pipe: seat });

    const reply = await settle(world.clock, call("hello"));

    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(world.keyboard.sent(seat)).toEqual([]);
  });

  test("refuses a seat with no screen as an unknown seat", async () => {
    const { world, call } = submitOver({});

    const reply = await settle(world.clock, call("hello", "ghost"));

    expect(reply).toEqual({
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" },
    });
  });
});
