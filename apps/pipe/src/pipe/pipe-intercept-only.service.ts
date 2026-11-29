import { CONTROL_PREFIXES } from "./pipe-model-switch.policy.ts";
import type { RelayOptions } from "./pipe-relay.service.ts";

/*
 * The relay options of a pipe seat with no model switch configured: its control lines go to the program, but for the
 * ones the launcher answers itself, such as a child seat's stop or a start_session reply it enforces.
 */

/** Options that hand each control line to `intercept`, consuming the ones it took; none without an `intercept`. */
function interceptOnlyOptions(intercept: ((line: string) => boolean) | undefined): RelayOptions | undefined {
  if (intercept === undefined) {
    return undefined;
  }
  return {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: (line: string): "pass" | "consume" => {
      if (intercept(line) === true) {
        return "consume";
      }
      return "pass";
    },
  };
}

export { interceptOnlyOptions };
