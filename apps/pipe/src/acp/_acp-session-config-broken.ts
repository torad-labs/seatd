import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, frame, refusal } from "./_acp-model-trace-lines.ts";
import type { Invariant } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * For the checker's own test (`acp-session-model-checks.service.test.ts`): a hand-built trace for each of the model
 * picker's invariants that breaks it and nothing else.
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? "";
const ARGON_ID: string = OFFERED_MODELS[1]?.upstream ?? "";
const ARGON_NAME: string = OFFERED_MODELS[1]?.desktop ?? "";
const MAX_REFUSED = 'Thinking level "max" is not offered for model "Gemini 4 Neon"';

const OPENED: Trace = [
  { kind: "control", id: "d-1", request: { subtype: "initialize" } },
  { kind: "opened", launch: 0 },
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
    "what Desktop is shown names the model agy holds",
    [...OPENED, frame({ type: "system", subtype: "init", model: ARGON_NAME }), SETTLED],
  ],
  [
    "once a model is taken, what Desktop is shown names it",
    [
      ...OPENED,
      TO_ARGON,
      { kind: "config", launch: 0, option: "model", value: ARGON_ID, refusal: undefined },
      answer("d-2"),
      // With no agy running, nothing holds the line to agy's model: only to the one Desktop chose.
      { kind: "exited", launch: 0 },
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
]);

export { CONFIG_BROKEN };
