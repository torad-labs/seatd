import type { WaitingHook } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { correlateHook } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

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
    connection.turn &&
    run.event === "PreInvocation" &&
    run.root === run.conversation &&
    CONVERSATION.test(run.root)
  ) {
    connection.queries.identity = { conversation: run.root, model: undefined };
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
  if (run.event === "Stop" || run.event === "PreInvocation") {
    connection.redraw();
  }
  correlateHook(connection.turn, owner, run);
  connection.routes.take(run);
  if (run.event === "Stop") {
    stopHook(connection, run);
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
function stopHook(connection: TerminalOwner, run: AgyHookRun): void {
  const active = connection.turn;
  if (
    active &&
    active.step !== undefined &&
    active.invocation === active.step &&
    (run.step === undefined || run.step > active.step) &&
    run.isIdle &&
    (run.termination === "custom_hook" || run.termination === "cancelled")
  ) {
    if (active.choice?.reply) {
      connection.observe({ kind: "withdrawn", id: active.choice.reply.id });
    }
    connection.turn = undefined;
    connection.shown();
    connection.routes.settleStop(run.termination === "cancelled", run.termination === "custom_hook");
    let selectedStatus: "interrupted" | "stopped";
    if (run.termination === "cancelled") {
      selectedStatus = "interrupted";
    } else {
      selectedStatus = "stopped";
    }
    connection.observe({
      kind: "terminal",
      id: active.id,
      status: selectedStatus,
      result: { termination: run.termination, source: "native_stop" },
    });
    connection.keyboard.ownerFinished();
  } else {
    connection.redraw();
  }
}

export { receiveHook };
