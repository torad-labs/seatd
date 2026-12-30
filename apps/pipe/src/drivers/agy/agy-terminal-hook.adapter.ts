import type { WaitingHook } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { stopEvidence } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { nativeInputStep, readTranscript } from "./agy-terminal-transcript.adapter.ts";

const CONVERSATION = /^[a-f0-9-]{36}$/u;
function receiveHook(connection: TerminalOwner, hook: WaitingHook): void {
  const { standard } = connection.options;
  const run = hookRunOf(hook);
  if (!run) {
    hook.answer({});
    return;
  }
  // This hook socket was created for this single launch. Do not scan the
  // user's brain for a "new" session. Another process may start concurrently.
  if (
    standard &&
    !connection.queries.identity &&
    run.event === "PreInvocation" &&
    run.root === run.conversation &&
    CONVERSATION.test(run.root)
  ) {
    connection.queries.identity = { conversation: run.root, model: undefined };
    connection.observe({ kind: "nativeIdentity", id: run.root, conversation: run.root });
  }
  const owner = connection.currentOwner();
  if (run.root !== owner) {
    // Leave an unaddressed request to AGY's own permissions and policy.
    run.answer({});
    return;
  }
  if (run.root !== run.conversation) {
    if (standard) {
      childHook(connection, run, owner);
    } else {
      run.answer({});
    }
    return;
  }
  if (run.event === "PreInvocation") {
    connection.redraw();
  }
  const stop = stopEvidence(run, owner, hook.payload);
  let inputStep: number | undefined;
  if (stop && (stop.step !== undefined || stop.lastUserInput !== undefined)) {
    inputStep = nativeInputStep(connection.profile, owner, stop);
  }
  connection.routes.take(run, inputStep);
  if (stop && connection.screen !== undefined) {
    readTranscript(connection, connection.screen.frame(), stop);
  }
}
function childHook(connection: TerminalOwner, run: AgyHookRun, owner: string): void {
  connection.redraw();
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
