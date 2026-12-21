import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { CLOSED_BEFORE_ANSWER, unusableReasonOf } from "./acp-control.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { flagWriteOf } from "./acp-flag-settings.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { folderPlacesOf } from "./acp-permission-rules.policy.ts";
import { launchRulesOf, permissionScopeOf, permissionsRefusalOf } from "./acp-permission-scope.policy.ts";
import { settingsRefusalOf } from "./acp-refusal-names.policy.ts";
import { releaseServedChange } from "./acp-served-change.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { noteCloseAnswer } from "./acp-session-pending-controls.service.ts";

const AGENT_NOT_RUNNING =
  "agy is not running, so its settings cannot be read; it starts with the next message";

/** A model or effort the session now holds, for an `agy` that has yet to be started with it. */
interface StagedChange {
  /** Puts back what the session held before the change. */
  restore(): void;
  /** Why the change does not hold in an `agy` that opened; undefined when it does. */
  refusalAfterOpen?(): string | undefined;
}

/**
 * Starts `agy` with the change the session holds, and answers what that open found. A session closed while this open
 * is still taking `agy` in tells Desktop what `agy` refused, once it is known; that reason is this request's alone, and
 * goes with its answer.
 */
async function answerByOpening(
  state: AcpSessionState,
  requestId: string,
  staged: StagedChange,
): Promise<void> {
  const release = noteCloseAnswer(state, requestId, (): string | undefined => staged.refusalAfterOpen?.());
  try {
    await openAndAnswer(state, requestId, staged);
  } finally {
    release();
  }
}

async function openAndAnswer(state: AcpSessionState, requestId: string, staged: StagedChange): Promise<void> {
  let revived: Awaited<ReturnType<AcpSessionState["ensureLive"]>>;
  try {
    revived = await state.ensureLive(state.lastParsedMcp);
  } catch (error: unknown) {
    // The caller answers the failure. An open that threw left no `agy` adopted, so the session must not keep a
    // change Desktop is told failed.
    const refusal = staged.refusalAfterOpen?.();
    staged.restore();
    if (state.isClosed) {
      state.deps.writeLine(controlError(requestId, refusal ?? CLOSED_BEFORE_ANSWER));
      return;
    }
    throw error;
  }
  if (state.isClosed) {
    // A level `agy` already refused is answered with what it said, even when the close cut the rest of the open
    // short: the answer is known, and "closed before agy answered" would hide it.
    state.deps.writeLine(controlError(requestId, staged.refusalAfterOpen?.() ?? CLOSED_BEFORE_ANSWER));
    return;
  }
  if (revived === undefined) {
    staged.restore();
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? "agy is unavailable"));
    return;
  }
  const refusal = staged.refusalAfterOpen?.();
  if (refusal !== undefined) {
    state.deps.writeLine(controlError(requestId, refusal));
    return;
  }
  state.deps.writeLine(controlOk(requestId));
}

/**
 * A change made while no `agy` is connected. Before `initialize` it is a launch flag, kept for the open to come: no
 * `agy` has opened, and no open has failed, whether it returned none or threw (`ensureLiveSession` keeps its reason).
 * After it, `agy` is started with the change at once and the reply is what that open found: a change that lets a
 * failed open succeed is taken (a session whose `agy` ended, or never opened, is switched like any other), and one
 * `agy` refuses again is not acknowledged and says why.
 */
async function applyWithoutAgent(
  state: AcpSessionState,
  requestId: string,
  staged: StagedChange,
): Promise<void> {
  if (state.unusableReason === undefined && !state.hasEmittedSystemInit) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  await answerByOpening(state, requestId, staged);
}

/** The session holds `model` from now; the change returned puts back the one before. */
function stageModel(state: AcpSessionState, model: string): StagedChange {
  const previous = state.currentModel;
  state.currentModel = model;
  return {
    restore: (): void => {
      state.currentModel = previous;
    },
  };
}

/** The session holds `effort` from now; an `agy` that opens without taking it leaves the session holding none. */
function stageEffort(state: AcpSessionState, effort: string): StagedChange {
  const previous = state.currentEffort;
  state.currentEffort = effort;
  return {
    restore: (): void => {
      state.currentEffort = previous;
    },
    refusalAfterOpen: (): string | undefined => {
      if (state.currentEffort === effort) {
        return undefined;
      }
      // Only `agy`'s words about this very level: a refusal of another one is not this change's reason.
      let said = "it runs at the level it has";
      if (state.effortRefusal?.effort === effort) {
        said = state.effortRefusal.message;
      }
      return `agy did not take effort ${effort}: ${said}`;
    },
  };
}

/** A model or effort change: how a running `agy` is asked for it, and what the session holds once `agy` takes it. */
interface Change {
  ask(live: LiveSession): Promise<AcpAnswer>;
  take(live: LiveSession): void;
  stage(): StagedChange;
}

/**
 * Makes `change` of the running `agy`, which answers it itself. A change sent while `agy` opens waits for that open
 * and is made of the `agy` it opened: joining the open would leave it to an `agy` asked for what the session held
 * before. With no `agy` connected, or one that ends under the change, it is kept and `agy` started with it
 * (`applyWithoutAgent`).
 */
async function makeChange(state: AcpSessionState, requestId: string, change: Change): Promise<void> {
  const opening = state.liveOpening;
  if (state.isClosed) {
    state.deps.writeLine(controlError(requestId, CLOSED_BEFORE_ANSWER));
    return;
  }
  if (opening !== undefined) {
    await opening.catch((error: unknown): void => {
      // The open's own callers answer its failure; this change is then made of whatever the open left.
      state.deps.log(`seatd-pipe: a change waited for an open of agy that failed: ${describeError(error)}`);
    });
    await makeChange(state, requestId, change);
    return;
  }
  const { live } = state;
  if (live === undefined) {
    await applyWithoutAgent(state, requestId, change.stage());
    return;
  }
  const asked = change.ask(live);
  releaseServedChange(state, requestId);
  const answer = await asked;
  if (answer.kind === "ended") {
    if (state.isClosed) {
      state.deps.writeLine(controlError(requestId, CLOSED_BEFORE_ANSWER));
      return;
    }
    detachDeadAcpSession(state, live.connection);
    await makeChange(state, requestId, change);
    return;
  }
  if (answer.kind === "result") {
    if (state.isClosed) {
      state.deps.writeLine(controlError(requestId, CLOSED_BEFORE_ANSWER));
      return;
    }
    change.take(live);
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
}

async function handleSetModelControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const model = stringField(request, "model");
  if (model === undefined || model.trim().length === 0) {
    state.deps.writeLine(controlError(requestId, "set_model: a model is required"));
    return;
  }
  if (!model.startsWith(state.deps.prefix)) {
    state.deps.writeLine(controlError(requestId, `model ${model} is not served by this ACP session`));
    return;
  }
  await makeChange(state, requestId, {
    ask: (live: LiveSession): Promise<AcpAnswer> =>
      live.connection.request("session/set_config_option", {
        sessionId: live.acpSessionId,
        configId: "model",
        value: upstreamModelOf(model, live.roster, state.deps.prefix),
      }),
    take: (live: LiveSession): void => {
      state.currentModel = model;
      live.drawer.setModel(model);
      // An approval the earlier model was given funds no launch the next one asks for.
      state.approvedSessionPlaces.drop();
    },
    stage: (): StagedChange => stageModel(state, model),
  });
}

async function handleApplyFlagSettings(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const settings = recordField(request, "settings");
  // A single reply covers the whole write. Don't apply effort while rejecting its permissions. A permissions write is
  // Desktop's whole scope and replaces the one before (`acp-permission-rules.policy.ts`).
  if (settings?.permissions !== undefined) {
    const scope = permissionScopeOf(settings, state.deps.home);
    if (scope !== undefined) {
      state.permissionScope = scope;
      const { cwd, launch, realPlaceOf } = state.deps;
      // The session's own folders are bound once, at the first write taken: a later write grants them nothing anew.
      state.launchPlaces ??= folderPlacesOf([cwd, ...launch.addDirs], realPlaceOf);
      state.permissionPlaces = [...state.launchPlaces, ...folderPlacesOf(scope.folders, realPlaceOf)];
      state.launchRules = launchRulesOf(scope);
      state.approvedSessionPlaces.drop();
      state.deps.writeLine(controlOk(requestId));
      return;
    }
    state.deps.writeLine(unsupportedReplyOf(requestId, permissionsRefusalOf(settings, state.deps.home)));
    return;
  }
  const write = flagWriteOf(settings);
  if (write === undefined) {
    state.deps.writeLine(unsupportedReplyOf(requestId, settingsRefusalOf(request.settings)));
    return;
  }
  const { effort } = write;
  // Ultracode alone changes nothing `agy` holds: it has none, and `get_settings` says it cannot run.
  if (effort === undefined) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  await makeChange(state, requestId, {
    ask: (live: LiveSession): Promise<AcpAnswer> =>
      live.connection.request("session/set_config_option", {
        sessionId: live.acpSessionId,
        configId: "thought_level",
        value: effort,
      }),
    take: (): void => {
      state.currentEffort = effort;
      state.effortRefusal = undefined;
    },
    stage: (): StagedChange => stageEffort(state, effort),
  });
}

async function apply(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  if (state.isClosed) {
    state.deps.writeLine(controlError(requestId, CLOSED_BEFORE_ANSWER));
    return;
  }
  const subtype = stringField(request, "subtype");
  // A read of what the agent holds needs the agent. A model or effort change does not: with none connected it is
  // kept and `agy` is started with it (`applyWithoutAgent`).
  if (subtype === "get_settings" && state.live === undefined) {
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? AGENT_NOT_RUNNING));
    return;
  }
  if (subtype === "set_model") {
    await handleSetModelControl(state, requestId, request);
  } else if (subtype === "apply_flag_settings") {
    await handleApplyFlagSettings(state, requestId, request);
  } else {
    const { currentModel: model, currentEffort: effort, permissionMode } = state;
    state.deps.writeLine(
      controlOk(requestId, {
        // `agy` has no Ultracode: it is never in effect and cannot be turned on (`acp-flag-settings.policy.ts`).
        applied: { model, effort, permissionMode, ultracode: false, ultracodeAvailable: false },
        effective: { model, effortLevel: effort },
        sources: [],
        errors: [],
      }),
    );
  }
}

/** One ordered configuration channel even while a turn owns the action drain. A second switch never
 * borrows the first one's reopening promise as proof that its own model was applied. The channel is taken before the
 * request runs: sending a change to `agy` frees what waited behind it (`releaseServedChange`), and a read freed then
 * waits for that change's answer. */
async function configureSession(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const previous = state.pendingConfig;
  const done = Promise.withResolvers<void>();
  state.pendingConfig = done.promise;
  try {
    if (previous !== undefined) {
      await previous;
    }
    await apply(state, requestId, request);
  } finally {
    done.resolve();
    if (state.pendingConfig === done.promise) {
      state.pendingConfig = undefined;
    }
  }
}

export { configureSession };
