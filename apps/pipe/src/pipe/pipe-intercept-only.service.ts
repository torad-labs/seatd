import type { AcceptedSettings } from "./pipe-accepted-settings.service.ts";
import type { ModeWatch } from "./pipe-mode-watch.service.ts";
import { CONTROL_PREFIXES } from "./pipe-model-switch.policy.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { RelayOptions } from "./pipe-relay.service.ts";
import type { ModelSwitchController, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * The relay options of a pipe seat with no model switch configured: its control lines go to the program, but for the
 * ones the launcher answers itself, such as a child seat's stop, or holds to add to, such as a start_session answer.
 */

/** Options that hand each control line to `intercept`, consuming the ones it took; none without an `intercept`. */
function interceptOnlyOptions(
  intercept: ((line: string) => boolean) | undefined,
  options?: {
    readonly onError?: ((line: string) => void) | undefined;
    readonly openTurn?: Pick<OpenTurnWatch, "onControlLine" | "onUserLine" | "isAsked"> | undefined;
    /** The seat's permission-mode watch, told what Desktop asks the one program this seat ever runs. */
    readonly modes?: Pick<ModeWatch, "noteAsked"> | undefined;
    /** The seat's record of the model and effort its program accepted, told the same. */
    readonly settings?: Pick<AcceptedSettings, "noteAsked"> | undefined;
  },
): RelayOptions | undefined {
  if (intercept === undefined) {
    return undefined;
  }
  return {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: (line: string): "pass" | "consume" => {
      if (intercept(line) === true) {
        options?.openTurn?.onControlLine(line, false);
        return "consume";
      }
      const isAskedAgain = options?.openTurn?.isAsked(line) === true;
      options?.openTurn?.onControlLine(line, true);
      options?.modes?.noteAsked(line, isAskedAgain);
      options?.settings?.noteAsked(line);
      return "pass";
    },
    ...(options?.onError !== undefined && { onError: options.onError }),
    ...(options?.openTurn !== undefined && {
      // Use the bounded JSON sniffer: marking the prefix alone discards the UUID
      // required to settle named results and withdrawals.
      onUserLine: (text?: string): Uint8Array | undefined => options.openTurn?.onUserLine(text),
    }),
  };
}

/** The controller of a seat with no model switch: one program for the seat's whole life, never swapped. */
function fixedChildController(
  input: {
    readonly deps?: Pick<PipeRunDeps, "err">;
    readonly firstChild: PipeChild;
    readonly onInterceptControl?: ((line: string) => boolean) | undefined;
    readonly openTurn?: Pick<OpenTurnWatch, "onControlLine" | "onUserLine" | "isAsked"> | undefined;
    readonly modes?: Pick<ModeWatch, "noteAsked"> | undefined;
    readonly settings?: Pick<AcceptedSettings, "noteAsked"> | undefined;
  },
  target: { readonly childId: string; readonly cancelScope: string | undefined },
): ModelSwitchController {
  const { deps, firstChild, modes, onInterceptControl, openTurn, settings } = input;
  return {
    relayOptions: interceptOnlyOptions(onInterceptControl, { onError: deps?.err, openTurn, modes, settings }),
    exited: firstChild.exited,
    pid: () => firstChild.pid,
    childId: (): string => target.childId,
    cancelScope: (): string | undefined => target.cancelScope,
    replacement: (): number => 0,
    signal: (signal: string): void => firstChild.signal(signal),
    allowSwaps: (): void => undefined,
    heldChange: (): undefined => undefined,
  };
}

export { fixedChildController, interceptOnlyOptions };
