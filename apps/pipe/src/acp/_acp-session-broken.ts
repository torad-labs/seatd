import type { Trace } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { CONFIG_BROKEN } from "./_acp-session-config-broken.ts";
import type { Invariant } from "./_acp-session-invariants.ts";

/*
 * For the checker's own test (`acp-session-model-checks.service.test.ts`): the hand-built traces kept outside it, each
 * breaking one invariant and nothing else. The model picker's are in `_acp-session-config-broken.ts`; here too is a
 * message sent while a turn ran, with nothing holding it, that `agy` was given only after the turn's result.
 */

const HELD_OUT: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "prompt_end", prompt: 2, ending: "done" },
  result("user-2"),
  { kind: "settled", failure: undefined },
];

const MORE_BROKEN: ReadonlyMap<Invariant, Trace> = new Map<Invariant, Trace>([
  ...CONFIG_BROKEN,
  ["a person's message that can join the running turn is given to agy before that turn ends", HELD_OUT],
]);

export { MORE_BROKEN };
