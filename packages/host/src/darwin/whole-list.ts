import { type Read, unreadable } from "../process-facts.port.ts";
import type { Result } from "../result.ts";
import { failed } from "./read-failures.ts";

/** The most pids or threads a list is grown to hold before it is unreadable. */
const MAX_LISTED = 262_144;

/**
 * A list read into a buffer that grows until the list fits: a list that fills its buffer may have been cut short, so
 * it is read again into one twice the size. `read` answers the bytes written or the failure.
 */
function wholeList(
  buffer: { readonly current: Uint8Array; readonly unit: number },
  read: (into: Uint8Array) => Read<number>,
): Read<{ readonly into: Uint8Array; readonly bytes: number }> {
  let into = buffer.current;
  for (;;) {
    const answer = read(into);
    if (answer.kind !== "known") {
      return answer;
    }
    if (answer.value < into.byteLength) {
      return { kind: "known", value: { into, bytes: answer.value } };
    }
    if (into.byteLength >= MAX_LISTED * buffer.unit) {
      return unreadable(`the list holds more than ${MAX_LISTED} entries`);
    }
    into = new Uint8Array(into.byteLength * 2);
  }
}

/** A libproc answer as a read: the bytes written, or the failed call. */
function bytesOf(answer: Result<number, number>, call: string): Read<number> {
  if (answer.ok) {
    return { kind: "known", value: answer.value };
  }
  return failed(call, answer.error);
}

export { bytesOf, wholeList };
