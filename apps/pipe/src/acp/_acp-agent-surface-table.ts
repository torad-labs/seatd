import {
  choiceQuestion,
  commandAsk,
  type Disposition,
  type SurfaceRow,
  updateRow,
} from "./_acp-agent-surface-rows.ts";

/* What the session must do with each thing `agy` says, for the sweep in `acp-agent-surface.service.test.ts`. */

const ASK_ID = "ask-1";
/** One drawn message: its `assistant` frame and the six stream events of its content block. */
const DRAWN: readonly string[] = ["assistant", ...Array.from({ length: 6 }, () => "stream_event")];
/**
 * A question card: the tool call drawn, the state it asks of Desktop, and the card cancelled when the session ends
 * unanswered, with the state that leaves (`acp-desktop-state.service.ts`).
 */
const ASKED: readonly string[] = [
  ...DRAWN,
  "control_cancel_request",
  "control_request:can_use_tool",
  "system/session_state_changed",
  "system/session_state_changed",
  "user",
];

const SURFACE: readonly (readonly [SurfaceRow, Disposition])[] = [
  [updateRow("agent_message_chunk"), { frames: DRAWN }],
  [updateRow("agent_thought_chunk"), { frames: [...DRAWN, "system/thinking_tokens"] }],
  [updateRow("tool_call"), { frames: [...DRAWN, "user"] }],
  [updateRow("tool_call_update"), { frames: ["user"] }],
  // The size of the conversation is asked for (`get_context_usage`), not told.
  [updateRow("usage_update"), { frames: [] }],
  // A command line is also a task row of its own.
  [
    { name: "ask", news: commandAsk(ASK_ID) },
    { frames: [...ASKED, "system/task_started"], reply: "refuse" },
  ],
  [
    { name: "question", news: choiceQuestion(ASK_ID) },
    { frames: ASKED, reply: "reply" },
  ],
  [
    {
      name: "effort_refused",
      news: { kind: "effort_refused", effort: "max", message: 'gemini-4-neon has no "max" effort' },
    },
    { frames: ["system/informational"] },
  ],
  // The card closes for Desktop at once rather than at the end.
  [
    { name: "withdrawn", news: { kind: "withdrawn", id: ASK_ID }, setup: commandAsk(ASK_ID) },
    { frames: [], reply: "refuse" },
  ],
];

export { ASK_ID, SURFACE };
