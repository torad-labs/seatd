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

  test("typed with no Enter pressed is told apart from typed and entered", () => {
    expect(meaningOf({ state: "actuated", attempts: 0 }).means).toContain("Enter was not pressed");
    expect(meaningOf({ state: "actuated", attempts: 1 }).means).not.toContain("Enter was not pressed");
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
  test("a draft in the input says the text was left as it is, how to read it, and that submitting it is the sender's choice", () => {
    const { means, next } = meaningOf({ state: "failed", failureKind: "draft-in-input" });
    expect(means).toContain("nothing was typed");
    expect(means).toContain("left as it is");
    expect(next).toContain("seatd submit-draft worker-1");
    expect(next).toContain("presses nothing");
    expect(next).toContain("send again once the input is empty");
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
