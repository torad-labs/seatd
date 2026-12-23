import { expect, test } from "bun:test";
import type { TerminalTurn } from "#adapters/transcripts/terminal-turn.policy.ts";
import { TurnReading } from "#adapters/transcripts/terminal-turn-reading.policy.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";

/* How the shipped profiles say a turn ends, read as the daemon reads a program's transcript with them. */

function read(lines: readonly string[], text: string, program: "claude" | "codex"): TerminalTurn | undefined {
  const rules = builtInProfileOf(program).terminalTurn;
  if (rules === undefined) {
    throw new Error(`the profile of ${program} does not say how a turn ends`);
  }
  const reading = new TurnReading({ text, ordinal: 1 }, rules);
  for (const line of lines) {
    reading.add(line);
  }
  return reading.turn;
}

test("a Claude transcript ends its turn by its own record, or by the one of an interruption", () => {
  const user = (content: unknown): string =>
    JSON.stringify({ type: "user", message: { role: "user", content } });
  const end = JSON.stringify({ type: "system", subtype: "turn_duration" });
  const stopped = user([{ type: "text", text: "[Request interrupted by user]" }]);
  expect(read([user("go"), end], "go", "claude")).toMatchObject({ state: "ended", isInterrupted: false });
  expect(read([user("go"), stopped], "go", "claude")).toMatchObject({ state: "ended", isInterrupted: true });
});

test("a Codex rollout ends its turn by its own record, and its instructions are no input", () => {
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
  const turn = { state: "ended", isOpener: true, reply: "gone", others: [] };
  expect(read([...lines, event("task_complete")], "go", "codex")).toMatchObject({
    ...turn,
    isInterrupted: false,
  });
  expect(read([...lines, event("turn_aborted")], "go", "codex")).toMatchObject({
    ...turn,
    isInterrupted: true,
  });
});
