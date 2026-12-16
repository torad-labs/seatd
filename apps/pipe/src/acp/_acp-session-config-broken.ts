import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, frame, refusal, result } from "./_acp-model-trace-lines.ts";
import type { Invariant } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * For the checker's own test (`acp-session-model-checks.service.test.ts`): a hand-built trace for each of the model
 * picker's invariants that breaks it and nothing else, but for the one companion it cannot be broken without.
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? "";
const ARGON_ID: string = OFFERED_MODELS[1]?.upstream ?? "";
const ARGON_NAME: string = OFFERED_MODELS[1]?.desktop ?? "";
const MAX_REFUSED = 'Thinking level "max" is not offered for model "Gemini 4 Neon"';

const OPENED: Trace = [
  { kind: "control", id: "d-1", request: { subtype: "initialize" } },
  { kind: "config", launch: 0, option: "model", value: NEON_ID, refusal: undefined },
  answer("d-1"),
];
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };

function control(id: string, request: JsonRecord): TraceEvent {
  return { kind: "control", id, request };
}

const TO_ARGON = control("d-2", { subtype: "set_model", model: ARGON_NAME });
const TO_MAX = control("d-2", { subtype: "apply_flag_settings", settings: { effortLevel: "max" } });

const CONFIG_BROKEN: ReadonlyMap<Invariant, Trace> = new Map<Invariant, Trace>([
  [
    "a model agy's roster offers is taken whenever agy can be started",
    [
      ...OPENED,
      TO_ARGON,
      { kind: "config", launch: 0, option: "model", value: ARGON_ID, refusal: "busy" },
      refusal("d-2", "agy refused: busy"),
      SETTLED,
    ],
  ],
  [
    "once a model is taken, what Desktop is shown names it",
    [
      ...OPENED,
      TO_ARGON,
      { kind: "config", launch: 0, option: "model", value: ARGON_ID, refusal: undefined },
      answer("d-2"),
      frame({ type: "system", subtype: "init", model: NEON_NAME }),
      SETTLED,
    ],
  ],
  [
    "no answer claims a model or an effort agy refused or does not hold",
    [...OPENED, TO_MAX, answer("d-2"), SETTLED],
  ],
  [
    "a refused change's error carries agy's own reason",
    [
      ...OPENED,
      TO_MAX,
      { kind: "config", launch: 0, option: "thought_level", value: "max", refusal: MAX_REFUSED },
      refusal("d-2", "The agent is not available to confirm the configuration."),
      SETTLED,
    ],
  ],
  [
    "an effort agy refused never keeps a message from running",
    [
      ...OPENED,
      TO_MAX,
      { kind: "config", launch: 0, option: "thought_level", value: "max", refusal: MAX_REFUSED },
      refusal("d-2", `agy refused: ${MAX_REFUSED}`),
      { kind: "user", uuid: "user-1" },
      result("user-1", true),
      SETTLED,
    ],
  ],
]);

/**
 * The invariants that cannot be broken alone. A message kept from running after an effort refusal is either never
 * accounted for or told it could not run, and the second is the flow invariant's own case: this one names it for the
 * picker.
 */
const CONFIG_COMPANIONS: ReadonlyMap<Invariant, readonly Invariant[]> = new Map<
  Invariant,
  readonly Invariant[]
>([
  [
    "an effort agy refused never keeps a message from running",
    ["Desktop is told a message could not run only when agy could not start"],
  ],
]);

export { CONFIG_BROKEN, CONFIG_COMPANIONS };
