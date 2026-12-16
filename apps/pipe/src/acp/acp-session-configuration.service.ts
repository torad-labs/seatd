import type { JsonRecord } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { unusableReasonOf } from "./acp-control.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { launchRuleChange } from "./acp-launch-rules.policy.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

const AGENT_NOT_RUNNING =
  "agy is not running, so its settings cannot be read; it starts with the next message";

/** A model or effort the session now holds, for an `agy` that has yet to be started with it. */
interface StagedChange {
  /** Puts back what the session held before the change. */
  restore(): void;
  /** Why the change does not hold in an `agy` that opened; undefined when it does. */
  refusalAfterOpen?(): string | undefined;
}

/** Starts `agy` with the change the session holds, and answers what that open found. */
async function answerByOpening(
  state: AcpSessionState,
  requestId: string,
  staged: StagedChange,
): Promise<void> {
  let revived: Awaited<ReturnType<AcpSessionState["ensureLive"]>>;
  try {
    revived = await state.ensureLive(state.lastParsedMcp);
  } catch (error: unknown) {
    // The caller answers the failure. With no `agy` adopted the session must not keep a change Desktop is told
    // failed; one that was adopted before the throw runs with the change, and the session keeps saying so.
    if (state.live === undefined) {
      staged.restore();
    }
    throw error;
  }
  if (state.isClosed) {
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
 * A change made while no `agy` is connected. Before `initialize` it is a launch flag, kept for the open to come.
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
      return `agy did not take effort ${effort}: ${state.effortRefusal ?? "it runs at the level it has"}`;
    },
  };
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
  const { live } = state;
  if (live === undefined) {
    await applyWithoutAgent(state, requestId, stageModel(state, model));
    return;
  }
  const upstream = upstreamModelOf(model, live.roster, state.deps.prefix);
  const answer = await live.connection.request("session/set_config_option", {
    sessionId: live.acpSessionId,
    configId: "model",
    value: upstream,
  });
  if (answer.kind === "result") {
    state.currentModel = model;
    live.drawer.setModel(model);
    if (!state.isClosed) {
      state.deps.writeLine(controlOk(requestId));
    }
    return;
  }
  if (answer.kind === "ended") {
    detachDeadAcpSession(state, live.connection);
    await answerByOpening(state, requestId, stageModel(state, model));
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
  }
}

async function handleApplyFlagSettings(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const settings = recordField(request, "settings");
  // A single reply covers the whole write. Don't apply effort while rejecting its permissions.
  if (settings?.permissions !== undefined) {
    const change = launchRuleChange(settings);
    if (change !== undefined) {
      state.launchRules = { shouldAsk: false, isDenied: false, ...state.launchRules, ...change };
      state.approvedSessionPlaces.clear();
      state.deps.writeLine(controlOk(requestId));
      return;
    }
    state.deps.writeLine(unsupportedReplyOf(requestId, "Unsupported permissions; no settings changed."));
    return;
  }
  const effort = stringField(settings, "effortLevel");
  const { live } = state;
  if (effort === undefined || effort.trim().length === 0 || Object.keys(settings ?? {}).length !== 1) {
    state.deps.writeLine(unsupportedReplyOf(requestId, "Unsupported settings; no settings changed."));
    return;
  }
  if (live === undefined) {
    await applyWithoutAgent(state, requestId, stageEffort(state, effort));
    return;
  }
  const answer = await live.connection.request("session/set_config_option", {
    sessionId: live.acpSessionId,
    configId: "thought_level",
    value: effort,
  });
  if (answer.kind === "ended") {
    detachDeadAcpSession(state, live.connection);
    await answerByOpening(state, requestId, stageEffort(state, effort));
    return;
  }
  if (answer.kind !== "result") {
    if (!state.isClosed) {
      state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
    }
    return;
  }
  state.currentEffort = effort;
  state.effortRefusal = undefined;
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
}

async function apply(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  if (state.isClosed) {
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
        applied: { model, effort, permissionMode },
        effective: { model, effortLevel: effort },
        sources: [],
        errors: [],
      }),
    );
  }
}

/** One ordered configuration channel even while a turn owns the action drain. A second switch never
 * borrows the first one's reopening promise as proof that its own model was applied. */
async function configureSession(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const run = (): Promise<void> => apply(state, requestId, request);
  const pending = state.pendingConfig?.then(run, run) ?? run();
  state.pendingConfig = pending;
  try {
    await pending;
  } finally {
    if (state.pendingConfig === pending) {
      state.pendingConfig = undefined;
    }
  }
}

export { configureSession };
