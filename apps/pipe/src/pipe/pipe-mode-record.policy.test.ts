import { describe, expect, test } from "bun:test";
import {
  type ModeRecord,
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";

/*
 * The mode a replacement program is started in, as each thing asked, answered and said leaves it, read in the order
 * it came. A request counts by its outcome: a refused or unanswered one changes nothing, unless it could only
 * restrict the session (to plan, or off a settled bypass). No mode at all means the first launch's own argv.
 */

type Event =
  | readonly ["ask", string, string]
  | readonly ["accept", string]
  | readonly ["refuse", string]
  | readonly ["said", string]
  | readonly ["carry"];

function after(record: ModeRecord, event: Event): ModeRecord {
  const [kind, first, second] = event;
  if (kind === "ask") {
    return modeRequested(record, first, second);
  }
  if (kind === "accept") {
    return modeAnswered(record, first, true);
  }
  if (kind === "refuse") {
    return modeAnswered(record, first, false);
  }
  if (kind === "said") {
    return modeSaid(record, first);
  }
  return modeCarried(record);
}

interface Row {
  readonly name: string;
  readonly launched: string | undefined;
  readonly events: readonly Event[];
  /** The mode the next replacement is started in. */
  readonly carried: string | undefined;
}

const ROWS: readonly Row[] = [
  { name: "nothing asked: the launch's own argv", launched: "default", events: [], carried: undefined },
  {
    name: "accepted",
    launched: "default",
    events: [
      ["ask", "a", "acceptEdits"],
      ["accept", "a"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "refused",
    launched: "default",
    events: [
      ["ask", "a", "acceptEdits"],
      ["refuse", "a"],
    ],
    carried: undefined,
  },
  {
    name: "unanswered counts as refused",
    launched: "default",
    events: [["ask", "a", "acceptEdits"]],
    carried: undefined,
  },
  {
    name: "to plan, refused: kept",
    launched: "default",
    events: [
      ["ask", "a", "plan"],
      ["refuse", "a"],
    ],
    carried: "plan",
  },
  { name: "to plan, unanswered: kept", launched: undefined, events: [["ask", "a", "plan"]], carried: "plan" },
  {
    name: "off a launch's bypass, refused: kept",
    launched: "bypassPermissions",
    events: [
      ["ask", "a", "default"],
      ["refuse", "a"],
    ],
    carried: "default",
  },
  {
    name: "off an accepted bypass, refused: kept",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["accept", "a"],
      ["ask", "b", "default"],
      ["refuse", "b"],
    ],
    carried: "default",
  },
  {
    name: "out of plan, refused: plan",
    launched: "default",
    events: [
      ["ask", "a", "plan"],
      ["accept", "a"],
      ["ask", "b", "default"],
      ["refuse", "b"],
    ],
    carried: "plan",
  },
  {
    name: "a refusal goes back to what the program said",
    launched: "default",
    events: [
      ["said", "acceptEdits"],
      ["ask", "a", "bypassPermissions"],
      ["refuse", "a"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "what the program says stands over a request before it, whatever its answer",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["said", "acceptEdits"],
      ["refuse", "a"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "an acceptance after the program said another mode is the later word",
    launched: "bypassPermissions",
    events: [
      ["ask", "a", "default"],
      ["said", "bypassPermissions"],
      ["accept", "a"],
    ],
    carried: "default",
  },
  {
    name: "what the program says after an acceptance is the later word",
    launched: "default",
    events: [
      ["ask", "a", "plan"],
      ["accept", "a"],
      ["said", "acceptEdits"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "what the program says after a move to plan was asked stands, when plan is then refused",
    launched: "bypassPermissions",
    events: [
      ["ask", "a", "plan"],
      ["said", "acceptEdits"],
      ["refuse", "a"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "what the program says after a move to plan was asked stands, when plan is never answered",
    launched: "bypassPermissions",
    events: [
      ["ask", "a", "plan"],
      ["said", "acceptEdits"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "two asked, the first refused: the second stands on the mode before the first",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["ask", "b", "acceptEdits"],
      ["refuse", "a"],
      ["refuse", "b"],
    ],
    carried: undefined,
  },
  {
    name: "two asked, the first refused, the second accepted",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["ask", "b", "acceptEdits"],
      ["refuse", "a"],
      ["accept", "b"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "a bypass only asked for is no bypass to move off: both refused, the mode before both",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["ask", "b", "acceptEdits"],
      ["refuse", "b"],
      ["refuse", "a"],
    ],
    carried: undefined,
  },
  {
    name: "off a bypass accepted while the move off it waits, refused: kept",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["ask", "b", "acceptEdits"],
      ["accept", "a"],
      ["refuse", "b"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "an answer that comes after the program was replaced changes nothing",
    launched: "default",
    events: [["ask", "a", "bypassPermissions"], ["carry"], ["accept", "a"]],
    carried: undefined,
  },
  {
    name: "a carried mode is the next program's launch: a refusal goes back to it",
    launched: "bypassPermissions",
    events: [["ask", "a", "plan"], ["accept", "a"], ["carry"], ["ask", "b", "default"], ["refuse", "b"]],
    carried: "plan",
  },
  {
    name: "an answer to a request never asked changes nothing",
    launched: "default",
    events: [
      ["accept", "z"],
      ["refuse", "z"],
    ],
    carried: undefined,
  },
  {
    name: "a request asked again under the same id leaves the earlier one refused: a bypass is dropped",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["ask", "a", "acceptEdits"],
      ["refuse", "a"],
    ],
    carried: undefined,
  },
  {
    name: "a request asked again under the same id leaves the earlier one refused: a move to plan is kept",
    launched: "default",
    events: [
      ["ask", "a", "plan"],
      ["ask", "a", "bypassPermissions"],
      ["refuse", "a"],
    ],
    carried: "plan",
  },
];

describe("the mode a replacement is started in, after", () => {
  test.each(ROWS)("$name", (row) => {
    const record = row.events.reduce(after, newModeRecord(row.launched));
    expect(modeCarried(record).carried).toBe(row.carried);
  });

  test.each([
    { name: "a bypass is not the replacement's", first: "bypassPermissions", carried: undefined },
    { name: "a move to plan is still asked of the replacement", first: "plan", carried: "plan" },
  ])(
    "unanswered requests are kept in bounded number, the one dropped for room settled as refused: $name",
    (row) => {
      const kept = 32;
      let record = modeRequested(newModeRecord("default"), "first", row.first);
      for (let asked = 0; asked < kept; asked += 1) {
        record = modeRequested(record, `later-${asked}`, "acceptEdits");
      }
      expect(record.open).toHaveLength(kept);
      // Its answer, coming late, changes nothing.
      expect(modeAnswered(record, "first", true)).toBe(record);
      expect(modeCarried(record).carried).toBe(row.carried);
    },
  );
});
