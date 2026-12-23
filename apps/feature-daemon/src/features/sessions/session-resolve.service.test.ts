import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createMemoryResolveSeats, type MemoryResolveSeats } from "./session-resolve.memory.ts";
import type { ResolvableSeat } from "./session-resolve.port.ts";
import { createSessionResolver } from "./session-resolve.service.ts";

/*
 * Section 8 of 35-durable-turn-inbox.md is the test table: each field resolved by what it is, the fields that
 * disagree, and each refusal by name. A seat's facts change as the daemon changes them: a rename, a `/clear`, a
 * model switch, an end.
 */

const DESKTOP = "local_0b9f3c2e-6a1d-4e2f-9c3b-7d8e9f0a1b2c";
const OTHER_DESKTOP = "local_1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const SESSION = "5f2c9a1e-8b3d-4c6f-a7e2-1d9b0c8f3a64";
const CLEARED = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const TMUX_SESSION = "c0ffee00-1111-4222-8333-444455556666";
const RUN = 1_795_499_950_328;
/** A second process started five seconds later. */
const NEWER_RUN = 1_795_499_955_328;

function named(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

function terminalSeat(raw: string, facts: Partial<ResolvableSeat> = {}): ResolvableSeat {
  return {
    seat: named(raw),
    name: named(raw),
    run: RUN,
    io: "pty",
    desktopId: undefined,
    inbox: `/root/inbox/${raw}.sock`,
    noInbox: "no-input-box",
    ...facts,
  };
}

function pipeSeat(raw: string, desktopId: string, facts: Partial<ResolvableSeat> = {}): ResolvableSeat {
  return terminalSeat(raw, { io: "pipe", desktopId, noInbox: "no-pipe-inbox", ...facts });
}

function world(...seats: readonly ResolvableSeat[]): MemoryResolveSeats {
  const memory = createMemoryResolveSeats();
  for (const seat of seats) {
    memory.start(seat);
  }
  return memory;
}

describe("each field resolves by what it is", () => {
  test("renaming changes only the display name; both addresses resolve to the same socket and run", () => {
    const seats = world(terminalSeat("eli"));
    const resolver = createSessionResolver(seats);
    const before = resolver.resolve({ seat: "eli" });
    expect(before).toEqual({
      kind: "resolved",
      seat: "eli",
      name: "eli",
      run: RUN,
      io: "pty",
      inbox: "/root/inbox/eli.sock",
      desktopId: undefined,
      sessionId: undefined,
    });
    seats.rename(named("eli"), named("eli-lead"));
    const byNew = resolver.resolve({ seat: "eli-lead" });
    expect<unknown>(byNew).toEqual({ ...before, name: "eli-lead" });
    expect(resolver.resolve({ seat: "eli" })).toEqual(byNew);
  });
});

test("a Desktop id follows its newest process; other names cannot redirect it", () => {
  const seats = world(
    terminalSeat("eli"),
    pipeSeat("desk-new", DESKTOP, { run: NEWER_RUN }),
    pipeSeat("desk-old", DESKTOP),
  );
  const resolver = createSessionResolver(seats);
  expect(resolver.resolve({ desktopId: OTHER_DESKTOP })).toMatchObject({ reason: "no-such-desktop-session" });
  expect(resolver.resolve({ seat: "eli", desktopId: DESKTOP })).toMatchObject({ reason: "ref-mismatch" });
  expect(resolver.resolve({ desktopId: DESKTOP })).toMatchObject({
    kind: "resolved",
    seat: "desk-new",
    io: "pipe",
    desktopId: DESKTOP,
    run: NEWER_RUN,
  });
  seats.end(named("desk-new"));
  expect(resolver.resolve({ desktopId: DESKTOP })).toMatchObject({
    kind: "resolved",
    seat: "desk-old",
    run: RUN,
  });
});

test("a session reference becomes ambiguous with a second writer and usable again after it leaves", () => {
  const seats = world(terminalSeat("a"), terminalSeat("b"));
  const a = named("a");
  const b = named("b");
  const resolver = createSessionResolver(seats);
  const reference = { sessionId: SESSION };
  seats.writes(b, { kind: "ambiguous", candidates: [SESSION, CLEARED] });
  expect(resolver.resolve(reference)).toMatchObject({ reason: "session-ambiguous" });
  seats.writes(a, { kind: "known", ...reference });
  expect(resolver.resolve(reference)).toMatchObject({ reason: "session-ambiguous" });
  seats.writes(b, { kind: "known", ...reference });
  expect(resolver.resolve(reference)).toMatchObject({ reason: "session-ambiguous" });
  seats.writes(b, { kind: "known", sessionId: CLEARED });
  const held = resolver.resolve(reference);
  expect(held).toMatchObject({ kind: "resolved", seat: "a", sessionId: SESSION });
  expect(resolver.resolve({ seat: "a" })).toEqual(held);
  seats.end(a);
  expect(resolver.resolve(reference)).toMatchObject({ reason: "session-not-held" });
});

test("a model switch or clear replaces session evidence, not the Desktop seat or its run", () => {
  const seats = world(pipeSeat("desk", DESKTOP));
  const resolver = createSessionResolver(seats);
  const reference = { seat: "desk", desktopId: DESKTOP, sessionId: SESSION };
  seats.writes(named("desk"), { kind: "known", sessionId: SESSION });
  const current = resolver.resolve({ desktopId: DESKTOP });
  expect(current).toMatchObject({ kind: "resolved", name: "desk", run: RUN, ...reference });
  expect(resolver.resolve(reference)).toEqual(current);
  seats.writes(named("desk"), { kind: "known", sessionId: CLEARED });
  expect<unknown>(resolver.resolve({ desktopId: DESKTOP })).toEqual({ ...current, sessionId: CLEARED });
  expect(resolver.resolve(reference)).toMatchObject({ kind: "refused", reason: "ref-mismatch" });
  expect(resolver.resolve({ sessionId: SESSION })).toMatchObject({ reason: "session-not-held" });
  expect<unknown>(resolver.resolve({ sessionId: CLEARED })).toEqual({ ...current, sessionId: CLEARED });
});

test("a reused terminal name never inherits the previous run's session", () => {
  const seats = world(terminalSeat("eli"));
  const resolver = createSessionResolver(seats);
  const reference = { seat: "eli", sessionId: SESSION };
  seats.writes(named("eli"), { kind: "known", sessionId: SESSION });
  expect(resolver.resolve(reference)).toMatchObject({ kind: "resolved", run: RUN });
  expect(resolver.resolve({ sessionId: TMUX_SESSION })).toEqual({
    kind: "refused",
    reason: "session-not-held",
    detail: undefined,
    seat: undefined,
  });
  seats.writes(named("eli"), { kind: "known", sessionId: CLEARED });
  expect(resolver.resolve(reference)).toMatchObject({ kind: "refused", reason: "ref-mismatch" });
  expect(resolver.resolve({ sessionId: CLEARED })).toMatchObject({ seat: "eli", sessionId: CLEARED });
  seats.end(named("eli"));
  expect(resolver.resolve({ seat: "eli" })).toMatchObject({ reason: "no-such-seat" });
  seats.start(terminalSeat("eli", { run: NEWER_RUN }));
  expect(resolver.resolve(reference)).toMatchObject({
    kind: "resolved",
    seat: "eli",
    run: NEWER_RUN,
    sessionId: undefined,
  });
  expect(resolver.resolve({ sessionId: CLEARED })).toMatchObject({ reason: "session-not-held" });
});

describe("unaddressable seats", () => {
  test("a seat with no socket is no-inbox, which still names the seat and why", () => {
    const resolver = createSessionResolver(
      world(
        terminalSeat("codex", { inbox: undefined }),
        terminalSeat("shell", { inbox: undefined, noInbox: "shell-seat" }),
        pipeSeat("desk", DESKTOP, { inbox: undefined }),
      ),
    );
    expect(resolver.resolve({ seat: "codex" })).toEqual({
      kind: "refused",
      reason: "no-inbox",
      detail: "no-input-box",
      seat: { seat: "codex", name: "codex", run: RUN, io: "pty" },
    });
    expect(resolver.resolve({ seat: "shell" })).toMatchObject({ detail: "shell-seat" });
    expect(resolver.resolve({ desktopId: DESKTOP })).toMatchObject({ detail: "no-pipe-inbox" });
  });

  test("refuses an ambiguous legacy seat_<n> name when another live seat holds episode n", () => {
    const resolver = createSessionResolver(
      world(terminalSeat("seat_7", { id: "seat_2" }), terminalSeat("worker", { id: "seat_7" })),
    );
    expect(resolver.resolve({ seat: "seat_7" })).toMatchObject({ reason: "no-such-seat" });
  });
});
