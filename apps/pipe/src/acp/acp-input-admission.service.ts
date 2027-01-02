import { IDENTIFY_INPUT } from "../translator-admission.policy.ts";
import type { JsonRecord } from "./acp.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";

import { readJsonRecordLine, stringField } from "./acp-json.policy.ts";

/** The user lines this translator gave an id of its own, as they named none. */
const mintedInputs = new WeakSet<JsonRecord>();

interface StdinOwner {
  identifyNext?: string | undefined;
  readonly deps: { uuid(): string; writeLine(frame: JsonRecord): void };
}

/** Only the next physical stdin line can own this receipt, never an inbox arrival or a reordered runner action. */
function translatorInput(state: StdinOwner, rawLine: string, malformed?: () => void): JsonRecord | undefined {
  const id = state.identifyNext;
  state.identifyNext = undefined;
  const line = readJsonRecordLine(rawLine, malformed);
  if (line?.type === IDENTIFY_INPUT) {
    state.identifyNext = stringField(line, "id");
    return undefined;
  }
  if (id !== undefined && line?.type === "user") {
    const uuid = stringField(line, "uuid") ?? state.deps.uuid();
    state.deps.writeLine(controlOk(id, { uuid }));
    const identified = { ...line, uuid };
    if (stringField(line, "uuid") === undefined) {
      mintedInputs.add(identified);
    }
    return identified;
  }
  return line;
}

export { translatorInput };
