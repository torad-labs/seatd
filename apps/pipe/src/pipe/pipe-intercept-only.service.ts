import type { AcceptedSettings } from "./pipe-accepted-settings.service.ts";
import type { ModeWatch } from "./pipe-mode-watch.service.ts";
import { CONTROL_PREFIXES } from "./pipe-model-switch.policy.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { RelayOptions } from "./pipe-relay.service.ts";
import type { ModelSwitchController, PipeChild } from "./pipe-run.types.ts";

/*
 * The relay options of a pipe seat with no model switch configured: its control lines go to the program, but for the
 * ones the launcher answers itself, such as a child seat's stop, or holds to add to, such as a start_session answer.
 */

interface FixedChildInput {
  readonly firstChild: PipeChild;
  readonly onInterceptControl?: ((line: string) => boolean) | undefined;
  readonly openTurn?: Pick<OpenTurnWatch, "onControlLine" | "onUserLine" | "isAsked"> | undefined;
  /** The seat's permission-mode watch, told what Desktop asks the one program this seat ever runs. */
  readonly modes?: Pick<ModeWatch, "noteAsked"> | undefined;
  /** The seat's record of the model and effort its program accepted, told the same. */
  readonly settings?: Pick<AcceptedSettings, "noteAsked"> | undefined;
}

/** Options that hand each control line to the interceptor, consuming the ones it took; none without one. */
function interceptOnlyOptions(input: FixedChildInput): RelayOptions | undefined {
  const { onInterceptControl, openTurn, modes, settings } = input;
  if (onInterceptControl === undefined) {
    return undefined;
  }
  return {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: (line: string): "pass" | "consume" => {
      if (onInterceptControl(line) === true) {
        openTurn?.onControlLine(line, false);
        return "consume";
      }
      const isAskedAgain = openTurn?.isAsked(line) === true;
      openTurn?.onControlLine(line, true);
      modes?.noteAsked(line, isAskedAgain);
      settings?.noteAsked(line);
      return "pass";
    },
    ...(openTurn !== undefined && {
      onUserLine: (text: string): Uint8Array | undefined => openTurn.onUserLine(text),
    }),
  };
}

/** The controller of a seat with no model switch: one program for the seat's whole life, never swapped. */
function fixedChildController(
  input: FixedChildInput,
  target: { readonly childId: string; readonly cancelScope: string | undefined },
): ModelSwitchController {
  const { firstChild } = input;
  return {
    relayOptions: interceptOnlyOptions(input),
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

export { fixedChildController };
