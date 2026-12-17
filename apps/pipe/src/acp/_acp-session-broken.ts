import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { answer, result } from "./_acp-model-trace-lines.ts";
import { CONFIG_BROKEN } from "./_acp-session-config-broken.ts";
import type { Invariant } from "./_acp-session-invariants.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * For the checker's own test (`acp-session-model-checks.service.test.ts`): the hand-built traces kept outside it, each
 * breaking one invariant and nothing else. The model picker's are in `_acp-session-config-broken.ts`; here too is a
 * message sent while a turn ran, with nothing holding it, that `agy` was given only after the turn's result, and a
 * Send now answered `applied` whose message `agy` was given after one waiting before it, and a message sent after
 * a change of effort that `agy` was given before the change.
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

const SENT_NOW_LATE: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "user", uuid: "user-2" },
  {
    kind: "control",
    id: "d-1",
    request: wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "user-2"],
      ["priority", "now"],
    ]),
  },
  answer("d-1", { outcome: "applied" }),
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "prompt_end", prompt: 2, ending: "done" },
  result("user-2"),
  { kind: "settled", failure: undefined },
];

const AHEAD_OF_CHANGE: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  {
    kind: "control",
    id: "d-2",
    request: wireObject([
      ["subtype", "apply_flag_settings"],
      ["settings", wireObject([["effortLevel", OFFERED_MODELS[0]?.efforts[0] ?? "low"]])],
    ]),
  },
  { kind: "user", uuid: "user-3" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-3" },
  {
    kind: "config",
    launch: 0,
    option: "thought_level",
    value: OFFERED_MODELS[0]?.efforts[0] ?? "low",
    refusal: undefined,
  },
  answer("d-2"),
  { kind: "prompt_end", prompt: 1, ending: "done" },
  { kind: "prompt_end", prompt: 2, ending: "done" },
  result("user-1"),
  { kind: "settled", failure: undefined },
];

const MORE_BROKEN: ReadonlyMap<Invariant, Trace> = new Map<Invariant, Trace>([
  ...CONFIG_BROKEN,
  ["a person's message that can join the running turn is given to agy before that turn ends", HELD_OUT],
  ["a Send now answered applied takes effect in the turn it was pressed in", SENT_NOW_LATE],
  [
    "a message sent after a change of model, effort or mode reaches agy only once agy was given that change",
    AHEAD_OF_CHANGE,
  ],
]);

export { MORE_BROKEN };
