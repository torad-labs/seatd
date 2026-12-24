import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The order a real `agy` told two turns in, taken from one capture of its wire and its transcript and kept
 * here with its timing, its kinds and the length of each text. The texts are made up, the same length as the real
 * ones; no id, path or words of the capture are kept. Across every capture taken (37 replies in 28 runs) the driver
 * had streamed the whole of a reply 83 to 467 ms before its step could be read from the transcript, and no reply was
 * streamed twice; this one shows the shortest lag and a longer one. The models draw from that law: a step records
 * what the driver already streamed (`_acp-session-quiet-run.ts`), and the one copy the driver can still send is of a
 * reply the transcript drew in its place (`acp-wakeup-copies.service.ts`).
 */

type CaptureChannel = "desktop" | "driver" | "transcript";

interface CaptureLine {
  /** Milliseconds after Desktop's first prompt. */
  readonly at: number;
  readonly channel: CaptureChannel;
  /** The driver update's kind, the transcript step's type, or what Desktop or `agy` did. */
  readonly kind: string;
  /** The text the line carries, made up, as long as the real one. */
  readonly text?: string;
}

/** The length of the capture's one thought. */
const THOUGHT_LENGTH = 234;
const THOUGHT_WORDS = "I will run the command, read what it prints, and then answer in one word. ";
/** A thought as long as the capture's. */
const THOUGHT: string = THOUGHT_WORDS.repeat(Math.ceil(THOUGHT_LENGTH / THOUGHT_WORDS.length)).slice(
  0,
  THOUGHT_LENGTH,
);

const AGY_CAPTURE: readonly CaptureLine[] = [
  { at: 0, channel: "desktop", kind: "prompt" },
  { at: 496, channel: "transcript", kind: "USER_INPUT" },
  { at: 4595, channel: "driver", kind: "agent_thought_chunk", text: THOUGHT },
  { at: 7402, channel: "driver", kind: "tool_call" },
  { at: 7500, channel: "transcript", kind: "PLANNER_RESPONSE" },
  { at: 10_558, channel: "driver", kind: "tool_call_update" },
  { at: 10_752, channel: "transcript", kind: "GENERIC" },
  { at: 13_421, channel: "driver", kind: "agent_message_chunk", text: "Okay" },
  { at: 13_422, channel: "desktop", kind: "prompt" },
  { at: 13_426, channel: "driver", kind: "prompt_answer" },
  { at: 13_504, channel: "transcript", kind: "PLANNER_RESPONSE", text: "Okay" },
  { at: 13_504, channel: "transcript", kind: "USER_INPUT" },
  { at: 16_976, channel: "driver", kind: "agent_message_chunk", text: "Sure" },
  { at: 17_046, channel: "driver", kind: "prompt_answer" },
  { at: 17_256, channel: "transcript", kind: "PLANNER_RESPONSE", text: "Sure" },
];

/** The capture as the quiet model's operations (`_acp-session-quiet-ops.ts`), in its order. */
const AGY_CAPTURE_OPS: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "update", update: "agent_thought_chunk" },
  { kind: "update", update: "tool_call" },
  { kind: "update", update: "tool_call_update" },
  { kind: "work" },
  { kind: "say", word: 0 },
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "reply" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "finish", end: "end_turn" },
  { kind: "reply" },
  { kind: "quiet" },
];

export type { CaptureLine };
export { AGY_CAPTURE, AGY_CAPTURE_OPS };
