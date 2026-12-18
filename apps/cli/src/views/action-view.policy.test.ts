import { describe, expect, test } from "bun:test";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { queuedBlock } from "./message-view.policy.ts";
import { sessionBlock } from "./session-view.policy.ts";
import { outputLogBlock } from "./terminal-tools-view.policy.ts";

const PLAIN: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const ASCII: Look = { ...PLAIN, isAscii: true };

function textOf(block: Block): string[] {
  return block.map((line) => plainText(line).trimEnd());
}

const inspection: SessionInspection = {
  seat: "w",
  state: "ambiguous",
  reason: "two sessions are open",
  selection: "sel-1",
  coverage: "scope",
  sessionId: null,
  candidates: [
    { sessionId: "s-a", path: "/x/a.jsonl" },
    { sessionId: "s-b", path: "/x/b.jsonl" },
  ],
};

describe("an action's line", () => {
  test("an accepted message says it is not delivered yet, then its id, its state and where its verdict is read", () => {
    expect(
      textOf(queuedBlock({ seat: "keys", result: { messageId: "m1", state: "queued" }, look: PLAIN })),
    ).toEqual([
      "✓ accepted a message for keys; not delivered yet",
      "  message  m1",
      "  state    queued",
      "  verdict  seatd delivery-status m1",
    ]);
  });

  test("is drawn in ASCII when asked", () => {
    expect(textOf(outputLogBlock({ seat: "a", outputLog: "/l" }, ASCII))).toEqual([
      "+ logging the output of a",
      "  path  /l",
    ]);
  });
});

describe("sessionInspect", () => {
  test("numbers its candidates and says how to bind one with the selection it was made against", () => {
    expect(textOf(sessionBlock({ verb: "sessionInspect", result: inspection, look: PLAIN }))).toEqual([
      "✓ inspected the session of w",
      "  state      ambiguous",
      "  reason     two sessions are open",
      "  coverage   scope",
      "  selection  sel-1",
      "candidates",
      "  #  session  path",
      "  1  s-a      /x/a.jsonl",
      "  2  s-b      /x/b.jsonl",
      "  → seatd session-bind w <session> sel-1",
    ]);
  });

  test("a bind says which session the seat is bound to", () => {
    const bound = { ...inspection, state: "bound" as const, sessionId: "s-a", candidates: [] };
    expect(textOf(sessionBlock({ verb: "sessionBind", result: bound, look: PLAIN }))[0]).toBe(
      "✓ bound w to session s-a",
    );
  });
});
