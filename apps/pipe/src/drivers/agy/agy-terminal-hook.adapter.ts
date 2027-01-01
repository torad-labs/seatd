import { stringField } from "../../acp/acp-json.policy.ts";
import type { WaitingHook } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { rootCall } from "./agy-terminal-cards.adapter.ts";
import { terminalHook } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { beginConversation } from "./agy-terminal-ready.adapter.ts";
import { takeDraft } from "./agy-terminal-stop.adapter.ts";
import { readTranscript } from "./agy-terminal-transcript.adapter.ts";
import { desktopCall } from "./agy-tool-names.policy.ts";

const CONVERSATION = /^[a-f0-9-]{36}$/u;
function receiveHook(connection: TerminalOwner, hook: WaitingHook): void {
  const draft = stringField(hook.payload, "draft");
  if (draft !== undefined) {
    // AGY's editor program, and not one of its hooks: it waits for the text to leave in AGY's editor.
    hook.answer({ draft: takeDraft(connection, draft) });
    return;
  }
  const told = hookRunOf(hook);
  if (!told) {
    hook.answer({});
    return;
  }
  // The one place a call comes in, and so the one place it gets the name Desktop knows it by.
  const call = told.call && desktopCall(told.call, connection.tools.registered());
  const run = { ...told, call };
  // This hook socket was created for this single launch. Do not scan the
  // user's brain for a "new" session. Another process may start concurrently.
  if (run.event === "PreInvocation" && run.root === run.conversation && CONVERSATION.test(run.root)) {
    beginStep(connection, run.root);
  }
  const owner = connection.currentOwner();
  if (run.root !== owner) {
    // Leave an unaddressed request to AGY's own permissions and policy.
    run.answer({});
    return;
  }
  if (run.root !== run.conversation) {
    childHook(connection, run, owner);
    return;
  }
  if (run.event !== "Stop") {
    // What AGY said before this step is in its transcript, and is told before the step.
    connection.reread();
  }
  rootCall(connection, run);
  connection.routes.take(run);
  if (terminalHook(run)) {
    readTranscript(connection, run.termination);
  }
}
/** AGY goes on: with this chat, or with a new one when it was told to clear the old one. */
function beginStep(connection: TerminalOwner, root: string): void {
  if (connection.question?.state === "declined") {
    connection.question = undefined;
  }
  if (root !== connection.currentOwner()) {
    beginConversation(connection, root);
  }
}
function childHook(connection: TerminalOwner, run: AgyHookRun, owner: string): void {
  connection.reread();
  const row = connection.routes.tasks.children.get(run.conversation);
  if (row?.root !== owner) {
    connection.routes.take(run);
    return;
  }
  const resume = (): void => {
    if (!connection.isStopped && connection.routes.tasks.children.get(run.conversation) === row) {
      connection.routes.take(run);
    } else {
      run.answer({});
    }
  };
  void connection.childWire
    .atHook(run, row.call, connection.state.whole, connection.observe)
    .then(resume, resume);
}

export { receiveHook };
