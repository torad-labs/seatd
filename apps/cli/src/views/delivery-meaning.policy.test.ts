import { describe, expect, test } from "bun:test";
import { deliveryMeaning } from "./delivery-meaning.policy.ts";

type Facts = Parameters<typeof deliveryMeaning>[0];

function meaningOf(input: Partial<Facts> & Pick<Facts, "state">): {
  readonly means: string;
  readonly next: string;
} {
  const meaning = deliveryMeaning({
    attempts: 0,
    route: "terminal",
    failureKind: "unknown",
    recipient: "worker-1",
    ...input,
  });
  return { means: meaning.means ?? "", next: meaning.next ?? "" };
}

/** Words that say a key reached the seat's terminal. */
const TYPED_WORDS = /typed|Enter|pasted|input/u;
/** A claim that no Enter reached the seat, which seatd cannot make for a row a restart interrupted. */
const NOT_PRESSED = /not pressed|was not entered/u;
/** A claim that a message went to the seat's program, which seatd cannot make once a send threw or a restart cut it short. */
const WENT = /after it was|^sent|^handed/u;
/** Words that say how a message travelled. */
const TRAVEL_WORDS = /typed|Enter|pasted|channel|line/u;

const ROUTES = ["terminal", "channel", "pipe", "unknown"] as const;
const UNDELIVERED = ["queued", "actuating", "actuated", "unverifiable", "failed"] as const;

describe("what a delivery's state tells the one who sent it", () => {
  test("queued is an acceptance on every route: nothing has reached the seat, and it is never called delivered", () => {
    for (const route of ROUTES) {
      const { means } = meaningOf({ state: "queued", route });
      expect(means).toContain("accepted");
      expect(means).toContain("nothing sent to it yet");
      expect(means).not.toContain("delivered");
    }
  });

  test("only confirmed says delivered, on every route", () => {
    for (const route of ROUTES) {
      expect(meaningOf({ state: "confirmed", attempts: 1, route }).means).toContain("delivered");
      for (const state of UNDELIVERED) {
        expect(meaningOf({ state, attempts: 1, route }).means).not.toContain("delivered");
      }
    }
  });

  test("a typed message seatd did not see entered is told apart from one it did, and is not said to be unsent", () => {
    // No Enter counted covers a paste the loop did not see and a daemon that stopped mid-turn, after which
    // seatd knows neither whether it pasted nor whether it pressed Enter.
    const unseen = meaningOf({ state: "actuated", attempts: 0 });
    expect(unseen.means).toContain("did not see this message entered");
    expect(unseen.means).not.toMatch(NOT_PRESSED);
    expect(unseen.next).toContain("seatd read-screen worker-1");
    expect(meaningOf({ state: "actuated", attempts: 1 }).means).toContain("typed and entered");
  });

  test("a typed message seatd did not see entered may never have been typed, whether or not its transcript window has run out", () => {
    for (const state of ["actuated", "unverifiable"] as const) {
      const unseen = meaningOf({ state, attempts: 0 });
      expect(unseen.means).toContain("never have been typed");
      expect(unseen.means).not.toMatch(NOT_PRESSED);
      expect(unseen.next).toContain("seatd read-screen worker-1");
    }
  });

  test("a message at the seat may be waiting for its input box to be drawn", () => {
    expect(meaningOf({ state: "actuating" }).means).toContain("input box to be drawn");
  });

  test("an unverifiable message is never called safe to send again, and a typed one points at the seat's screen", () => {
    for (const route of ROUTES) {
      expect(meaningOf({ state: "unverifiable", attempts: 1, route }).means).not.toContain("safe");
    }
    expect(meaningOf({ state: "unverifiable", attempts: 1 }).next).toContain("seatd read-screen worker-1");
  });
});

describe("a message that was not typed", () => {
  test("one sent over the program's channel or handed to a pipe seat is never said to be typed, entered or pasted", () => {
    for (const route of ["channel", "pipe"] as const) {
      for (const state of ["actuating", "actuated", "unverifiable"] as const) {
        for (const attempts of [0, 1]) {
          const { means } = meaningOf({ state, attempts, route });
          expect(means).not.toMatch(TYPED_WORDS);
        }
      }
    }
  });

  test("one whose turn is over is never said to have gone: a send that threw or a restart leaves that unknown", () => {
    for (const route of ["channel", "pipe"] as const) {
      for (const state of ["actuated", "unverifiable"] as const) {
        expect(meaningOf({ state, attempts: 0, route }).means).not.toMatch(WENT);
      }
    }
  });

  test("a pipe seat has no screen, so nothing points at one", () => {
    for (const state of [...UNDELIVERED, "confirmed"]) {
      for (const attempts of [0, 1]) {
        expect(meaningOf({ state, attempts, route: "pipe" }).next).not.toContain("read-screen");
      }
    }
  });

  test("a daemon that names no route is given no account of how the message travelled", () => {
    for (const state of ["actuating", "actuated", "unverifiable"] as const) {
      const { means, next } = meaningOf({ state, attempts: 1, route: "unknown" });
      expect(means).not.toMatch(TRAVEL_WORDS);
      expect(next).toBe("");
    }
  });
});

describe("why a message failed", () => {
  test("a draft in the input box says the text was left as it is, and how to look at it with nothing pressed", () => {
    const { means, next } = meaningOf({ state: "failed", failureKind: "draft-in-input" });
    expect(means).toContain("nothing was typed");
    expect(means).toContain("left as it is");
    expect(next).toContain("seatd submit-draft worker-1");
    expect(next).toContain("presses nothing");
    expect(next).toContain("send again once the input is empty");
  });

  test("a draft in a composer is read on the screen: submit-draft does not serve a program that draws no box", () => {
    const { means, next } = meaningOf({ state: "failed", failureKind: "draft-in-composer" });
    expect(means).toContain("nothing was typed");
    expect(means).toContain("left as it is");
    expect(next).toContain("seatd read-screen worker-1");
    expect(next).not.toContain("submit-draft");
  });

  test("a launcher not asking says nothing was written and sending again is safe", () => {
    const { means, next } = meaningOf({ state: "failed", failureKind: "launcher-not-asking" });
    expect(means).toContain("nothing was written");
    expect(means).toContain("sending again is safe");
    expect(next).toBe("");
  });

  test("a program with no known input is not said to hold a draft, and is pointed at typing into it as it is", () => {
    const { means, next } = meaningOf({ state: "failed", failureKind: "screen-holds-text" });
    expect(means).toContain("nothing was typed");
    expect(means).toContain("no input box");
    expect(means).not.toContain("draft");
    expect(next).toContain("seatd type worker-1");
    expect(next).not.toContain("submit-draft");
  });

  test("an input that was hidden or never drawn typed nothing, so sending again is safe", () => {
    for (const failureKind of ["input-hidden", "input-not-shown"] as const) {
      expect(meaningOf({ state: "failed", failureKind }).means).toContain("sending it again is safe");
    }
  });

  test("a failure the daemon gave no kind for may have typed something, so it is given no meaning", () => {
    expect(meaningOf({ state: "failed", attempts: 1, failureKind: "unknown" })).toEqual({
      means: "",
      next: "",
    });
  });
});
