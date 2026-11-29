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
/** A second process Desktop started for its session, five seconds later. */
const NEWER_RUN = 1_795_499_955_328;
/** The seat started again under its name a minute later. */
const NEXT_RUN = 1_795_500_010_328;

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
  test("a seat by the name it was launched under answers its socket and run", () => {
    const seats = world(terminalSeat("eli"));
    expect(createSessionResolver(seats).resolve({ seat: "eli" })).toEqual({
      kind: "resolved",
      seat: "eli",
      name: "eli",
      run: RUN,
      io: "pty",
      inbox: "/root/inbox/eli.sock",
      desktopId: undefined,
      sessionId: undefined,
    });
  });

  test("a renamed seat answers to its new name and its launched name, and reads as the same seat", () => {
    const seats = world(terminalSeat("eli"));
    seats.rename(named("eli"), named("eli-lead"));
    const resolver = createSessionResolver(seats);
    const byNew = resolver.resolve({ seat: "eli-lead" });
    expect(byNew).toMatchObject({ kind: "resolved", seat: "eli", name: "eli-lead", run: RUN });
    expect(resolver.resolve({ seat: "eli" })).toEqual(byNew);
  });
});

describe("a Desktop id and a session id resolve by what they are", () => {
  test("a Desktop id answers the pipe seat that session started, with the id", () => {
    const seats = world(terminalSeat("eli"), pipeSeat("desk", DESKTOP));
    expect(createSessionResolver(seats).resolve({ desktopId: DESKTOP })).toMatchObject({
      kind: "resolved",
      seat: "desk",
      io: "pipe",
      desktopId: DESKTOP,
    });
  });

  test("when Desktop started a second process for its session, the newer seat answers", () => {
    const seats = world(pipeSeat("desk-old", DESKTOP), pipeSeat("desk-new", DESKTOP, { run: NEWER_RUN }));
    expect(createSessionResolver(seats).resolve({ desktopId: DESKTOP })).toMatchObject({ seat: "desk-new" });
  });

  test("a session id answers the one seat whose evidence says it writes it", () => {
    const seats = world(terminalSeat("eli"), terminalSeat("other"));
    seats.writes(named("eli"), { kind: "known", sessionId: SESSION });
    seats.writes(named("other"), { kind: "known", sessionId: CLEARED });
    expect(createSessionResolver(seats).resolve({ sessionId: SESSION })).toMatchObject({
      kind: "resolved",
      seat: "eli",
      sessionId: SESSION,
    });
  });

  test("a seat found by name carries the session it is known to write", () => {
    const seats = world(terminalSeat("eli"));
    seats.writes(named("eli"), { kind: "known", sessionId: SESSION });
    expect(createSessionResolver(seats).resolve({ seat: "eli" })).toMatchObject({ sessionId: SESSION });
  });

  test("every field given, agreeing, answers the seat", () => {
    const seats = world(pipeSeat("desk", DESKTOP));
    seats.writes(named("desk"), { kind: "known", sessionId: SESSION });
    expect(
      createSessionResolver(seats).resolve({ seat: "desk", desktopId: DESKTOP, sessionId: SESSION }),
    ).toMatchObject({ kind: "resolved", seat: "desk", desktopId: DESKTOP, sessionId: SESSION });
  });
});

describe("a seat's conversation and its run", () => {
  test("after a /clear the seat holds a new conversation, and the old session id is refused ref-mismatch", () => {
    const seats = world(terminalSeat("eli"));
    seats.writes(named("eli"), { kind: "known", sessionId: SESSION });
    const resolver = createSessionResolver(seats);
    expect(resolver.resolve({ seat: "eli", sessionId: SESSION })).toMatchObject({ kind: "resolved" });
    seats.writes(named("eli"), { kind: "known", sessionId: CLEARED });
    expect(resolver.resolve({ seat: "eli", sessionId: SESSION })).toMatchObject({
      kind: "refused",
      reason: "ref-mismatch",
    });
    expect(resolver.resolve({ sessionId: SESSION })).toMatchObject({ reason: "session-not-held" });
    expect(resolver.resolve({ sessionId: CLEARED })).toMatchObject({ seat: "eli", sessionId: CLEARED });
  });

  test("a model switch keeps the seat, its name and its run, and the session is whatever the evidence reads", () => {
    const seats = world(pipeSeat("desk", DESKTOP));
    seats.writes(named("desk"), { kind: "known", sessionId: SESSION });
    const resolver = createSessionResolver(seats);
    expect(resolver.resolve({ desktopId: DESKTOP })).toMatchObject({
      seat: "desk",
      run: RUN,
      sessionId: SESSION,
    });
    seats.writes(named("desk"), { kind: "known", sessionId: CLEARED });
    expect(resolver.resolve({ desktopId: DESKTOP })).toMatchObject({
      seat: "desk",
      run: RUN,
      sessionId: CLEARED,
    });
  });

  test("a seat whose conversation cannot be told is taken by its name, with no session", () => {
    const seats = world(terminalSeat("eli"));
    expect(createSessionResolver(seats).resolve({ seat: "eli", sessionId: SESSION })).toMatchObject({
      kind: "resolved",
      seat: "eli",
      sessionId: undefined,
    });
  });

  test("a seat started again under the same name answers its new run", () => {
    const seats = world(terminalSeat("eli"));
    seats.end(named("eli"));
    seats.start(terminalSeat("eli", { run: NEXT_RUN }));
    expect(createSessionResolver(seats).resolve({ seat: "eli" })).toMatchObject({ run: NEXT_RUN });
  });
});

describe("what it refuses for a session, by name", () => {
  test("a session no live seat runs, a tmux pane's or one that ended, is session-not-held", () => {
    const seats = world(terminalSeat("eli"));
    seats.writes(named("eli"), { kind: "known", sessionId: SESSION });
    const resolver = createSessionResolver(seats);
    expect(resolver.resolve({ sessionId: TMUX_SESSION })).toEqual({
      kind: "refused",
      reason: "session-not-held",
      detail: undefined,
      seat: undefined,
    });
    seats.end(named("eli"));
    expect(resolver.resolve({ sessionId: SESSION })).toMatchObject({ reason: "session-not-held" });
  });

  test("two seats that both say they write a session make it session-ambiguous", () => {
    const seats = world(terminalSeat("a"), terminalSeat("b"));
    seats.writes(named("a"), { kind: "known", sessionId: SESSION });
    seats.writes(named("b"), { kind: "known", sessionId: SESSION });
    expect(createSessionResolver(seats).resolve({ sessionId: SESSION })).toMatchObject({
      reason: "session-ambiguous",
    });
  });

  test("a seat whose evidence could be the session makes it session-ambiguous, alone or beside a known one", () => {
    const seats = world(terminalSeat("a"), terminalSeat("b"));
    seats.writes(named("b"), { kind: "ambiguous", candidates: [SESSION, CLEARED] });
    const resolver = createSessionResolver(seats);
    expect(resolver.resolve({ sessionId: SESSION })).toMatchObject({ reason: "session-ambiguous" });
    seats.writes(named("a"), { kind: "known", sessionId: SESSION });
    expect(resolver.resolve({ sessionId: SESSION })).toMatchObject({ reason: "session-ambiguous" });
  });
});

describe("what it refuses when the fields name no seat or disagree", () => {
  test("a name no live seat has is no-such-seat, and a Desktop id none started is no-such-desktop-session", () => {
    const resolver = createSessionResolver(world(pipeSeat("desk", DESKTOP)));
    expect(resolver.resolve({ seat: "nobody" })).toMatchObject({ reason: "no-such-seat" });
    expect(resolver.resolve({ desktopId: OTHER_DESKTOP })).toMatchObject({
      reason: "no-such-desktop-session",
    });
  });

  test("a seat and a Desktop id that name two seats are ref-mismatch", () => {
    const resolver = createSessionResolver(world(terminalSeat("eli"), pipeSeat("desk", DESKTOP)));
    expect(resolver.resolve({ seat: "eli", desktopId: DESKTOP })).toMatchObject({ reason: "ref-mismatch" });
  });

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
