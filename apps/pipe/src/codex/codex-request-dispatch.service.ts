import type { JsonRecord } from "../acp/acp.types.ts";
import { holdDrain } from "../acp/acp-action-drain.service.ts";
import { controlOk } from "../acp/acp-control-frames.policy.ts";
import { brokenLineReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { binaryVersionResponse, sessionUsageResponse } from "../acp/acp-frames.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { answerCodexSideQuestion, writeCodexGeneratedTitle } from "./codex-aside.service.ts";
import { answerCodexTaskOutput } from "./codex-command-output.service.ts";
import { writeCodexMcpPage } from "./codex-mcp-page.service.ts";
import {
  type CodexQueuedRequest,
  type CodexServedOn,
  codexRequestNameOf,
  codexUnservedReplyOf,
  isCodexQueued,
  isCodexServedOn,
} from "./codex-request-decisions.policy.ts";
import { rewindCodexConversation } from "./codex-rewind.service.ts";
import { sendCodexMessageNow } from "./codex-send-now.service.ts";
import {
  answerCodexBackgroundTasks,
  answerCodexRewindFiles,
  applyCodexFlags,
  cancelQueuedCodexMessage,
  renameCodexSession,
  setCodexModel,
  setCodexPermissionMode,
  stopCodexTask,
  writeCodexSettings,
} from "./codex-session-commands.service.ts";
import {
  handleInitializeCodex,
  writeCodexContext,
  writeCodexMcpStatus,
} from "./codex-session-controls.service.ts";
import { addCodexDirectory, setCodexCwd } from "./codex-session-folders.service.ts";
import {
  reconnectCodexMcpServer,
  setCodexMcpServers,
  toggleCodexMcpServer,
} from "./codex-session-servers.service.ts";
import { stopCodexTurn } from "./codex-stop.service.ts";

/*
 * Every Desktop `control_request` to a Codex session goes where `codex-request-decisions.policy.ts` says: served at
 * once, served at once once `initialize` is answered and from the queue before that, served from the queue, held for
 * the launcher's drain, or answered at once as not offered or as nothing to do. A line naming no request Desktop sends
 * is broken input, refused at once and never queued. Each route's handlers are a table over exactly that route's names,
 * so a request the table moves to another route does not compile until it has a handler there.
 */

type Served = (state: CodexState, asked: CodexAsked) => void;
type FromQueue = (state: CodexState, asked: CodexAsked) => Promise<void>;

const AT_ONCE = readerOf<CodexServedOn<"at-once">, Served>(
  namingEvery<CodexServedOn<"at-once">, Served>()([
    [
      "get_binary_version",
      (state: CodexState, { requestId }: CodexAsked): void => {
        state.deps.writeLine(binaryVersionResponse(requestId, state.deps.launch.version));
      },
    ],
    [
      "get_usage",
      (state: CodexState, { requestId }: CodexAsked): void => {
        const usage = {
          usage: state.lastUsage,
          model: state.currentModel,
          contextWindow: state.contextWindow,
        };
        state.deps.writeLine(sessionUsageResponse(requestId, usage));
      },
    ],
    [
      "interrupt",
      (state: CodexState, { requestId }: CodexAsked): void => {
        stopCodexTurn(state);
        state.deps.writeLine(controlOk(requestId));
      },
    ],
    ["cancel_async_message", cancelQueuedCodexMessage],
    ["update_queued_message", sendCodexMessageNow],
    ["stop_task", stopCodexTask],
    ["get_task_output", answerCodexTaskOutput],
    ["background_tasks", answerCodexBackgroundTasks],
    ["set_permission_mode", setCodexPermissionMode],
    ["rewind_files", answerCodexRewindFiles],
    ["side_question", answerCodexSideQuestion],
    ["generate_session_title", writeCodexGeneratedTitle],
  ]),
);

const ONCE_INITIALIZED = readerOf<CodexServedOn<"once-initialized">, Served>(
  namingEvery<CodexServedOn<"once-initialized">, Served>()([
    ["get_context_usage", writeCodexContext],
    ["mcp_status", writeCodexMcpStatus],
    ["mcp_read_resource", writeCodexMcpPage],
    ["set_model", setCodexModel],
    ["apply_flag_settings", applyCodexFlags],
    ["get_settings", writeCodexSettings],
    ["set_cwd", setCodexCwd],
    ["add_directory", addCodexDirectory],
    ["mcp_set_servers", setCodexMcpServers],
    ["mcp_reconnect", reconnectCodexMcpServer],
    ["mcp_toggle", toggleCodexMcpServer],
  ]),
);

const IN_QUEUE = readerOf<CodexServedOn<"in-queue">, FromQueue>(
  namingEvery<CodexServedOn<"in-queue">, FromQueue>()([
    ["initialize", handleInitializeCodex],
    ["rename_session", renameCodexSession],
    ["rewind_conversation", rewindCodexConversation],
  ]),
);

/** Whether a `once-initialized` request is served now: `initialize` is answered and none of its route waits before it. */
function canServeNow(state: CodexState): boolean {
  return (
    state.hasAnsweredInitialize &&
    !state.queued.some((entry) => entry.kind === "control" && isCodexServedOn(entry.name, "once-initialized"))
  );
}

function serveQueued(
  state: CodexState,
  name: CodexQueuedRequest,
  options: { readonly asked: CodexAsked; kick(): void },
): void {
  if (isCodexServedOn(name, "once-initialized") && canServeNow(state)) {
    ONCE_INITIALIZED(name)(state, options.asked);
    // A change may have left Codex to be restarted, which waits for whatever runs.
    options.kick();
    return;
  }
  state.queued.push({ kind: "control", name, ...options.asked });
  options.kick();
}

/** A Desktop `control_request` line, as the decision table says. */
function dispatchCodexControl(state: CodexState, line: JsonRecord, kick: () => void): void {
  const requestId = stringField(line, "request_id");
  const request = recordField(line, "request");
  if (requestId === undefined || request === undefined) {
    return;
  }
  const naming = codexRequestNameOf(request);
  if (naming.kind === "broken") {
    state.deps.writeLine(brokenLineReplyOf(requestId, naming.given));
    return;
  }
  const { name } = naming;
  const asked: CodexAsked = { requestId, request };
  if (isCodexServedOn(name, "at-once")) {
    AT_ONCE(name)(state, asked);
  } else if (isCodexServedOn(name, "drain")) {
    holdDrain(state, requestId, request, {
      canInterrupt: () => state.isTurnRunning && state.queued.length === 0,
    });
    kick();
  } else if (isCodexQueued(name)) {
    serveQueued(state, name, { asked, kick });
  } else {
    state.deps.writeLine(codexUnservedReplyOf(requestId, name));
  }
}

/** Serves a request the queue reached; only requests the table serves from the queue are queued, by name. */
async function serveQueuedCodexControl(
  state: CodexState,
  entry: Extract<CodexState["queued"][number], { readonly kind: "control" }>,
): Promise<void> {
  const { name } = entry;
  if (isCodexServedOn(name, "once-initialized")) {
    ONCE_INITIALIZED(name)(state, entry);
    return;
  }
  await IN_QUEUE(name)(state, entry);
}

export { dispatchCodexControl, serveQueuedCodexControl };
