import { describe, expect, test } from "bun:test";
import type { InputRefusal, SeatInputRefused } from "#kernel/input-refusal.ts";
import { err, type Result } from "#kernel/result.ts";
import { cooperative, PASTE_END, PASTE_START, type Rig, rig, seat, settle } from "./_submit-world.ts";
import type { SubmitService } from "./submit.service.ts";

/*
 * A seat that lives while its terminal takes no input (its holder is away, not reading or lost), over the real
 * service and the in-memory keyboard and screen: what each way into the loop answers, and what the terminal received.
 */

describe("submit service: a seat whose terminal takes no input is not a seat that is gone", () => {
  const refused = (reason: InputRefusal): Result<never, SeatInputRefused> =>
    err({ kind: "inputRefused", seat, reason });

  test("a refusal of the first paste ends the submit as refused with the reason, and the screen is not read as gone", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: cooperative });
    keyboard.refuseInput(seat, { reason: "holderUnreachable" });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual(refused("holderUnreachable"));
    expect(keyboard.sent(seat)).toEqual([]);
    expect(screen.readInputLine(seat)).toEqual({ ok: true, value: "" });
  });

  test("a refusal of the Enter after the paste landed is refused too, and the paste stays typed", async () => {
    const { clock, keyboard, service } = rig({ tui: cooperative });
    keyboard.refuseInput(seat, { reason: "holderBacklogged", afterSends: 1 });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual(refused("holderBacklogged"));
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`]);
  });

  test("a seat the keyboard no longer knows is still gone", async () => {
    const { clock, keyboard, service } = rig({ tui: cooperative });
    keyboard.removeSeat(seat);

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({ ok: false, error: { kind: "seatGone", seat } });
  });
});

describe("submit service: a refused key in a held turn", () => {
  const heldSubmit = (world: Rig): ReturnType<SubmitService["submitInHeldTurn"]> =>
    settle(
      world.clock,
      world.seatInput.exclusive(seat, () => world.service.submitInHeldTurn(seat, "hello")),
    );

  test("a refusal known before anything was sent, on the first paste, is inputNotTaken: a resend is safe", async () => {
    const world = rig({ tui: cooperative });
    world.keyboard.refuseInput(seat, { reason: "holderUnreachable" });

    const result = await heldSubmit(world);

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "inputNotTaken",
        reason: "the terminal took no key (holderUnreachable), so nothing was typed",
      },
    });
    expect(world.keyboard.sent(seat)).toEqual([]);
  });

  test("holderLost on the very first paste is uncertain, since the paste may have arrived", async () => {
    const world = rig({ tui: cooperative });
    world.keyboard.refuseInput(seat, { reason: "holderLost" });

    const result = await heldSubmit(world);

    expect(result).toEqual({ ok: false, error: { kind: "actuationUncertain", attempts: 0 } });
  });

  test("a refusal of the Enter after the paste was taken is uncertain with no Enter counted", async () => {
    const world = rig({ tui: cooperative });
    world.keyboard.refuseInput(seat, { reason: "holderUnreachable", afterSends: 1 });

    const result = await heldSubmit(world);

    expect(result).toEqual({ ok: false, error: { kind: "actuationUncertain", attempts: 0 } });
    expect(world.keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`]);
  });

  test("a seat the keyboard no longer knows is still seatGone", async () => {
    const world = rig({ tui: cooperative });
    world.keyboard.removeSeat(seat);

    const result = await heldSubmit(world);

    expect(result).toEqual({ ok: false, error: { kind: "seatGone", seat } });
  });
});
