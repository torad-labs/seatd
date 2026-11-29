import { describe, expect, test } from "bun:test";
import { EARLIER_SEAT, knownSessionWorld, LATER_SEAT } from "./_transcript-known-session.ts";
import { withHome } from "./_transcript-locator-fixtures.ts";

describe("a process bound to a session by its own start leaves a later rollout to its neighbour, after its exit as while it ran", () => {
  test("A, bound by its own start, exits after RB was begun: RB is B's, and B's session is recorded, though A's seat now pins a later process's session", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: true, launch: "fresh" });
      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      expect(world.pins.get(EARLIER_SEAT)).toBe("ra");
      const rolloutB = world.startLater();
      world.exitEarlier();
      const rolloutA2 = world.restartEarlier();

      expect(world.lookAt(LATER_SEAT)).toBe(rolloutB);
      expect(world.pins.get(LATER_SEAT)).toBe("rb");
      expect(world.lookAt(EARLIER_SEAT)).toBe(rolloutA2);
    });
  });

  test("A, whose own look found RA but whose seat never records it, as for a process the host's spawn verb started: RB is B's while A runs and after it exits", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: false, launch: "fresh" });
      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      const rolloutB = world.startLater();

      expect(world.lookAt(LATER_SEAT)).toBe(rolloutB);
      world.exitEarlier();
      expect(world.lookAt(LATER_SEAT)).toBe(rolloutB);
      expect(world.pins.size).toBe(0);
    });
  });
});

describe("a process bound to a session by its launch, or never looked at, and the rollout of a neighbour begun in its window", () => {
  test("A, launched resuming RA's session and never looked at, exits after RB was begun: RB is B's, though A's seat pins nothing now", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: false, launch: "resuming RA" });
      const rolloutB = world.startLater();

      expect(world.lookAt(LATER_SEAT)).toBe(rolloutB);
      world.exitEarlier();
      world.pins.delete(EARLIER_SEAT);
      expect(world.lookAt(LATER_SEAT)).toBe(rolloutB);
    });
  });

  test("A, never looked at while it ran, exits after RB was begun: it could have begun RB, so B has no rollout and records none", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: true, launch: "fresh" });
      world.startLater();
      world.exitEarlier();

      expect(world.lookAt(LATER_SEAT)).toBeUndefined();
      expect(world.pins.has(LATER_SEAT)).toBe(false);
    });
  });
});

describe("a session a process bound to is shared with no one, while it ran or after", () => {
  test("A's seat resumed into the session A was in finds its pinned rollout: an exited process's session is shared with no one", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: true, launch: "fresh" });
      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      world.exitEarlier();
      world.resumeEarlier();

      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
    });
  });

  test("B, pinned to the session A's own look found A in, has no rollout while A runs, and has it once A has exited", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: false, launch: "fresh" });
      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      world.startLater();
      world.pins.set(LATER_SEAT, "ra");

      expect(world.lookAt(LATER_SEAT)).toBeUndefined();
      world.exitEarlier();
      expect(world.lookAt(LATER_SEAT)).toBe(world.rolloutA);
    });
  });
});

describe("a seat's declaration binds no process to the session it pins, whichever way it was started", () => {
  test("A, started fresh under its seat's pin, has the pinned rollout as its transcript, and contends by its start for QA and RB, after its exit as while it runs", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: true, launch: "fresh under a pin of RA" });
      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      world.startLater();
      world.writeEarlierOwn();

      expect(world.lookAt(LATER_SEAT)).toBeUndefined();
      world.exitEarlier();
      expect(world.lookAt(LATER_SEAT)).toBeUndefined();
      expect(world.pins.has(LATER_SEAT)).toBe(false);
    });
  });

  test("A, started fresh under its seat's pin, runs on after its seat is undeclared: B has no rollout and records none", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: true, launch: "fresh under a pin of RA" });
      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      world.startLater();
      world.writeEarlierOwn();
      world.undeclareEarlier();

      expect(world.lookAt(LATER_SEAT)).toBeUndefined();
      expect(world.pins.has(LATER_SEAT)).toBe(false);
    });
  });
});

describe("a process launched resuming the session its seat pins keeps it from a neighbour pinned to it", () => {
  test("A, launched resuming the session its seat pins, never shares it with B, which was started fresh under a pin of it: A has the rollout and B has none", () => {
    withHome((homeDir) => {
      const world = knownSessionWorld(homeDir, { isRecorded: false, launch: "resuming RA" });
      world.startLater();
      world.pins.set(LATER_SEAT, "ra");

      expect(world.lookAt(EARLIER_SEAT)).toBe(world.rolloutA);
      expect(world.lookAt(LATER_SEAT)).toBeUndefined();
    });
  });
});
