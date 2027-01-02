import type { JsonRecord } from "./acp.types.ts";
import { pendingChangesOf } from "./acp-change-boundary.service.ts";
import { CLOSED_BEFORE_ANSWER } from "./acp-control.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { settingsAnswerOf } from "./acp-flag-settings.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { permissionListingOf } from "./acp-permission-listing.policy.ts";
import { changeModel, requestedModelOf } from "./acp-session-change.service.ts";
import { addDirectory, moveSession } from "./acp-session-folders.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { givenFoldersOf } from "./acp-session-places.service.ts";
import { answerOf } from "./acp-session-staged-change.service.ts";
import { handleApplyFlagSettings } from "./acp-settings-write.service.ts";

async function handleSetModelControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const asked = stringField(request, "model");
  if (request.model !== undefined && (asked === undefined || asked.trim().length === 0)) {
    state.deps.writeLine(controlError(requestId, "set_model: a model is a non-empty text"));
    return;
  }
  const model = await requestedModelOf(state, asked);
  if (model === undefined) {
    state.deps.writeLine(controlError(requestId, `model ${asked} is not served by this agy session`));
    return;
  }
  await changeModel(state, answerOf(state, requestId), model);
}

async function apply(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  if (state.isClosed) {
    state.deps.writeLine(controlError(requestId, CLOSED_BEFORE_ANSWER));
    return;
  }
  const subtype = stringField(request, "subtype");
  if (subtype === "set_model") {
    await handleSetModelControl(state, requestId, request);
  } else if (subtype === "add_directory") {
    await addDirectory(state, { requestId, request });
  } else if (subtype === "set_cwd") {
    await moveSession(state, { requestId, request });
  } else if (subtype === "apply_flag_settings") {
    await handleApplyFlagSettings(state, requestId, request);
  } else if (subtype === "list_permission_rules") {
    const listing = permissionListingOf(state.permissionScope, {
      cwd: state.cwd,
      addDirs: givenFoldersOf(state),
    });
    state.deps.writeLine(controlOk(requestId, listing));
  } else {
    // `get_settings`: what the session holds, whether or not an `agy` runs, as the next one starts with it.
    const { currentModel: model, currentEffort: effort, permissionMode, unusableReason } = state;
    const pending = pendingChangesOf(state.live);
    let waiting: JsonRecord = {};
    if (pending.length > 0) {
      waiting = { pending, cwd: state.cwd };
    }
    // Why no `agy` could be started with them, when one could not.
    const errors = [unusableReason].filter((reason) => reason !== undefined);
    state.deps.writeLine(
      controlOk(requestId, {
        ...settingsAnswerOf({ model, effort, permissionMode }),
        ...waiting,
        errors,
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
