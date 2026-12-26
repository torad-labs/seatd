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
import { isTransientDisconnect } from "./pipe-exit-report.service.ts";
import { readHarnessMap } from "./pipe-harness-map.adapter.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import { afterQueuedTurns, behindSwap, finishSwapWait } from "./pipe-model-switch-wait.service.ts";
import type { PipeOptions } from "./pipe-options.policy.ts";
import type { ControlDecision } from "./pipe-relay.types.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { modelQuestionOf, type RunningNames } from "./pipe-switch-consent.policy.ts";
import {
  askForWaiting,
  canInterruptFor,
  endConsent,
  heldForWork,
  passOver,
} from "./pipe-switch-consent.service.ts";
import { within } from "./pipe-timer.service.ts";
import { withTranslatorArgs } from "./pipe-translator-args.policy.ts";

/** How long a selection waits for seatd's routes, the launcher finding a seatd it lost again included. */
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

/**
 * The routes seatd has for the seat now; undefined from an older seatd, which has none to ask for. A launcher that lost
 * seatd, before the ask or during it, asks again once it has registered the seat again.
 */
async function currentRoutes(
  registration: Registration,
  untilRegistered: () => Promise<void>,
): Promise<readonly PipeModelSwitch[] | undefined> {
  if (registration.isRefused === true) {
    throw new Error("seatd no longer holds the seat");
  }
  const registered = untilRegistered();
  const { client, executable } = registration;
  if (client !== undefined) {
    if (!client.hasCapability(PIPE_MODEL_SWITCHES_CAPABILITY)) {
      return undefined;
    }
    const answer = await client.call("pipeModelSwitches", {
      args: { provider: executable },
      read: readPipeModelSwitches,
    });
    if (answer.ok) {
      return answer.value;
    }
    if (!isTransientDisconnect(answer.error)) {
      throw new Error(describeFailure(answer.error));
    }
  }
  await registered;
  return await currentRoutes(registration, untilRegistered);
}

/** Answers a promise of the seat's next registration, which a launcher that lost seatd makes by itself. */
function registrationsOf(registration: Registration): () => Promise<void> {
  let next = Promise.withResolvers<void>();
  const { onRegistered } = registration;
  registration.onRegistered = (): void => {
    onRegistered?.();
    next.resolve();
    next = Promise.withResolvers<void>();
  };
  return () => next.promise;
}

/** Seated launchers ask the daemon that owns the profile, never a local approximation of its overrides. */
function switchRefreshOf(
  deps: PipeRunDeps,
  registration: Registration,
  options: PipeOptions,
): Pick<SwitchState, "refreshSwitches" | "mapRouteOf"> {
  const isLocal = registration.client === undefined;
  if (
    options.harnessMap === undefined &&
    registration.hostSession === undefined &&
    modelSwitchesOf(registration.plan).length === 0
  ) {
    return {};
  }
  const untilRegistered = registrationsOf(registration);
  const launchable = (modelSwitches: readonly PipeModelSwitch[]): readonly PipeModelSwitch[] | undefined => {
    const hasPeerSocketCapability = registration.client?.hasCapability(PIPE_PEER_SOCKET_CAPABILITY) === true;
    return withTranslatorArgs({ ...registration.plan, modelSwitches }, { options, hasPeerSocketCapability })
      .modelSwitches;
  };
  return {
    async refreshSwitches(): Promise<readonly PipeModelSwitch[] | undefined> {
      let modelSwitches: readonly PipeModelSwitch[] | undefined;
      if (isLocal) {
        modelSwitches = (await loadLocalSwitches(deps, options.harnessMap)).map((entry) => entry.modelSwitch);
      } else {
        const asked = currentRoutes(registration, untilRegistered);
        const answer = await within(deps.timer, asked, { milliseconds: ROUTE_WAIT_MS });
        if (answer.kind === "timeout") {
          throw new Error("seatd did not answer in time");
        }
        modelSwitches = answer.value;
      }
      if (modelSwitches === undefined) {
        return undefined;
      }
      return launchable(modelSwitches);
    },
    async mapRouteOf(model: string): Promise<PipeModelSwitch | undefined> {
      const map = await readHarnessMap(options.harnessMap ?? DEFAULT_MAP, deps.env.HOME);
      const { switches } = localSwitchesOf(map, deps.self());
      // Only what a row of the map turns on: a built-in route the last plan lacks is one seatd's profile took away.
      const onMap = switches.filter(({ source }) => source === "splice").map((entry) => entry.modelSwitch);
      return switchForModel(launchable(onMap) ?? [], model);
    },
  };
}

type Replace = (
  state: SwitchState,
  line: string,
  model: string,
  next: PipeModelSwitch | undefined,
) => ControlDecision;

/**
 * The routes `line`'s model is changed on when seatd's cannot be had: the last plan's, and the map's own for a model
 * the plan has none for, as one turned on since. A model neither routes is plain Claude's, as seatd has it too.
 */
async function lastRoutesFor(state: SwitchState, line: string, model: string): Promise<void> {
  state.routesMissedBy = line;
  if (switchForModel(state.switches, model) !== undefined) {
    return;
  }
  const route = await state.mapRouteOf?.(model);
  if (route !== undefined) {
    state.switches = [...state.switches, route];
  }
}

/**
 * Decides a model selection on the routes seatd has now. Routes that cannot be had do not stop it: the launcher holds
 * the last plan and starts programs without seatd, and a program of that plan that will not start is rolled back. A
 * selection decided again after a wait does not wait for an absent seatd again.
 */
function routeModel(
  state: SwitchState,
  line: string,
  model: string,
  replace: Replace,
): ControlDecision | Promise<() => ControlDecision> {
  if (state.passedOver.delete(line)) {
    return "consume";
  }
  const waiting = behindSwap(state, line);
  if (waiting !== undefined) {
    askForWaiting(state, "change");
    return waiting;
  }
  passOver(state, line);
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
      endConsent(state, line);
      state.openTurn?.onControlLine(line, true);
      state.settings.noteAsked(line);
      return "pass";
    }
    let questionOf: Parameters<typeof heldForWork>[2] = (running: RunningNames) =>
      modelQuestionOf(model, running);
    if (state.work?.isUnpicked(line) === true) {
      questionOf = undefined;
    }
    const held = heldForWork(state, line, questionOf);
    if (held !== undefined) {
      finishSwapWait(state, line);
      return held;
    }
    const waits = afterQueuedTurns(state, line, { canInterrupt: canInterruptFor(state, line) });
    if (waits === undefined) {
      endConsent(state, line);
      return replace(state, line, model, next);
    }
    return waits;
  };
  if (state.routesMissedBy === line) {
    return decide();
  }
  return (
    state.refreshSwitches?.().then(
      (current) => () => decide(current),
      async (error: unknown) => {
        state.deps.err(`seatd-pipe: cannot refresh model routes; keeping the last plan (${String(error)})`);
        await lastRoutesFor(state, line, model);
        return () => decide();
      },
    ) ?? decide()
  );
}

export { loadLocalSwitches, ROUTE_WAIT_MS, routeModel, switchRefreshOf };
