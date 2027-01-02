import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { ReturnedMessage } from "../../stream/operation-intents.types.ts";
import { stoppedEditor } from "./agy-editor.policy.ts";
import { opensAnswer } from "./agy-terminal-end.policy.ts";
import { cutLive } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { withdrawQuestion } from "./agy-terminal-question.adapter.ts";

/**
 * AGY runs no Stop hook for its own cancel key, nor for a plain no to a question of its. Its screen is its word on
 * either, read here on each redraw while one of them waits for it, and never otherwise.
 *
 * Stopped, AGY holds no message: it dropped an input it had not begun, and put what it held queued back in its own
 * editor, all of it together. The input it was answering ends here, interrupted. What is in its editor is fetched with
 * AGY's own editor key, which hands the text over (`takeDraft`) and leaves the editor empty. That key is typed only
 * over text. With an empty editor there is nothing to fetch, and every address ends here.
 */
function stopNotice(connection: TerminalOwner, frame: string, rows: readonly JsonRecord[]): void {
  const { routes, question } = connection;
  if (routes.stopReplies.size === 0 && question?.state !== "declined") {
    return;
  }
  const { ui, inputIds } = connection.keyboard;
  const stopped = stoppedEditor(frame, ui);
  const step = rows.findLast(opensAnswer)?.step_index;
  if (stopped === undefined || stopped === "none") {
    const isAnswering = typeof step === "number" && connection.outputIds.get(step) !== undefined;
    if (stopped === "none" && inputIds.size === 0 && !isAnswering) {
      giveBack(connection, routes.screenStop());
    }
    return;
  }
  withdrawQuestion(connection);
  cutLive(connection);
  // One sent as a turn's own prompt ends as that turn. Only what waited behind an answer is taken back.
  const waiting = Array.from(inputIds).filter(([, { kind }]) => kind !== "submit");
  const returned = routes.screenStop(waiting.map(([id]) => id));
  if (typeof step === "number") {
    const id = connection.outputIds.get(step);
    if (id !== undefined) {
      connection.outputIds.delete(step);
      endInterrupted(connection, id);
    }
  }
  if (stopped === "text") {
    giveBack(connection, returned);
    connection.put(ui.keys.editor);
    return;
  }
  for (const id of connection.keyboard.handBack("").dropped) {
    endInterrupted(connection, id);
  }
  giveBack(connection, returned);
}
/** Messages a Stop met on their way to AGY's editor. AGY never had them: they are their sender's again, together. */
function giveBack(connection: TerminalOwner, returned: readonly ReturnedMessage[]): void {
  for (const message of returned) {
    connection.observe({ kind: "handedBack", ...message });
  }
  const typed = returned.filter(({ isForeign }) => isForeign !== true);
  putBack(connection, typed.map(({ text }) => text).join("\n"));
}
/** What the person has back in their input box, to go on writing. */
function putBack(connection: TerminalOwner, text: string): void {
  if (text !== "") {
    connection.observe({ kind: "draft", id: connection.routes.uuid(), text });
  }
}
function endInterrupted(connection: TerminalOwner, id: string): void {
  const result = { termination: "cancelled", source: "native_notice" };
  connection.observe({ kind: "terminal", id, status: "interrupted", isIdle: true, result });
}

/**
 * The text in AGY's editor, which AGY opened in its editor program. The answer is what the editor is left with. After
 * a Stop that is nothing: the messages are their sender's again, each told by name, and the text as AGY put it together.
 */
function takeDraft(connection: TerminalOwner, text: string): string {
  // What AGY read by now is in its transcript, and is no longer here to take back.
  connection.reread();
  const { dropped, draft } = connection.keyboard.handBack(text);
  for (const id of dropped) {
    endInterrupted(connection, id);
  }
  putBack(connection, draft);
  return "";
}

export { giveBack, stopNotice, takeDraft };
