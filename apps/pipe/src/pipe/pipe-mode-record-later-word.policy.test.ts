import { describe, expect, test } from "bun:test";
import {
  type ModeRecord,
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  modeUnanswerable,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";

/*
 * Which word stands when several are open at once. An acceptance stands over every request asked before the accepted
 * one; a mode the program says it is still in is no new word; a refused bypass is no restriction; and a request no
 * answer can be matched to counts as refused when it comes.
 */

type Event =
  | readonly ["ask", string, string]
  | readonly ["accept", string]
  | readonly ["refuse", string]
  | readonly ["said", string]
  | readonly ["unmatched", string];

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
  return modeUnanswerable(record, first);
}

interface Row {
  readonly name: string;
  readonly launched: string;
  readonly events: readonly Event[];
  readonly carried: string | undefined;
}

const ROWS: readonly Row[] = [
  {
    name: "an acceptance stands over an earlier move to plan left unanswered",
    launched: "default",
    events: [
      ["ask", "a", "plan"],
      ["ask", "b", "acceptEdits"],
      ["accept", "b"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "an acceptance stands over an earlier move to plan refused after it",
    launched: "acceptEdits",
    events: [
      ["ask", "a", "plan"],
      ["ask", "b", "default"],
      ["accept", "b"],
      ["refuse", "a"],
    ],
    carried: "default",
  },
  {
    name: "an accepted bypass is not undone by an earlier request left unanswered",
    launched: "default",
    events: [
      ["ask", "a", "acceptEdits"],
      ["ask", "b", "bypassPermissions"],
      ["accept", "b"],
    ],
    carried: "bypassPermissions",
  },
  {
    name: "a move off an accepted bypass asked after it is still kept when refused",
    launched: "default",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["ask", "b", "default"],
      ["accept", "a"],
      ["refuse", "b"],
    ],
    carried: "default",
  },
  {
    name: "a refused bypass in a session launched in bypass leaves the launch's own argv",
    launched: "bypassPermissions",
    events: [
      ["ask", "a", "bypassPermissions"],
      ["refuse", "a"],
    ],
    carried: undefined,
  },
  {
    name: "the mode the program says it is still in does not drop a move off bypass refused after it",
    launched: "bypassPermissions",
    events: [
      ["ask", "a", "default"],
      ["said", "bypassPermissions"],
      ["refuse", "a"],
    ],
    carried: "default",
  },
  {
    name: "a mode the program moved to does drop a move to plan refused after it",
    launched: "default",
    events: [
      ["ask", "a", "plan"],
      ["said", "acceptEdits"],
      ["refuse", "a"],
    ],
    carried: "acceptEdits",
  },
  {
    name: "a bypass no answer can be matched to changes nothing",
    launched: "default",
    events: [["unmatched", "bypassPermissions"]],
    carried: undefined,
  },
  {
    name: "a move to plan no answer can be matched to is still kept",
    launched: "default",
    events: [["unmatched", "plan"]],
    carried: "plan",
  },
  {
    name: "a move off bypass no answer can be matched to is still kept",
    launched: "bypassPermissions",
    events: [["unmatched", "default"]],
    carried: "default",
  },
  {
    name: "the mode the program says it was launched in leaves the launch's own argv",
    launched: "bypassPermissions",
    events: [["said", "bypassPermissions"]],
    carried: undefined,
  },
];

describe("the mode a replacement is started in, when", () => {
  test.each(ROWS)("$name", (row) => {
    const record = row.events.reduce(after, newModeRecord(row.launched));
    expect(modeCarried(record).carried).toBe(row.carried);
  });
});

describe("the program a record is of", () => {
  test("is the next one each time a replacement starts, so an answer can be told to be an earlier program's", () => {
    const first = newModeRecord("default");
    const second = modeCarried(modeRequested(first, "a", "plan"));
    expect([first.program, second.program, modeCarried(second).program]).toEqual([0, 1, 2]);
  });

  test("is the same one whatever is asked, answered or said meanwhile", () => {
    const events: readonly Event[] = [
      ["ask", "a", "plan"],
      ["said", "acceptEdits"],
      ["accept", "a"],
      ["unmatched", "default"],
    ];
    expect(events.reduce(after, newModeRecord("default")).program).toBe(0);
  });
});
