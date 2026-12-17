import { cardIdOf, framesOf } from "./_acp-model-trace.ts";
import type { ModelWorld } from "./_acp-model-world.ts";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * What a quiet-model run reached, for its coverage check: each operation the lead named taking effect (Desktop still
 * listening for its own; `agy` gone for an exit; a card shown for a start-session approval), and each state check
 * having something to check (a person's turn open, a card open, none open).
 */

function isStartSessionCard(line: JsonRecord): boolean {
  const toolName = stringField(recordField(line, "request"), "tool_name");
  return cardIdOf(line) !== undefined && toolName === START_SESSION;
}

/** Adds to `reached` what the operation `op` just applied to `world` reached. */
function noteReached(reached: Set<string>, world: ModelWorld, op: QuietOp): void {
  const { trace, isInputClosed } = world;
  const view = desktopViewOf(trace);
  const isListening = !isInputClosed;
  const marks: [string, boolean][] = [
    ["a Stop", op.kind === "interrupt" && isListening],
    ["agy exits", op.kind === "exit" && trace.some((event) => event.kind === "exited")],
    ["a mode change", op.kind === "mode" && isListening],
    ["a start-session card", op.kind === "start_session" && framesOf(trace).some(isStartSessionCard)],
    ["a drain", op.kind === "drain" && isListening],
    ["a close mid-run", op.kind === "close_input"],
    ["a person's turn open", isListening && view.personTurn !== undefined],
    ["a card open", isListening && view.cards.size > 0],
    ["no card open", isListening && view.cards.size === 0 && view.told !== undefined],
  ];
  for (const [name, isReached] of marks) {
    if (isReached) {
      reached.add(name);
    }
  }
}

export { noteReached };
