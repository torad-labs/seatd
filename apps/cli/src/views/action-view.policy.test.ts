import { describe, expect, test } from "bun:test";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { parseCommandLine } from "../cli/command-line.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { sessionBlock } from "./session-view.policy.ts";

const PLAIN: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };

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

describe("sessionInspect", () => {
  test("numbers its candidates and says how to bind one with the selection it was made against", () => {
    const lines = textOf(sessionBlock({ verb: "sessionInspect", result: inspection, look: PLAIN }));
    expect(lines).toEqual([
      "✓ inspected the session of w",
      "  state      ambiguous",
      "  reason     two sessions are open",
      "  coverage   scope",
      "  selection  sel-1",
      "candidates",
      "  #  session  path",
      "  1  s-a      /x/a.jsonl",
      "  2  s-b      /x/b.jsonl",
      "  → seatd sessionBind w <session> sel-1",
    ]);
    const first = inspection.candidates[0]?.sessionId ?? "";
    const hint = lines.at(-1) ?? "";
    const argv = hint.replace("  → seatd ", "").replace("<session>", first).split(" ");
    expect(parseCommandLine({ argv, cwd: "/" })).toMatchObject({
      kind: "run",
      command: {
        name: "sessionBind",
        seat: inspection.seat,
        sessionId: first,
        selection: inspection.selection,
      },
    });
    const bound = { ...inspection, state: "bound" as const, sessionId: first, candidates: [] };
    expect(textOf(sessionBlock({ verb: "sessionBind", result: bound, look: PLAIN }))[0]).toBe(
      "✓ bound w to session s-a",
    );
  });
});
