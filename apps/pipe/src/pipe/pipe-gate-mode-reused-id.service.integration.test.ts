import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { inGateModeSeat } from "./_pipe-gate-mode-scene.ts";
import { FABLE_LAUNCH } from "./_pipe-start-scene.ts";

/*
 * A request id Desktop reuses while the mode it asked for under that id is still open. No answer can then be told to
 * be the mode request's own, so the mode counts as refused when it is asked: a bypass asked for that way is not
 * taken, whatever the other request's answer says. Every case reads whether the launcher kept the session's next
 * `start_session` call to apply at its own word.
 */

const BYPASS = "bypassPermissions";
const ID = "dup";

interface Row {
  readonly name: string;
  /** What Desktop sends under the same id after the bypass, and what the program answers it. */
  readonly second: JsonObject;
  readonly hasSwitches?: boolean;
}

const ROWS: readonly Row[] = [
  { name: "a request of another kind", second: { subtype: "get_context_usage" } },
  { name: "a move to plan", second: { subtype: "set_permission_mode", mode: "plan" } },
  { name: "a move to acceptEdits", second: { subtype: "set_permission_mode", mode: "acceptEdits" } },
  { name: "a model set to the one it already runs", second: { subtype: "set_model", model: FABLE_LAUNCH } },
  {
    name: "a request of another kind, on a seat with no model switch",
    second: { subtype: "get_context_usage" },
    hasSwitches: false,
  },
];

test("success on a reused request id cannot accept a pending bypass, regardless of the second request", async () => {
  for (const row of ROWS) {
    await inGateModeSeat(
      { model: FABLE_LAUNCH, mode: "acceptEdits", hasSwitches: row.hasSwitches ?? true },
      async (seat) => {
        await seat.ask(ID, BYPASS);
        await seat.other(ID, row.second);
        // The first answer is the second request's; the refusal that follows is the bypass's own.
        await seat.answer(ID, "success");
        await seat.answer(ID, "error");
        expect(await seat.canApply(), row.name).toBe(false);
      },
    );
  }
});
