import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { answerBeingWritten } from "../../adapters/agy-state/agy-live-answer.sqlite.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { opensAnswer } from "./agy-terminal-end.policy.ts";
import type { Live, TerminalOwner } from "./agy-terminal-owner.types.ts";

/*
 * The answer AGY is writing, passed on as AGY writes it. AGY's own record of the conversation holds it, a few words
 * newer every tenth of a second. Nothing of the text is kept: only which step it is and how much of it was passed on.
 */

const LOOK_MS = 100;

function recordOf(connection: TerminalOwner): string {
  return join(connection.profile, "conversations", `${connection.currentOwner() ?? ""}.db`);
}

/** Passes on what is new of the answer to the newest input, until the transcript holds that answer whole. */
function streamAnswer(connection: TerminalOwner, rows: readonly JsonRecord[]): void {
  const { live } = connection;
  const now = performance.now();
  const input = rows.findLast(opensAnswer)?.step_index;
  if (typeof input !== "number" || (live !== undefined && now - live.at < LOOK_MS)) {
    return;
  }
  const id = connection.outputIds.get(input);
  const newest = rows.at(-1)?.step_index;
  if (id === undefined || typeof newest !== "number") {
    return;
  }
  const answer = answerBeingWritten(recordOf(connection));
  if (answer === undefined || answer.step <= newest) {
    return;
  }
  let current = live;
  if (current?.step !== answer.step) {
    endLive(connection);
    current = { id, step: answer.step, sent: 0, at: now };
    connection.live = current;
  }
  current.at = now;
  passOn(connection, current, answer.text);
}

function passOn(connection: TerminalOwner, live: Live, text: string): void {
  const fresh = text.slice(live.sent);
  if (fresh === "") {
    return;
  }
  const isFirst = live.sent === 0;
  live.sent = text.length;
  connection.observe({ kind: "partial", id: live.id, step: live.step, text: fresh, isFirst });
}

/** Nothing more comes of the answer being passed on. */
function endLive(connection: TerminalOwner): void {
  const { live } = connection;
  connection.live = undefined;
  if (live !== undefined && live.sent > 0) {
    connection.observe({ kind: "partialEnd", id: live.id, step: live.step });
  }
}

/** What the model said at one step, whole. It ends the passing on of that step, which is given its last words first. */
function sayAnswer(
  connection: TerminalOwner,
  { step, text, model }: { readonly step: number; readonly text: string; readonly model: string },
): void {
  const { live } = connection;
  if (live !== undefined && live.step === step && live.sent > 0) {
    passOn(connection, live, text);
  } else {
    endLive(connection);
  }
  if (text.trim() !== "") {
    const contentBlock = { kind: "text" as const, text, model };
    connection.observe({ kind: "message", id: connection.currentOwner() ?? "", step, contentBlock });
  }
  endLive(connection);
}

/** A Stop can come before the transcript holds what AGY had written by then. AGY's record has it. */
function cutLive(connection: TerminalOwner): void {
  const { live } = connection;
  if (live === undefined) {
    return;
  }
  const answer = answerBeingWritten(recordOf(connection));
  if (answer?.step !== live.step) {
    endLive(connection);
    return;
  }
  sayAnswer(connection, { ...answer, model: "" });
}

export { cutLive, endLive, sayAnswer, streamAnswer };
