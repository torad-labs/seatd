import type { JsonRecord } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";

/*
 * What the session does with each notice `codex app-server` sends it, by method. The methods are codex-cli 0.170.0's
 * `ServerNotification` (`codex app-server generate-ts`, stable, not experimental). The table names every method
 * (`namingEvery`), and a method outside it has its own row: a notice this session does not know is logged, never
 * dropped unseen. Rows marked "no evidence" rest only on the method's name and generated type, not on seeing Codex
 * send it. Codex's requests are `codex-server-requests.policy.ts`.
 */

const NOTIFICATIONS = [
  "error",
  "thread/started",
  "thread/status/changed",
  "thread/readState/changed",
  "thread/archived",
  "thread/deleted",
  "thread/unarchived",
  "thread/closed",
  "thread/reverted",
  "skills/changed",
  "thread/name/updated",
  "thread/section/changed",
  "thread/attachment/updated",
  "thread/goal/updated",
  "thread/prediction/updated",
  "thread/goal/cleared",
  "thread/queue/changed",
  "project/changed",
  "thread/project/updated",
  "thread/environment/connected",
  "thread/environment/disconnected",
  "thread/settings/updated",
  "thread/tokenUsage/updated",
  "turn/started",
  "hook/started",
  "turn/completed",
  "hook/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "item/started",
  "item/autoApprovalReview/started",
  "item/autoApprovalReview/completed",
  "autoApprovalReview/strictReviewRequired",
  "item/completed",
  "rawResponseItem/completed",
  "rawResponse/completed",
  "item/agentMessage/delta",
  "item/plan/delta",
  "command/exec/outputDelta",
  "process/outputDelta",
  "process/exited",
  "item/commandExecution/outputDelta",
  "item/commandExecution/terminalInteraction",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "serverRequest/resolved",
  "item/mcpToolCall/progress",
  "mcpServer/oauthLogin/completed",
  "mcpServer/startupStatus/updated",
  "mcpServer/event/stream/notification",
  "account/updated",
  "account/gatewayOAuth/changed",
  "account/rateLimits/updated",
  "app/list/updated",
  "remoteControl/status/changed",
  "externalAgentConfig/import/progress",
  "externalAgentConfig/import/completed",
  "fs/changed",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "thread/compacted",
  "model/rerouted",
  "model/verification",
  "modelProvider/authRecoveryStarted",
  "modelProvider/authRecoveryCompleted",
  "turn/moderationMetadata",
  "model/safetyBuffering/updated",
  "warning",
  "guardianWarning",
  "deprecationNotice",
  "configWarning",
  "fuzzyFileSearch/sessionUpdated",
  "fuzzyFileSearch/sessionCompleted",
  "thread/realtime/started",
  "thread/realtime/itemAdded",
  "thread/realtime/item/started",
  "thread/realtime/item/transcript/delta",
  "thread/realtime/item/completed",
  "thread/realtime/transcript/delta",
  "thread/realtime/transcript/done",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/sdp",
  "thread/realtime/error",
  "thread/realtime/closed",
  "windows/worldWritableWarning",
  "windowsSandbox/setupCompleted",
  "account/login/completed",
] as const;
type CodexNotification = (typeof NOTIFICATIONS)[number];

/**
 * What a notice does: Codex's text or thinking, a step starting or finishing, what a command prints, the thread's usage, the start or end of a
 * turn, Codex's error for a turn, a compaction, its plan or its settings, a request of Codex's resolved without the session's answer; or, for the
 * rest, logged with what Codex said for whoever reads the pipe's log, or not shown with why (the session learns it
 * another way, or it is not part of a conversation).
 */
type Handled =
  | "text"
  | "thought"
  | "item-started"
  | "item-completed"
  | "command-output"
  | "usage"
  | "turn-started"
  | "turn-completed"
  | "turn-error"
  | "compacted"
  | "plan"
  | "settings"
  | "request-resolved";
type NoticeDecision =
  | { readonly kind: Handled }
  | { readonly kind: "logged"; readonly why: string }
  | { readonly kind: "unknown"; readonly why: string }
  | { readonly kind: "not-shown"; readonly why: string };

const does = (kind: Handled): NoticeDecision => ({ kind });
const logged = (why: string): NoticeDecision => ({ kind: "logged", why });
const notShown = (why: string): NoticeDecision => ({ kind: "not-shown", why });

const THREAD_STATE = notShown("the thread's own bookkeeping; the session tracks the thread it opened itself");
const CLIENT_STATE = notShown("Codex's app state, not part of the conversation");
const TOOL_PROGRESS = notShown("progress of a step already drawn; its result is shown when it finishes");
const NO_PROCESS_API = notShown("a standalone process this session never starts");
const NO_REALTIME = notShown("a voice session this session never starts");
const OWN_REVIEWER = notShown(
  "Codex's own approval reviewer; this session asks Desktop instead (no evidence)",
);
const WARNING = logged("a warning from Codex for whoever reads the pipe's log");

const NOTICES = readerOf<CodexNotification, NoticeDecision>(
  namingEvery<CodexNotification, NoticeDecision>()([
    ["item/agentMessage/delta", does("text")],
    ["item/reasoning/textDelta", does("thought")],
    ["item/reasoning/summaryTextDelta", does("thought")],
    ["item/started", does("item-started")],
    ["item/completed", does("item-completed")],
    ["thread/tokenUsage/updated", does("usage")],
    // Codex takes `turn/interrupt` for a turn only once it has said this, after `turn/start`'s answer.
    ["turn/started", does("turn-started")],
    ["turn/completed", does("turn-completed")],
    ["error", does("turn-error")],
    ["thread/compacted", does("compacted")],

    ["turn/diff/updated", notShown("each file change is drawn from its own step")],
    // Told as facts; Desktop is drawn the steps themselves as Codex takes them.
    ["turn/plan/updated", does("plan")],
    ["item/plan/delta", notShown("Codex's plan; its steps are drawn as Codex takes them (no evidence)")],
    [
      "item/reasoning/summaryPartAdded",
      notShown("a break between thinking summaries, whose text comes as deltas"),
    ],
    ["rawResponseItem/completed", notShown("the model's raw output, already drawn from the steps it made")],
    ["rawResponse/completed", notShown("the model's raw output, already drawn from the steps it made")],
    ["serverRequest/resolved", does("request-resolved")],
    ["hook/started", notShown("Codex's own hooks; Desktop runs its own")],
    ["hook/completed", notShown("Codex's own hooks; Desktop runs its own")],
    ["item/autoApprovalReview/started", OWN_REVIEWER],
    ["item/autoApprovalReview/completed", OWN_REVIEWER],
    ["autoApprovalReview/strictReviewRequired", OWN_REVIEWER],
    ["item/commandExecution/outputDelta", does("command-output")],
    ["item/commandExecution/terminalInteraction", TOOL_PROGRESS],
    ["item/fileChange/outputDelta", TOOL_PROGRESS],
    ["item/fileChange/patchUpdated", TOOL_PROGRESS],
    ["item/mcpToolCall/progress", TOOL_PROGRESS],
    ["command/exec/outputDelta", NO_PROCESS_API],
    ["process/outputDelta", NO_PROCESS_API],
    ["process/exited", NO_PROCESS_API],

    ["thread/started", THREAD_STATE],
    ["thread/status/changed", THREAD_STATE],
    ["thread/readState/changed", THREAD_STATE],
    ["thread/archived", THREAD_STATE],
    ["thread/deleted", THREAD_STATE],
    ["thread/unarchived", THREAD_STATE],
    ["thread/closed", THREAD_STATE],
    ["thread/reverted", THREAD_STATE],
    ["thread/name/updated", THREAD_STATE],
    ["thread/section/changed", THREAD_STATE],
    ["thread/attachment/updated", THREAD_STATE],
    ["thread/goal/updated", THREAD_STATE],
    ["thread/prediction/updated", THREAD_STATE],
    ["thread/goal/cleared", THREAD_STATE],
    ["thread/queue/changed", THREAD_STATE],
    ["thread/project/updated", THREAD_STATE],
    ["thread/environment/connected", THREAD_STATE],
    ["thread/environment/disconnected", THREAD_STATE],
    ["thread/settings/updated", does("settings")],

    ["skills/changed", CLIENT_STATE],
    ["project/changed", CLIENT_STATE],
    ["mcpServer/oauthLogin/completed", CLIENT_STATE],
    ["mcpServer/startupStatus/updated", CLIENT_STATE],
    ["mcpServer/event/stream/notification", CLIENT_STATE],
    ["account/updated", CLIENT_STATE],
    ["account/gatewayOAuth/changed", CLIENT_STATE],
    ["account/rateLimits/updated", CLIENT_STATE],
    ["account/login/completed", CLIENT_STATE],
    ["app/list/updated", CLIENT_STATE],
    ["remoteControl/status/changed", CLIENT_STATE],
    ["externalAgentConfig/import/progress", CLIENT_STATE],
    ["externalAgentConfig/import/completed", CLIENT_STATE],
    ["fs/changed", CLIENT_STATE],
    ["fuzzyFileSearch/sessionUpdated", CLIENT_STATE],
    ["fuzzyFileSearch/sessionCompleted", CLIENT_STATE],
    ["modelProvider/authRecoveryStarted", CLIENT_STATE],
    ["modelProvider/authRecoveryCompleted", CLIENT_STATE],
    ["windowsSandbox/setupCompleted", CLIENT_STATE],

    ["thread/realtime/started", NO_REALTIME],
    ["thread/realtime/itemAdded", NO_REALTIME],
    ["thread/realtime/item/started", NO_REALTIME],
    ["thread/realtime/item/transcript/delta", NO_REALTIME],
    ["thread/realtime/item/completed", NO_REALTIME],
    ["thread/realtime/transcript/delta", NO_REALTIME],
    ["thread/realtime/transcript/done", NO_REALTIME],
    ["thread/realtime/outputAudio/delta", NO_REALTIME],
    ["thread/realtime/sdp", NO_REALTIME],
    ["thread/realtime/error", NO_REALTIME],
    ["thread/realtime/closed", NO_REALTIME],

    ["warning", WARNING],
    ["guardianWarning", WARNING],
    ["deprecationNotice", WARNING],
    ["configWarning", WARNING],
    ["windows/worldWritableWarning", WARNING],
    ["model/rerouted", logged("Codex answered with another model than the one asked (no evidence)")],
    ["model/verification", logged("Codex's check of the model (no evidence)")],
    ["model/safetyBuffering/updated", logged("Codex holding output for a safety check (no evidence)")],
    ["turn/moderationMetadata", logged("moderation data for a turn (no evidence)")],
  ]),
);

const NOTIFICATION_NAMES: ReadonlySet<string> = new Set(NOTIFICATIONS);

function isCodexNotification(method: string): method is CodexNotification {
  return NOTIFICATION_NAMES.has(method);
}

/**
 * The log line for Codex's notice `method`, logged for `why`, with what Codex said in it: a warning's `message`, or a
 * notice's `summary` and its `details`.
 */
function loggedNoticeLineOf(method: string, why: string, params: JsonRecord): string {
  const said = [
    stringField(params, "message") ?? stringField(params, "summary"),
    stringField(params, "details"),
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" ");
  const line = `seatd-pipe --codex: codex sent ${method}: ${why}`;
  if (said.length === 0) {
    return line;
  }
  return `${line}: ${said}`;
}

/** What the session does with Codex's notice `method`; one it does not know is logged, once for each Codex. */
function noticeDecisionOf(method: string): NoticeDecision {
  if (isCodexNotification(method)) {
    return NOTICES(method);
  }
  return { kind: "unknown", why: `a notice this session does not know (${method})` };
}

export type { NoticeDecision };
export { loggedNoticeLineOf, noticeDecisionOf };
