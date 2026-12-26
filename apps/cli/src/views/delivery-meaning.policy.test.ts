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
    waitsFor: "unknown",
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
  test("every route calls queued messages accepted and only confirmed ones delivered", () => {
    for (const route of ROUTES) {
      const queued = meaningOf({ state: "queued", route });
      expect(queued.means, route).toContain("accepted");
      expect(queued.means, route).toContain("nothing sent to it yet");
      expect(queued.means, route).not.toContain("delivered");
      expect(meaningOf({ state: "confirmed", attempts: 1, route }).means, route).toContain("delivered");
      for (const state of UNDELIVERED) {
        expect(meaningOf({ state, attempts: 1, route }).means, `${route} ${state}`).not.toContain(
          "delivered",
        );
      }
      expect(meaningOf({ state: "unverifiable", attempts: 1, route }).means, route).not.toContain("safe");
    }
  });

  test("terminal wording follows the observed input, not just the state name", () => {
    expect(meaningOf({ state: "actuating" }).means).toContain("input box to be drawn");
    // No Enter counted covers a paste the loop did not see and a daemon that stopped mid-turn, after which
    // seatd knows neither whether it pasted nor whether it pressed Enter.
    for (const state of ["actuated", "unverifiable"] as const) {
      const unseen = meaningOf({ state, attempts: 0 });
      expect(unseen.means, state).toContain("never have been typed");
      expect(unseen.means, state).not.toMatch(NOT_PRESSED);
      expect(unseen.next, state).toContain("seatd read-screen worker-1");
    }
    expect(meaningOf({ state: "actuated", attempts: 0 }).means).toContain("did not see this message entered");
    expect(meaningOf({ state: "actuated", attempts: 1 }).means).toContain("typed and entered");
    expect(meaningOf({ state: "unverifiable", attempts: 1 }).next).toContain("seatd read-screen worker-1");
  });
});

describe("a message that was not typed", () => {
  test("nonterminal deliveries never imply typing and a pipe never offers a screen", () => {
    for (const route of ["channel", "pipe"] as const) {
      for (const state of ["actuating", "actuated", "unverifiable"] as const) {
        for (const attempts of [0, 1]) {
          const { means } = meaningOf({ state, attempts, route });
          const label = `${route} ${state} ${attempts}`;
          expect(means, label).not.toMatch(TYPED_WORDS);
          expect(means, label).not.toMatch(WENT);
        }
      }
    }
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

describe("a message that waits", () => {
  test("says nothing was sent, that it goes by itself, and never to send it again", () => {
    for (const waitsFor of [
      "modal-held",
      "draft-in-input",
      "draft-in-composer",
      "input-not-shown",
      "terminal-unreachable",
    ]) {
      const { means, next } = meaningOf({ state: "queued", waitsFor });
      expect(means, waitsFor).toContain("nothing was sent, and the message goes by itself");
      expect(`${means} ${next}`, waitsFor).not.toContain("again");
    }
    for (const waitsFor of ["launcher-busy", "launcher-not-asking"]) {
      const { means, next } = meaningOf({ state: "queued", route: "pipe", waitsFor });
      expect(means, waitsFor).toContain("nothing was sent");
      expect(next, waitsFor).toBe("");
    }
    expect(meaningOf({ state: "actuating", waitsFor: "modal-held" }).means).toContain("dialog");
    expect(meaningOf({ state: "queued", waitsFor: "draft-in-input" }).next).toContain(
      "seatd submit-draft worker-1",
    );
  });

  test("a screen with no known input says the message fails if its text stays, and how to type instead", () => {
    const { means, next } = meaningOf({ state: "queued", waitsFor: "screen-holds-text" });
    expect(means).toContain("fails if the text stays");
    expect(next).toContain("seatd type worker-1");
  });
});

describe("why a message failed", () => {
  test("only a real input draft offers submit-draft; text in a composer or an unrecognized input is left alone", () => {
    const input = meaningOf({ state: "failed", failureKind: "draft-in-input" });
    const composer = meaningOf({ state: "failed", failureKind: "draft-in-composer" });
    for (const [where, { means }] of Object.entries({ input, composer })) {
      expect(means, where).toContain("nothing was typed");
      expect(means, where).toContain("left as it is");
    }
    expect(input.next).toContain("seatd submit-draft worker-1");
    expect(input.next).toContain("presses nothing");
    expect(input.next).toContain("send again once the input is empty");
    expect(composer.next).toContain("seatd read-screen worker-1");
    expect(composer.next).not.toContain("submit-draft");

    const { means, next } = meaningOf({ state: "failed", failureKind: "screen-holds-text" });
    expect(means).toContain("nothing was typed");
    expect(means).toContain("no input box");
    expect(means).not.toContain("draft");
    expect(next).toContain("seatd type worker-1");
    expect(next).not.toContain("submit-draft");
  });

  test("a message somebody took back is said to be over, and nobody is told to send it again", () => {
    const { means, next } = meaningOf({ state: "failed", route: "pipe", failureKind: "withdrawn" });
    expect(means).toContain("taken back before anything of it was sent");
    expect(`${means} ${next}`).not.toContain("again");
  });

  test("a launcher not asking or an input not shown makes another send safe", () => {
    const { means, next } = meaningOf({ state: "failed", failureKind: "launcher-not-asking" });
    expect(means).toContain("nothing was written");
    expect(means).toContain("sending again is safe");
    expect(next).toBe("");
    for (const failureKind of ["input-hidden", "input-not-shown"] as const) {
      expect(meaningOf({ state: "failed", failureKind }).means).toContain("sending it again is safe");
    }
    // A failure of unknown kind could have typed something: never advise trying again.
    expect(meaningOf({ state: "failed", attempts: 1, failureKind: "unknown" })).toEqual({
      means: "",
      next: "",
    });
  });
});
