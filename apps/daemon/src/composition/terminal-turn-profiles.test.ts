import { expect, test } from "bun:test";

import { TurnReading } from "#adapters/transcripts/terminal-turn-reading.policy.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";

/* How the shipped profiles say a turn ends, read as the daemon reads a program's transcript with them. */

test("each shipped profile distinguishes its own completion and interruption records from a running turn", () => {
  const user = (content: unknown): string =>
    JSON.stringify({ type: "user", message: { role: "user", content } });
  const end = JSON.stringify({ type: "system", subtype: "turn_duration" });
  const stopped = user([{ type: "text", text: "[Request interrupted by user]" }]);

  const message = (role: string, text: string): string =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role, content: [{ type: "input_text", text }] },
    });
  const event = (type: string): string => JSON.stringify({ type: "event_msg", payload: { type } });
  const lines = [
    message("user", "# AGENTS.md instructions"),
    JSON.stringify({ type: "turn_context", payload: {} }),
    message("user", "go"),
    message("assistant", "gone"),
  ];
  for (const [program, opening, completed, interrupted, reply] of [
    ["claude", [user("go")], end, stopped, {}],
    [
      "codex",
      lines,
      event("task_complete"),
      event("turn_aborted"),
      { isOpener: true, reply: "gone", others: [] },
    ],
  ] as const) {
    const rules = builtInProfileOf(program).terminalTurn;
    if (rules === undefined) {
      throw new Error(`the profile of ${program} does not say how a turn ends`);
    }
    for (const [last, isInterrupted] of [
      [completed, false],
      [interrupted, true],
    ] as const) {
      const reading = new TurnReading({ text: "go", ordinal: 1 }, rules);
      for (const line of opening) {
        reading.add(line);
      }
      expect(reading.turn, program).toMatchObject({ state: "running", isInterrupted: false, ...reply });
      reading.add(last);
      expect(reading.turn, `${program}: ${last}`).toMatchObject({ state: "ended", isInterrupted, ...reply });
    }
  }
});
