import type { JsonRecord } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { unusableReasonOf } from "./acp-control.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { launchRuleChange } from "./acp-launch-rules.policy.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

async function reviveAfterEndedControl(
  state: AcpSessionState,
  requestId: string,
  restore: () => void,
): Promise<void> {
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed) {
    return;
  }
  if (revived === undefined) {
    restore();
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? "agy is unavailable"));
    return;
  }
  state.deps.writeLine(controlOk(requestId));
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
    state.currentModel = model;
    state.deps.writeLine(controlOk(requestId));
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
    const previous = state.currentModel;
    state.currentModel = model;
    await reviveAfterEndedControl(state, requestId, (): void => {
      state.currentModel = previous;
    });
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
    state.currentEffort = effort;
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  const answer = await live.connection.request("session/set_config_option", {
    sessionId: live.acpSessionId,
    configId: "thought_level",
    value: effort,
  });
  if (answer.kind === "ended") {
    detachDeadAcpSession(state, live.connection);
    const previous = state.currentEffort;
    state.currentEffort = effort;
    await reviveAfterEndedControl(state, requestId, (): void => {
      state.currentEffort = previous;
    });
    return;
  }
  if (answer.kind !== "result") {
    if (!state.isClosed) {
      state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
    }
    return;
  }
  state.currentEffort = effort;
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
}

async function apply(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  if (state.isClosed) {
    return;
  }
  const subtype = stringField(request, "subtype");
  // Flags can be staged before initialize. An unsuccessful open is not a return to that pre-launch state.
  if (
    state.live === undefined &&
    (state.unusableReason !== undefined || state.hasEmittedSystemInit || subtype === "get_settings")
  ) {
    state.deps.writeLine(controlError(requestId, "The agent is not available to confirm the configuration."));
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
