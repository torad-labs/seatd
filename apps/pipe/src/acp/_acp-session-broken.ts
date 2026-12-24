import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { answer, echo, frame, result, stop } from "./_acp-model-trace-lines.ts";
import { CONFIG_BROKEN } from "./_acp-session-config-broken.ts";
import type { Invariant } from "./_acp-session-invariants.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * For the checker's own test (`acp-session-model-checks.service.test.ts`): the hand-built traces kept outside it, each
 * breaking one invariant and nothing else. The model picker's are in `_acp-session-config-broken.ts`; here too is a
 * message sent while a turn ran, with nothing holding it, that `agy` was given only after the turn's result, a
 * Send now answered `applied` whose message `agy` was given after one waiting before it, a message sent after a change
 * of effort that `agy` was given before the change, a steered message shown as taken in before `agy` read it, one given
 * a third time to the `agy` that let it go unread twice, one `agy` was stopped holding unread that was never given to it
 * again, and a turn's result with its reply still open.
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
  {
    kind: "control",
    id: "d-2",
    request: wireObject([
      ["subtype", "apply_flag_settings"],
      ["settings", wireObject([["effortLevel", OFFERED_MODELS[0].efforts[0]]])],
    ]),
  },
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  {
    kind: "config",
    launch: 0,
    option: "effort",
    value: OFFERED_MODELS[0].efforts[0] ?? "",
    refusal: undefined,
  },
  answer("d-2"),
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
  { kind: "settled", failure: undefined },
];

/** A message steered into a running turn, shown to Desktop as taken in before `agy`'s transcript shows it read it. */
const ECHOED_UNREAD: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  echo("user-2"),
  { kind: "prompt_end", prompt: 1, ending: "done" },
  { kind: "read", launch: 0, prompt: 2, isCut: false },
  { kind: "prompt_end", prompt: 2, ending: "done" },
  result("user-1"),
  { kind: "settled", failure: undefined },
];

/** A steered message `agy` was stopped holding unread. */
const LET_GO_BASE: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  ...stop("d-2"),
  { kind: "prompt_end", prompt: 1, ending: "cancelled" },
  { kind: "prompt_end", prompt: 2, ending: "cancelled" },
  result("user-1", true),
];

/** That message never given again, another running in its place. */
const LET_GO: Trace = [
  ...LET_GO_BASE,
  { kind: "user", uuid: "user-3" },
  { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
  { kind: "prompt_end", prompt: 3, ending: "refused" },
  result("user-3", true),
  { kind: "settled", failure: undefined },
];

/** A steered message given back once, let go of unread again by the same `agy` at a Stop, then given it a third time. */
const GIVEN_PAST_BOUND: Trace = [
  ...LET_GO_BASE,
  { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
  ...stop("d-3"),
  { kind: "prompt_end", prompt: 3, ending: "cancelled" },
  { kind: "prompt", launch: 0, prompt: 4, message: "user-2" },
  { kind: "prompt_end", prompt: 4, ending: "done" },
  result("user-2"),
  { kind: "settled", failure: undefined },
];

/** An assistant frame carrying `stop_reason: "end_turn"` emitted while `agy` still holds the turn open. */
const MID_TURN_END_TURN: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  frame({
    type: "assistant",
    message: wireObject([
      ["role", "assistant"],
      ["stop_reason", "end_turn"],
      ["content", [{ type: "text", text: "Still working." }]],
    ]),
  }),
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
  { kind: "settled", failure: undefined },
];

const LEFT_OPEN: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  frame({ type: "stream_event", event: { type: "message_start" } }),
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
  { kind: "settled", failure: undefined },
];

const MORE_BROKEN: ReadonlyMap<Invariant, Trace> = new Map<Invariant, Trace>([
  ...CONFIG_BROKEN,
  ["a person's message that can join the running turn is given to agy before that turn ends", HELD_OUT],
  ["a Send now answered applied takes effect in the turn it was pressed in", SENT_NOW_LATE],
  [
    "a message that begins a turn reaches agy only once agy was given each change of model or effort sent before it",
    AHEAD_OF_CHANGE,
  ],
  [
    "a person's steered message is echoed to Desktop only after agy's read of it, and before the turn's result",
    ECHOED_UNREAD,
  ],
  ["a message agy let go of unread is given to agy again", LET_GO],
  [
    "a message is given again only on new evidence, never to an agy that let it go unread twice",
    GIVEN_PAST_BOUND,
  ],
  ["Desktop is never given stop_reason end_turn while a turn stays open", MID_TURN_END_TURN],
  ["every message Desktop is shown ends before the next begins, and before its turn's result", LEFT_OPEN],
]);

export { MORE_BROKEN };
