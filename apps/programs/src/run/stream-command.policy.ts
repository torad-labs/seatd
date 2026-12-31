import type { StreamCapability } from "@seatd/program/capabilities";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { envDenylistOf, isDenied, withoutSeatdOwn } from "@seatd/protocol/seatd-environment";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { describeVariableConflict, type Environment, readVariable } from "@seatd/protocol/variable-names";
import type { StreamObservation } from "./stream-observer.types.ts";

/** The coordinator's environment without seatd's own authority and the variables the operator withholds. */
function commandEnvironment(hostEnv: Environment): Record<string, string> {
  const denylist = envDenylistOf(hostEnv);
  if (!denylist.ok) {
    throw new Error(denylist.error);
  }
  const seatPath = readVariable(hostEnv, SEATD_VARIABLE.seatPath);
  if (!seatPath.ok) {
    throw new Error(describeVariableConflict(seatPath.error));
  }
  const base = Object.fromEntries(
    Object.entries(withoutSeatdOwn(hostEnv)).filter(
      ([key]) => key === "PATH" || !isDenied(key, denylist.value),
    ),
  );
  if (seatPath.value !== undefined) {
    base.PATH = seatPath.value.value;
  }
  return base;
}

function parseLine(capability: StreamCapability, line: string): JsonValue {
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new Error(`Command stream ${capability.id} wrote a line that is not JSON: ${String(error)}`, {
      cause: error,
    });
  }
}

/** One NDJSON line as its event, or undefined for an event the stream did not declare. */
function readCommandLine(
  capability: StreamCapability,
  line: string,
  position: { readonly watch: string; readonly cursor: number },
): StreamObservation | undefined {
  const { id: capId, source, events } = capability;
  const payload = parseLine(capability, line);
  if (!isJsonObjectValue(payload)) {
    throw new Error(`Command stream ${capId} wrote a line that is not a JSON object`);
  }
  let { event: eventKind } = payload;
  if (eventKind === undefined && events.length === 1) {
    [eventKind] = events;
  }
  if (typeof eventKind !== "string") {
    throw new Error(
      `Command stream ${capId} wrote a line without its event: name one of ${events.join(", ")}`,
    );
  }
  if (!events.includes(eventKind)) {
    return undefined;
  }
  return { kind: "event", capId, source, ...position, eventKind, payload };
}

export { commandEnvironment, readCommandLine };
