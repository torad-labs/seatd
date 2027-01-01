import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { stoppedEditor } from "./agy-editor.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/**
 * AGY runs no Stop hook for its own cancel key. Its screen is its word on a Stop typed as that key, read here on
 * each redraw while such a Stop waits for its answer, and never otherwise.
 *
 * Stopped, AGY holds no message: it dropped an input it had not begun, and put what it held queued back in its own
 * editor, all of it together. So each message typed that AGY never read is told here, once. One sent to wait behind
 * an answer is handed back by name, which is how Desktop returns it to its own input. One sent as a turn's prompt
 * ends as that turn, interrupted, and so does the input AGY had read and was answering. The copy in AGY's editor is
 * cleared with AGY's own key, because those messages are Desktop's again. That key is typed only over text: on an
 * empty editor AGY gives it another meaning. Every address ends here, and nothing is kept of the Stop.
 */
function stopNotice(connection: TerminalOwner, frame: string, rows: readonly JsonRecord[]): void {
  if (connection.routes.stopReplies.size === 0) {
    return;
  }
  const { ui } = connection.keyboard;
  const stopped = stoppedEditor(frame, ui);
  if (stopped === undefined) {
    return;
  }
  if (stopped === "none") {
    connection.routes.screenStop();
    return;
  }
  if (stopped === "text") {
    connection.put(ui.keys.clear);
  }
  const ended: string[] = [];
  const step = rows.findLast((row) => row.type === "USER_INPUT")?.step_index;
  if (typeof step === "number") {
    const id = connection.outputIds.get(step);
    if (id !== undefined) {
      connection.outputIds.delete(step);
      ended.push(id);
    }
  }
  const back: string[] = [];
  for (const { id, kind } of connection.keyboard.giveBack()) {
    if (kind === "submit") {
      ended.push(id);
    } else {
      back.push(id);
    }
  }
  connection.routes.screenStop(back);
  for (const id of back) {
    connection.observe({ kind: "handedBack", id });
  }
  for (const id of ended) {
    const result = { termination: "cancelled", source: "native_notice" };
    connection.observe({ kind: "terminal", id, status: "interrupted", isIdle: true, result });
  }
}

export { stopNotice };
