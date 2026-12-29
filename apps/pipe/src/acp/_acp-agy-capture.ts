import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The order a real `agy` told two turns in, taken from one capture of its wire and its transcript. No id, path or
 * words of the capture are kept. Across every capture taken (37 replies in 28 runs) the driver had streamed the
 * whole of a reply 83 to 467 ms before its step could be read from the transcript, and no reply was streamed twice.
 * The models draw from that law: a step records what the driver already streamed (`_acp-session-quiet-run.ts`), and
 * the one copy the driver can still send is of a reply the transcript drew in its place
 * (`acp-wakeup-copies.service.ts`).
 */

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

export { AGY_CAPTURE_OPS };
