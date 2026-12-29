import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import {
  ACP_PROTOCOL_VERSION,
  acpConfigOptionsOf,
  isRpcId,
  jsonRpcError,
  jsonRpcResult,
  METHOD_NOT_FOUND_CODE,
  type RpcId,
  SERVER_ERROR_CODE,
  sessionUpdateFrame,
} from "./acp-translator.policy.ts";
import type { OpenTurn, PendingPrompt } from "./acp-translator-answers.service.ts";
import { handleCancel } from "./acp-translator-cancel.service.ts";
import type { AcpModes } from "./acp-translator-modes.service.ts";
import { emptyTranslatorOutput, textOf } from "./translator-wire.policy.ts";

const SET_MODE = "set_mode";

interface OpenAcpPrompt {
  readonly prompt: string;
  readonly native: string;
  readonly call: string;
  readonly kind: "permission" | "question";
  readonly callFingerprint?: string;
}

interface PendingAcpConfig {
  readonly rpcId: RpcId;
  readonly configId: "model" | "thought_level" | "mode";
  readonly value: string;
}

interface AcpClientHost {
  readonly sessionId: string;
  readonly model: string;
  readonly effort: string;
  readonly activeTurn: OpenTurn | undefined;
  readonly pendingPrompts: Map<string, PendingPrompt>;
  readonly openRequests: Map<string, OpenAcpPrompt>;
  readonly openRequestsByNative: Map<string, string>;
  readonly pendingConfigs: Map<string, PendingAcpConfig>;
  readonly modes: AcpModes;
  hasAction(actionName: string): boolean;
  nextActionId(prefix: string): string;
  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction;
}

function handleSetConfig(host: AcpClientHost, id: RpcId, params: Fields): TranslatorOutput {
  const { configId, value } = params;
  if ((configId !== "model" && configId !== "thought_level") || !isName(value)) {
    return {
      frames: [jsonRpcError(id, SERVER_ERROR_CODE, { message: "invalid config option" })],
      actions: [],
    };
  }
  return setting(host, { rpcId: id, configId, value });
}

function handleSetMode(host: AcpClientHost, id: RpcId, { modeId }: Fields): TranslatorOutput {
  if (!isName(modeId)) {
    return { frames: [jsonRpcError(id, SERVER_ERROR_CODE, { message: "missing modeId" })], actions: [] };
  }
  return setting(host, { rpcId: id, configId: "mode", value: modeId });
}

/** The action that changes what an editor calls `configId`, and what a pipe calls that. */
function actionFor(configId: PendingAcpConfig["configId"]): {
  readonly action: string;
  readonly key: string;
} {
  switch (configId) {
    case "model":
      return { action: "set_model", key: "model" };
    case "thought_level":
      return { action: "set_effort", key: "effort" };
    default:
      return { action: SET_MODE, key: "mode" };
  }
}

function setting(host: AcpClientHost, asked: PendingAcpConfig): TranslatorOutput {
  const { rpcId, configId, value } = asked;
  const { action, key } = actionFor(configId);
  if (!host.hasAction(action)) {
    return {
      frames: [jsonRpcError(rpcId, METHOD_NOT_FOUND_CODE, { message: `${action} unavailable` })],
      actions: [],
    };
  }
  const actionId = host.nextActionId("acp-config");
  host.pendingConfigs.set(actionId, asked);
  return {
    frames: [],
    actions: [
      host.makeAction(actionId, action, {
        payload: { value, [key]: value },
        target: { kind: "config", id: key },
      }),
    ],
  };
}

/** The answer to an editor's request for a session, which is the one the pipe already has. */
function sessionFrames(host: AcpClientHost, id: RpcId): string[] {
  let modes: Fields = {};
  if (host.hasAction(SET_MODE)) {
    modes = host.modes.described();
  }
  return [
    jsonRpcResult(id, {
      sessionId: host.sessionId,
      ...modes,
      configOptions: acpConfigOptionsOf(host.model, host.effort),
    }),
    sessionUpdateFrame(host.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [],
    }),
  ];
}

function handleAcpClientRequest(
  host: AcpClientHost,
  id: RpcId,
  options: { readonly method: string; readonly params: Fields },
): TranslatorOutput {
  if (options.method === "initialize") {
    return {
      frames: [
        jsonRpcResult(id, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: { promptCapabilities: { image: false } },
        }),
      ],
      actions: [],
    };
  }
  if (options.method === "session/new") {
    if (host.modes.holds(id)) {
      return emptyTranslatorOutput();
    }
    return { frames: sessionFrames(host, id), actions: [] };
  }
  if (options.method === "session/prompt") {
    const inputId = host.nextActionId("acp-input");
    host.pendingPrompts.set(inputId, { rpcId: id, isCancelled: false });
    return {
      frames: [],
      actions: [host.makeAction(inputId, "input", { payload: { text: textOf(options.params.prompt) } })],
    };
  }
  if (options.method === "session/set_config_option") {
    return handleSetConfig(host, id, options.params);
  }
  if (options.method === "session/set_mode") {
    return handleSetMode(host, id, options.params);
  }
  return {
    frames: [jsonRpcError(id, METHOD_NOT_FOUND_CODE, { message: `unsupported method ${options.method}` })],
    actions: [],
  };
}

/** What the editor's reply to a request says to the program. */
function answerOf(kind: OpenAcpPrompt["kind"], { outcome, content, answers, action }: Fields): Fields {
  if (kind === "question") {
    if (isObject(content)) {
      return { answers: content };
    }
    if (isObject(answers)) {
      return { answers };
    }
    if (action === "accept") {
      return { answers: {} };
    }
    // Declined with no answers, and not without the field: the catalog of an adapter may ask for it.
    return { decision: "deny", answers: {} };
  }
  if (
    isObject(outcome) &&
    outcome.outcome === "selected" &&
    (outcome.optionId === "allow_once" || outcome.optionId === "allow")
  ) {
    return { decision: "allow" };
  }
  return { decision: "deny" };
}

function handleAcpClientResponse(host: AcpClientHost, id: RpcId, record: Fields): TranslatorOutput {
  const key = String(id);
  const open = host.openRequests.get(key);
  if (open === undefined) {
    return emptyTranslatorOutput();
  }
  host.openRequests.delete(key);
  host.openRequestsByNative.delete(open.native);
  let result: Fields = {};
  if (isObject(record.result)) {
    ({ result } = record);
  }
  const { kind, native, prompt, call, callFingerprint } = open;
  return {
    frames: [],
    actions: [
      host.makeAction(host.nextActionId(`acp-${kind}`), kind, {
        payload: {
          native,
          prompt,
          call,
          ...(callFingerprint !== undefined && { callFingerprint }),
          ...answerOf(kind, result),
        },
        target: { kind: "prompt", id: prompt },
      }),
    ],
  };
}

function handleAcpClientRecord(host: AcpClientHost, record: Fields): TranslatorOutput {
  if (!isName(record.method)) {
    if (isRpcId(record.id)) {
      return handleAcpClientResponse(host, record.id, record);
    }
    return emptyTranslatorOutput();
  }
  let params: Fields = {};
  if (isObject(record.params)) {
    ({ params } = record);
  }
  if (record.id === undefined) {
    if (record.method === "session/cancel") {
      return handleCancel(host);
    }
    return emptyTranslatorOutput();
  }
  if (!isRpcId(record.id)) {
    return emptyTranslatorOutput();
  }
  return handleAcpClientRequest(host, record.id, { method: record.method, params });
}

export type { AcpClientHost, OpenAcpPrompt, PendingAcpConfig };
export { handleAcpClientRecord, sessionFrames };
