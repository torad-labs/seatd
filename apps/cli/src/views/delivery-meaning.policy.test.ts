import { describe, expect, test } from "bun:test";
import { deliveryMeaning } from "./delivery-meaning.policy.ts";

const DRAFT_REASON = "draft in the input box: nothing pasted";

function meaningOf(input: {
  readonly state: string;
  readonly attempts?: number;
  readonly failureReason?: string;
}): { readonly means: string; readonly next: string } {
  const meaning = deliveryMeaning({
    state: input.state,
    attempts: input.attempts ?? 0,
    failureReason: input.failureReason,
    recipient: "worker-1",
  });
  return { means: meaning.means ?? "", next: meaning.next ?? "" };
}

describe("what a delivery's state tells the one who sent it", () => {
  test("queued is an acceptance: it says nothing was typed yet and never says delivered", () => {
    const { means } = meaningOf({ state: "queued" });
    expect(means).toContain("accepted");
    expect(means).toContain("nothing typed yet");
    expect(means).not.toContain("delivered");
  });

  test("only confirmed says delivered", () => {
    expect(meaningOf({ state: "confirmed", attempts: 1 }).means).toContain("delivered");
    for (const state of ["queued", "actuating", "actuated", "unverifiable", "failed"]) {
      expect(meaningOf({ state, attempts: 1, failureReason: "submit threw" }).means).not.toContain(
        "delivered",
      );
    }
  });

  test("typed with no Enter pressed is told apart from typed and entered", () => {
    expect(meaningOf({ state: "actuated", attempts: 0 }).means).toContain("Enter was not pressed");
    expect(meaningOf({ state: "actuated", attempts: 1 }).means).not.toContain("Enter was not pressed");
  });

  test("an unverifiable message is never called safe to send again, and points at the seat's screen", () => {
    const { means, next } = meaningOf({ state: "unverifiable", attempts: 1 });
    expect(means).not.toContain("safe");
    expect(next).toContain("seatd read-screen worker-1");
  });

  test("a message that failed on a draft says the draft was left as it is, and how to read and submit it", () => {
    const { means, next } = meaningOf({ state: "failed", failureReason: DRAFT_REASON });
    expect(means).toContain("nothing was typed");
    expect(means).toContain("left as it is");
    expect(next).toContain("seatd read-screen worker-1");
    expect(next).toContain("seatd submit-draft worker-1");
  });

  test("a failure the daemon says pasted nothing is safe to send again", () => {
    for (const failureReason of [
      "input box hidden: nothing pasted",
      "input box never shown: nothing pasted",
    ]) {
      expect(meaningOf({ state: "failed", failureReason }).means).toContain("sending it again is safe");
    }
  });

  test("a failure that may have typed something is given no meaning it has not earned", () => {
    expect(meaningOf({ state: "failed", failureReason: "submit threw" })).toEqual({ means: "", next: "" });
  });
});
