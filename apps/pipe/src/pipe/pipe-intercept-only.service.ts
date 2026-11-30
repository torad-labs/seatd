import { CONTROL_PREFIXES } from "./pipe-model-switch.policy.ts";
import type { RelayOptions } from "./pipe-relay.service.ts";
import type { ModelSwitchController, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * The relay options of a pipe seat with no model switch configured: its control lines go to the program, but for the
 * ones the launcher answers itself, such as a child seat's stop or a start_session reply it enforces.
 */

/** Options that hand each control line to `intercept`, consuming the ones it took; none without an `intercept`. */
function interceptOnlyOptions(
  intercept: ((line: string) => boolean) | undefined,
  onError?: (line: string) => void,
): RelayOptions | undefined {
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
    ...(onError !== undefined && { onError }),
  };
}

/** The controller of a seat with no model switch: one program for the seat's whole life, never swapped. */
function fixedChildController(
  input: {
    readonly deps?: Pick<PipeRunDeps, "err">;
    readonly firstChild: PipeChild;
    readonly onInterceptControl?: ((line: string) => boolean) | undefined;
  },
  target: { readonly childId: string; readonly cancelScope: string | undefined },
): ModelSwitchController {
  const { deps, firstChild, onInterceptControl } = input;
  return {
    relayOptions: interceptOnlyOptions(onInterceptControl, deps?.err),
    exited: firstChild.exited,
    pid: () => firstChild.pid,
    childId: (): string => target.childId,
    cancelScope: (): string | undefined => target.cancelScope,
    signal: (signal: string): void => firstChild.signal(signal),
    allowSwaps: (): void => undefined,
  };
}

export { fixedChildController, interceptOnlyOptions };
