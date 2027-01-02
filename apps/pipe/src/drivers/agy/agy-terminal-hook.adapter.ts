import { messageOf } from "@seatd/protocol/thrown-error";
import { sessionBriefOf } from "../../acp/acp-brief.policy.ts";
import { stringField } from "../../acp/acp-json.policy.ts";
import type { WaitingHook } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { contextSteps } from "./agy-pipe-context.policy.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { rootCall } from "./agy-terminal-cards.adapter.ts";
import { type ClaudeContext, readClaudeContext } from "./agy-terminal-context.adapter.ts";
import { isMidAnswer, terminalHook } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { beginConversation } from "./agy-terminal-ready.adapter.ts";
import { takeDraft } from "./agy-terminal-stop.adapter.ts";
import { chatRows, readTranscript } from "./agy-terminal-transcript.adapter.ts";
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
  let withheld: string | undefined;
  if (run.event === "PreToolUse" && told.call) {
    withheld = connection.tools.withheld(told.call);
  }
  if (run.root !== run.conversation && withheld === undefined) {
    childHook(connection, run, owner);
    return;
  }
  if (run.event !== "Stop") {
    // What AGY said before this step is in its transcript, and is told before the step.
    connection.reread();
  }
  if (run.root === run.conversation) {
    rootCall(connection, run);
  }
  if (withheld !== undefined) {
    run.answer({
      decision: "deny",
      reason: `The MCP server "${withheld}" is turned off in this session, or was taken out of it.`,
    });
    return;
  }
  if (run.event === "PreInvocation") {
    beginInvocation(connection, run);
    return;
  }
  connection.routes.take(run);
  if (terminalHook(run)) {
    readTranscript(connection, run);
  }
}
/**
 * AGY is about to ask its model. It is told what Desktop tells a model, and the person's Claude memory and skill index,
 * that its chat does not hold: all of it at first and after a compaction, and what changed otherwise. AGY's own record
 * says what the chat holds, and the memory and skills are read from disk again for each call, so nothing of either is
 * kept here. An answer that AGY starts has the tools it is told of first.
 */
function beginInvocation(connection: TerminalOwner, run: AgyHookRun): void {
  const { options, routes, tools } = connection;
  const tell = (context: ClaudeContext): void => {
    const brief = sessionBriefOf({
      desktopPrompt: routes.instructions,
      servers: tools.known(),
      offServerNames: tools.off(),
      models: options.launch.modelIds ?? [],
      memory: context.memory,
      skillIndex: context.skillIndex,
    });
    routes.take(run, contextSteps(brief, chatRows(connection)));
  };
  let listing: Promise<void> | undefined;
  if (!isMidAnswer(chatRows(connection))) {
    listing = tools.met();
  }
  const { cwd } = routes;
  const places = options.claude;
  if (cwd === undefined || places === undefined) {
    // Nothing of the person's Claude setup is named, so only Desktop's words are told.
    const told = (): void => tell({});
    if (listing === undefined) {
      told();
      return;
    }
    void listing.then(told, told);
    return;
  }
  const read = (): Promise<ClaudeContext> => readClaudeContext(cwd, places, options.log);
  const unread = (error: unknown): void => {
    // What the chat holds of them stays in force: it is told nothing rather than told they are gone.
    options.log(
      `seatd-pipe: the Claude memory and skills could not be read for this model call: ${messageOf(error)}`,
    );
    routes.take(run);
  };
  void (listing ?? Promise.resolve()).then(read, read).then(tell, unread);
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
