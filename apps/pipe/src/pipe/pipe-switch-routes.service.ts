import { describeFailure } from "@seatd/client/client-failure";
import { localSwitchesOf } from "@seatd/pipe-plan/local-plan";
import { switchForModel } from "@seatd/pipe-plan/model-switch";
import {
  PIPE_MODEL_SWITCHES_CAPABILITY,
  readPipeModelSwitches,
} from "@seatd/protocol/verb-pipe-model-switches";
import { PIPE_PEER_SOCKET_CAPABILITY } from "@seatd/protocol/verb-pipe-seat";
import type { PipeModelSwitch } from "@seatd/protocol/verb-pipe-seat-results";
import { modelSwitchesOf } from "@seatd/protocol/verb-pipe-seat-results";
import { readHarnessMap } from "./pipe-harness-map.adapter.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import { afterQueuedTurns, behindSwap, finishSwapWait } from "./pipe-model-switch-wait.service.ts";
import type { PipeOptions } from "./pipe-options.policy.ts";
import type { ControlDecision } from "./pipe-relay.types.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { within } from "./pipe-timer.service.ts";
import { withTranslatorArgs } from "./pipe-translator-args.policy.ts";

const ROUTE_WAIT_MS = 2000;
const DEFAULT_MAP = "~/.splice/state/desktop-harnesses.json";

async function loadLocalSwitches(
  deps: PipeRunDeps,
  harnessMap: string | undefined,
): Promise<ReturnType<typeof localSwitchesOf>["switches"]> {
  const file = harnessMap ?? DEFAULT_MAP;
  const map = await readHarnessMap(file, deps.env.HOME);
  if (map.kind === "absent") {
    deps.err(`seatd-pipe: harness map ${file} is missing; using built-in switches`);
  } else if (map.kind === "unusable") {
    deps.err(`seatd-pipe: harness map ${file}: ${map.reason}; using built-in switches`);
  }
  const { switches, notes } = localSwitchesOf(map, deps.self());
  if (notes.length > 0) {
    deps.err(`seatd-pipe: harness map ${file}: ${notes.join("; ")}`);
  }
  return switches;
}

async function currentRoutes(
  deps: PipeRunDeps,
  client: NonNullable<Registration["client"]>,
  executable: string,
): Promise<readonly PipeModelSwitch[]> {
  const request = client.call("pipeModelSwitches", {
    args: { provider: executable },
    read: readPipeModelSwitches,
  });
  const answer = await within(deps.timer, request, { milliseconds: ROUTE_WAIT_MS });
  if (answer.kind === "timeout") {
    throw new Error("seatd route lookup timed out");
  }
  if (!answer.value.ok) {
    throw new Error(describeFailure(answer.value.error));
  }
  return answer.value.value;
}

/** Seated launchers ask the daemon that owns the profile, never a local approximation of its overrides. */
function switchRefreshOf(
  deps: PipeRunDeps,
  registration: Registration,
  options: PipeOptions,
): {
  refreshSwitches?(): Promise<readonly PipeModelSwitch[] | undefined>;
} {
  const isLocal = registration.client === undefined;
  if (
    options.harnessMap === undefined &&
    registration.hostSession === undefined &&
    modelSwitchesOf(registration.plan).length === 0
  ) {
    return {};
  }
  let hadLiveRoutes = registration.client?.hasCapability(PIPE_MODEL_SWITCHES_CAPABILITY) === true;
  return {
    async refreshSwitches(): Promise<readonly PipeModelSwitch[] | undefined> {
      const { client, plan, executable } = registration;
      let modelSwitches: readonly PipeModelSwitch[];
      if (isLocal) {
        modelSwitches = (await loadLocalSwitches(deps, options.harnessMap)).map((entry) => entry.modelSwitch);
      } else {
        if (client === undefined || !client.hasCapability(PIPE_MODEL_SWITCHES_CAPABILITY)) {
          if (hadLiveRoutes) {
            throw new Error("seatd is not connected to refresh model routes");
          }
          return undefined;
        }
        hadLiveRoutes = true;
        modelSwitches = await currentRoutes(deps, client, executable);
      }
      const hasPeerSocketCapability = client?.hasCapability(PIPE_PEER_SOCKET_CAPABILITY) === true;
      return withTranslatorArgs({ ...plan, modelSwitches }, { options, hasPeerSocketCapability })
        .modelSwitches;
    },
  };
}

type Replace = (
  state: SwitchState,
  line: string,
  model: string,
  next: PipeModelSwitch | undefined,
) => ControlDecision;

function routeModel(
  state: SwitchState,
  line: string,
  model: string,
  replace: Replace,
): ControlDecision | Promise<() => ControlDecision> {
  const waiting = behindSwap(state, line);
  if (waiting !== undefined) {
    return waiting;
  }
  const decide = (current?: readonly PipeModelSwitch[]): ControlDecision => {
    state.switches = current ?? state.switches;
    const next = switchForModel(state.switches, model);
    const active = state.activeSwitch;
    if (
      next?.prefix === active?.prefix &&
      next?.translator === active?.translator &&
      next?.standInFlag === active?.standInFlag &&
      JSON.stringify(next?.translatorArgs ?? []) === JSON.stringify(active?.translatorArgs ?? [])
    ) {
      finishSwapWait(state, line);
      state.openTurn?.onControlLine(line, true);
      state.settings.noteAsked(line);
      return "pass";
    }
    return afterQueuedTurns(state, line) ?? replace(state, line, model, next);
  };
  return (
    state.refreshSwitches?.().then(
      (current) => () => decide(current),
      (error: unknown) => (): ControlDecision => {
        const reason = `The model was not changed: cannot refresh model routes (${String(error)}).`;
        if (state.openTurn === undefined) {
          state.deps.err(`seatd-pipe: no Desktop reply channel; keeping the last plan (${String(error)})`);
          return decide();
        }
        finishSwapWait(state, line);
        state.openTurn.rejectControl(line, reason);
        return "consume";
      },
    ) ?? decide()
  );
}

export { loadLocalSwitches, routeModel, switchRefreshOf };
