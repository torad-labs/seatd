import { endFailedSwap } from "./pipe-model-switch-span.service.ts";
import { executeModelSwap } from "./pipe-model-switch-swap.service.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import type { ControlDecision, SwapResult } from "./pipe-relay.types.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import { prepareSwap } from "./pipe-session-learn.service.ts";

/*
 * Account-switch pickup for long-lived AGY translator sessions (`seatd-pipe --program desktop`):
 * `agy --no-server` loads its Google OAuth token from the OS keyring once at startup. When the person
 * signs into a different account while a Desktop tab is open, the Layer-0 supervisor compares non-secret
 * AGY auth marker metadata on disk against the stamp captured when the current AGY child started. On the
 * next idle user turn, it transparently respawns `seatd-pipe --agy` on the same conversation and model so
 * the fresh `agy` reads the new keyring token without restarting Claude Desktop.
 */

interface AuthRefreshHooks {
  watch(child: PipeChild): void;
}

function modelOfSession(state: SwitchState): string {
  return state.settings.model() ?? `${state.activeSwitch?.prefix ?? ""}default`;
}

function isIdleForAuthRefresh(state: SwitchState): boolean {
  if (state.openTurn?.isTurnOpen() === true || state.openTurn?.hasTurnStarted() === true) {
    return false;
  }
  if (state.work !== undefined && state.work.running().size > 0) {
    return false;
  }
  return true;
}

/**
 * Decides whether a normal user message should first respawn an idle AGY translator whose account markers
 * changed on disk since the child started. Returns `"pass"` in every other case.
 */
function decideAgyAuthRefresh(state: SwitchState, line: string, hooks: AuthRefreshHooks): ControlDecision {
  if (
    state.activeSwitch === undefined ||
    state.cancelScope === undefined ||
    state.stdoutRelay === undefined ||
    state.deps.readAgyAuthStamp === undefined ||
    !isIdleForAuthRefresh(state)
  ) {
    return "pass";
  }
  const latest = state.deps.readAgyAuthStamp();
  if (latest === state.agyAuthStamp) {
    return "pass";
  }
  const model = modelOfSession(state);
  return {
    prepare: () => prepareSwap(state),
    shouldSendLine: true,
    swap: (): Promise<SwapResult> =>
      executeModelSwap(state, {
        model,
        nextSwitch: state.activeSwitch,
        line,
        cause: "restart",
        watch: hooks.watch,
      }),
    onFailed: (): void => endFailedSwap(state, line, { model, by: "modelChange" }),
  };
}

export { decideAgyAuthRefresh };
