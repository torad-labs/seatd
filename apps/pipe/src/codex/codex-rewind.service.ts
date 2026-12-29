import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { recordsOfJsonl } from "../acp/acp-handoff.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { sessionTranscriptOf } from "../acp/acp-session-commands.service.ts";
import { rewindMarkOf } from "../acp/acp-transcript-rewind.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { runningWorkOf } from "./codex-background.service.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { isPersonMessage } from "./codex-owed.policy.ts";
import { endCodexToRestart } from "./codex-restart-end.service.ts";

/*
 * Desktop's `rewind_conversation`: a message of the person's and all that came after it are taken back, and the
 * conversation goes on from what was said before. Codex 0.170.0 can take turns back itself (`thread/revert`) only on
 * threads of another kind than this session's, so the thread is left and the next one is told the kept part as text,
 * as one is that takes a conversation over. Files stay as they are. What the message no longer allows is answered
 * `rewound: false` with a reason, on which Desktop starts the session again at that point (`acp-fork.service.ts`).
 */

/** What becomes of a rewind: the message the conversation then ends with (null for none), or why it is not made. */
type Rewind =
  | { readonly kind: "to"; readonly leafUuid: string | null }
  | { readonly kind: "kept"; readonly reason: "target_not_found" | "state_changed" | "answered" };

function rewindOf(
  jsonl: string | undefined,
  asked: {
    readonly target: string;
    readonly lastSeen: string | undefined;
    readonly isOnlyUnanswered: boolean;
  },
): Rewind {
  const said = recordsOfJsonl(jsonl).filter((record) => stringField(record, "uuid") !== undefined);
  const at = said.findIndex((record) => stringField(record, "uuid") === asked.target);
  if (at === -1) {
    return { kind: "kept", reason: "target_not_found" };
  }
  const seen = said.findIndex((record) => stringField(record, "uuid") === asked.lastSeen);
  if (asked.lastSeen !== undefined && (seen === -1 || said.slice(seen + 1).some(isPersonMessage))) {
    return { kind: "kept", reason: "state_changed" };
  }
  if (asked.isOnlyUnanswered && said.slice(at).some((record) => record.type === "assistant")) {
    return { kind: "kept", reason: "answered" };
  }
  return { kind: "to", leafUuid: stringField(said[at - 1], "uuid") ?? null };
}

/** Served from the queue, so no turn of the session's runs meanwhile. */
async function rewindCodexConversation(state: CodexState, { requestId, request }: CodexAsked): Promise<void> {
  const target = stringField(request, "target_message_uuid");
  if (target === undefined) {
    state.deps.writeLine(
      controlError(requestId, "rewind_conversation: target_message_uuid must be a string"),
    );
    return;
  }
  const { live } = state;
  if (live !== undefined && runningWorkOf(live).size > 0) {
    state.deps.writeLine(controlOk(requestId, { rewound: false, reason: "turn_running" }));
    return;
  }
  await live?.drawer.flushTranscript();
  const { sessionId, transcript } = sessionTranscriptOf(state);
  const rewind = rewindOf(await transcript.readExisting(), {
    target,
    lastSeen: stringField(request, "last_seen_user_message_uuid"),
    isOnlyUnanswered: request.if_unanswered === true,
  });
  if (rewind.kind === "kept") {
    state.deps.writeLine(controlOk(requestId, { rewound: false, reason: rewind.reason }));
    return;
  }
  if (live !== undefined) {
    await endCodexToRestart(state, live);
  }
  await transcript.appendLine(rewindMarkOf(sessionId, rewind.leafUuid), { isRequired: true });
  state.resumeSessionId = sessionId;
  state.resumeThreadId = undefined;
  state.isThreadLeft = true;
  state.pendingHandoff = undefined;
  state.lastUsage = EMPTY_USAGE;
  state.preCompactionTokens = undefined;
  // Opened now, so that no later start finds the thread that still holds what was taken back.
  await ensureLiveCodex(state);
  state.deps.writeLine(controlOk(requestId, { rewound: true }));
}

export { rewindCodexConversation };
