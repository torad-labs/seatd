import type { AgentAnswer, AgyRoster } from "./acp.types.ts";
import { desktopModelOf, upstreamModelOf } from "./acp-args.policy.ts";
import { atChangeBoundary } from "./acp-change-boundary.service.ts";
import { CLOSED_BEFORE_ANSWER, unusableReasonOf } from "./acp-control.policy.ts";
import { askedModelOf, type LiveSession } from "./acp-open.service.ts";
import { releaseServedChange } from "./acp-served-change.service.ts";
import { untilNoOpen } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";
import {
  applyWithoutAgent,
  type ChangeAnswer,
  type StagedChange,
  stageEffort,
  stageModel,
} from "./acp-session-staged-change.service.ts";

/*
 * A change of the session's model or effort. What `agy` offers is checked in the list it gave, and in one asked for
 * anew before a change is refused: a session can outlive the list it opened with.
 */

const TAKEN: AgentAnswer = { kind: "result", result: {} };

/** A model or effort change: how a running `agy` is asked for it, and what the session holds once `agy` takes it. */
interface Change {
  readonly label: string;
  ask(live: LiveSession): Promise<AgentAnswer>;
  take(live: LiveSession): void;
  stage(): StagedChange;
}

/** Whether `agy` lists what `isListed` looks for: in the list the session holds, or else in one asked for now. */
async function isInRoster(
  state: AcpSessionState,
  live: LiveSession,
  isListed: (roster: AgyRoster) => boolean,
): Promise<boolean> {
  if (isListed(live.roster)) {
    return true;
  }
  live.roster = await state.deps.readAgyRoster({ isFresh: true });
  return isListed(live.roster);
}

/** A model `agy` does not list is refused now; `agy` would say so only as it starts for the next message. */
async function askModel(state: AcpSessionState, live: LiveSession, model: string): Promise<AgentAnswer> {
  const asked = askedModelOf(state.deps, model);
  if (asked === undefined) {
    // The next `agy` starts on its own default.
    live.pendingModel = model;
    return TAKEN;
  }
  const upstreamIn = (roster: AgyRoster): string => upstreamModelOf(asked, roster, state.deps.prefix);
  const isOffered = await isInRoster(state, live, (roster) =>
    roster.models.some((entry) => entry.id === upstreamIn(roster)),
  );
  if (!isOffered) {
    return { kind: "refused", message: `agy does not offer the model ${upstreamIn(live.roster)}` };
  }
  live.pendingModel = model;
  return TAKEN;
}

/** A level the model is not listed with is refused now; `agy` would say so only as it starts for the next message. */
async function askEffort(state: AcpSessionState, live: LiveSession, effort: string): Promise<AgentAnswer> {
  const modelIn = (roster: AgyRoster): string =>
    upstreamModelOf(live.pendingModel ?? state.currentModel, roster, state.deps.prefix);
  const effortsIn = (roster: AgyRoster): readonly string[] | undefined =>
    roster.models.find((entry) => entry.id === modelIn(roster))?.efforts;
  const isOffered = await isInRoster(state, live, (roster) => effortsIn(roster)?.includes(effort) !== false);
  if (!isOffered) {
    const efforts = effortsIn(live.roster) ?? [];
    let available = "it has none";
    if (efforts.length > 0) {
      available = `available: ${efforts.join(", ")}`;
    }
    return {
      kind: "refused",
      message: `${modelIn(live.roster)} has no "${effort}" effort (${available})`,
    };
  }
  return TAKEN;
}

/**
 * Makes `change` of the running `agy`, which answers it itself. A change sent while `agy` opens waits for that open
 * and is made of the `agy` it opened: joining the open would leave it to an `agy` asked for what the session held
 * before. With no `agy` connected it is kept and `agy` started with it (`applyWithoutAgent`). An `agy` with work
 * running is given it once that work ends, and the messages sent after it wait until then (`atChangeBoundary`).
 */
async function makeChange(state: AcpSessionState, reply: ChangeAnswer, change: Change): Promise<void> {
  await untilNoOpen(state);
  if (state.isClosed) {
    reply.refused(CLOSED_BEFORE_ANSWER);
    return;
  }
  const { live } = state;
  if (live === undefined) {
    await applyWithoutAgent(state, reply, change.stage());
    return;
  }
  const answer = await change.ask(live);
  if (state.isClosed || state.live !== live) {
    // It was lost while its models were asked for: the change is made of the one that follows.
    await makeChange(state, reply, change);
    return;
  }
  if (answer.kind === "result") {
    atChangeBoundary(state, live, {
      label: change.label,
      requestId: reply.requestId,
      apply: (): void => {
        change.take(live);
        const tell = (): void => {
          tellSettings(state);
          reply.taken();
        };
        if (live.connection.atIdle === undefined) {
          tell();
        } else {
          // `agy` took it as its turn ended: Desktop is told once that turn's last reply and result are written.
          live.drawer.afterTurn(tell);
        }
      },
      cancel: (): void => reply.refused("The pending setting was cancelled. The current setting was kept."),
    });
    return;
  }
  releaseServedChange(state, reply.requestId);
  reply.refused(unusableReasonOf(answer, live.connection.lastWords()));
}

/**
 * The model a request asks for, by Desktop's name for it: the session's default when it names none, and one named by
 * `agy`'s own id. Undefined when it names a model that is not `agy`'s.
 */
async function requestedModelOf(
  state: AcpSessionState,
  model: string | undefined,
): Promise<string | undefined> {
  const { launch, prefix } = state.deps;
  if (model === undefined) {
    return launch.model ?? `${prefix}default`;
  }
  if (model.startsWith(prefix)) {
    return model;
  }
  const isListed = (roster: AgyRoster): boolean => roster.models.some(({ id }) => id === model);
  if (state.live !== undefined && isListed(state.live.roster)) {
    return desktopModelOf(model, prefix);
  }
  if (isListed(await state.deps.readAgyRoster({ isFresh: true }))) {
    return desktopModelOf(model, prefix);
  }
  return undefined;
}

/** The model by the name the picker shows it under, or as it was asked for where the list has none for it. */
function shownModelOf(state: AcpSessionState, model: string): string {
  const roster = state.live?.roster;
  if (roster === undefined) {
    return model;
  }
  const upstream = upstreamModelOf(model, roster, state.deps.prefix);
  return roster.models.find(({ id }) => id === upstream)?.label ?? model;
}

async function changeModel(state: AcpSessionState, reply: ChangeAnswer, model: string): Promise<void> {
  await makeChange(state, reply, {
    label: `model ${shownModelOf(state, model)}`,
    ask: (live: LiveSession): Promise<AgentAnswer> => askModel(state, live, model),
    take: (live: LiveSession): void => {
      const asked = askedModelOf(state.deps, model);
      let upstream: string | undefined;
      if (asked !== undefined) {
        upstream = upstreamModelOf(asked, live.roster, state.deps.prefix);
      }
      live.connection.configure({ model: upstream });
      state.currentModel = model;
      if (live.pendingModel === model) {
        live.pendingModel = undefined;
      }
      live.drawer.setModel(model, { isFromNextTurn: live.connection.atIdle !== undefined });
      // An approval the earlier model was given funds no launch the next one asks for.
      state.desktopGrants.drop();
    },
    stage: (): StagedChange => stageModel(state, model),
  });
}

async function changeEffort(state: AcpSessionState, reply: ChangeAnswer, effort: string): Promise<void> {
  await makeChange(state, reply, {
    label: `effort ${effort}`,
    ask: (live: LiveSession): Promise<AgentAnswer> => askEffort(state, live, effort),
    take: (live: LiveSession): void => {
      live.connection.configure({ effort });
      state.currentEffort = effort;
      state.effortRefusal = undefined;
    },
    stage: (): StagedChange => stageEffort(state, effort),
  });
}

export { changeEffort, changeModel, requestedModelOf };
