import {
  arrayField,
  canonicalJsonOf,
  isJsonRecord,
  numberField,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { stepStatusOf } from "../../acp/acp-wakeup.policy.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { cancelledBy, permissionEdits } from "./agy-direct-approval.policy.ts";
import type { Answer } from "./agy-direct-hook.types.ts";
import { digest, editorRows } from "./agy-editor.policy.ts";
import { isOnPage, type Question, questionOf, shownIn } from "./agy-question.policy.ts";
import type { AskedQuestion, TerminalOwner } from "./agy-terminal-owner.types.ts";
import { safePaste } from "./agy-terminal-text.policy.ts";
import { desktopCall } from "./agy-tool-names.policy.ts";

/*
 * AGY decides what it asks leave for, and asks on its own screen. Its question goes to Desktop as it is, and Desktop's
 * answer goes back as the keys AGY takes for it. What is kept is the address of the answer, for as long as the
 * question is on the screen.
 */

const MCP_PREFIX = /^mcp_/u;

/** A call AGY has made and not finished, as its own record of the conversation has it. */
interface OpenCall {
  readonly conversation: string;
  readonly step: number;
  readonly name: string;
  readonly input: JsonRecord;
}
function openCalls(connection: TerminalOwner, conversation: string): OpenCall[] {
  const path = join(
    connection.profile,
    "brain",
    conversation,
    ".system_generated/logs/transcript_full.jsonl",
  );
  const rows = ownerRows(path) ?? [];
  const planner = rows.findLast((row) => row.type === "PLANNER_RESPONSE" && row.source === "MODEL");
  const start = numberField(planner, "step_index");
  if (start === undefined) {
    return [];
  }
  const done = new Set(
    rows
      .filter((row) => row.type === "GENERIC" && stepStatusOf(row) !== "RUNNING")
      .map((row) => row.step_index),
  );
  return arrayField(planner, "tool_calls")
    .filter(isJsonRecord)
    .map((call, i) => ({
      conversation,
      step: start + 1 + i,
      name: stringField(call, "name") ?? "",
      input: recordField(call, "args") ?? {},
    }))
    .filter(({ step }) => !done.has(step));
}
/** The words of a call that its question shows: its tool's name, and its arguments as they are or as paths are cut. */
function wordsOf({ name, input }: OpenCall, cwd: string): string[] {
  const texts = Object.values(input).filter((value) => typeof value === "string");
  return [
    name.replace(MCP_PREFIX, "").replace("_", "/"),
    ...texts.map((text) => text.replace(`${cwd}/`, "")),
  ];
}
/** The call this question is about. AGY names none: of several open ones it is the one whose words it shows. */
function callOf(connection: TerminalOwner, question: Question): OpenCall | undefined {
  const owner = connection.currentOwner();
  if (owner === undefined || owner === "") {
    return undefined;
  }
  let conversations = [owner];
  if (question.agent !== undefined) {
    conversations = Array.from(connection.routes.tasks.children.keys());
  }
  const calls = conversations.flatMap((conversation) => openCalls(connection, conversation));
  const [only] = calls;
  if (calls.length === 1) {
    return only;
  }
  const { cwd = "" } = connection.routes;
  const shown = calls.map((call) => shownIn(question, wordsOf(call, cwd), connection.keyboard.ui));
  const most = Math.max(0, ...shown);
  if (most === 0) {
    return undefined;
  }
  return calls[shown.indexOf(most)];
}

/** Desktop is told that this question is no longer AGY's to have answered. */
function withdrawQuestion(connection: TerminalOwner): void {
  const { question } = connection;
  connection.question = undefined;
  if (question?.state === "asked") {
    connection.observe({ kind: "withdrawn", id: question.id });
  }
}
function ask(connection: TerminalOwner, question: Question, call: OpenCall | undefined): void {
  const id = crypto.randomUUID();
  let name = question.title;
  let input: JsonRecord = { question: question.details };
  let use: string = id;
  if (call !== undefined) {
    const { conversation, step } = call;
    use = connection.childWire.cursors.get(conversation)?.calls.get(step) ?? id;
    ({ name, input } = desktopCall(
      { id: use, name: call.name, input: call.input },
      connection.tools.registered(),
    ));
  }
  connection.question = {
    id,
    call: use,
    address: question.address,
    step: call?.step,
    inputHash: digest(canonicalJsonOf(input)),
    state: "asked",
  };
  let child: { child?: string } = {};
  if (question.agent !== undefined && call !== undefined) {
    child = { child: call.conversation };
  }
  connection.observe({ kind: "ask", id, call: use, name, input, ...child });
}

/** AGY opened the page of the agent that asks, which alone has a no. A page of another question is only closed. */
function refuseOnPage(connection: TerminalOwner, frame: string, asked: AskedQuestion): boolean {
  const { ui } = connection.keyboard;
  const { refused } = asked;
  if (refused === undefined) {
    return false;
  }
  if (!frame.split("\n").some((row) => ui.patterns.page.test(row))) {
    // Until AGY draws the page the box stands there as it did.
    return questionOf(frame, ui)?.address === asked.address;
  }
  let keys = ui.keys.cancel;
  if (isOnPage(frame, refused, ui)) {
    keys = `${ui.keys.refuse}${ui.keys.cancel}`;
  }
  connection.question = undefined;
  connection.put(keys);
  return true;
}
/** What AGY asks on the screen it has just drawn. */
function relayQuestion(connection: TerminalOwner, frame: string): void {
  const { ui } = connection.keyboard;
  const open = connection.question;
  if (open && refuseOnPage(connection, frame, open)) {
    return;
  }
  const question = questionOf(frame, ui);
  if (question === undefined) {
    // A screen with neither a question nor the editor is one AGY is still drawing, or a menu of its own.
    if (open && open.state !== "declined" && editorRows(frame, ui)) {
      withdrawQuestion(connection);
    }
    return;
  }
  if (connection.isClosing) {
    // Nobody is there to answer. AGY's own key for no, which an agent's box does not have: AGY closes that one.
    withdrawQuestion(connection);
    if (question.agent === undefined && !connection.keyboard.busy()) {
      connection.keyboard.press(crypto.randomUUID(), ui.keys.cancel);
    }
    return;
  }
  const isSame = open?.address === question.address;
  if (isSame && open?.state === "asked") {
    return;
  }
  const call = callOf(connection, question);
  if (isSame && open?.step === call?.step) {
    return;
  }
  withdrawQuestion(connection);
  ask(connection, question, call);
}
function decline(connection: TerminalOwner, asked: AskedQuestion): void {
  connection.question = { ...asked, state: "declined" };
}

/**
 * A no, and the reason given with it. AGY takes a reason as the text under its own no, all in one write: down to that
 * row, AGY's key to add words, the words, Enter. A plain no is AGY's Esc, which stops its turn as it does at its own
 * screen. An agent's box has no no, so its page is opened for it.
 */
function refuse(
  connection: TerminalOwner,
  asked: AskedQuestion,
  question: Question,
  reason: string | undefined,
): void {
  const { keys } = connection.keyboard.ui;
  if (question.agent !== undefined) {
    connection.question = { ...asked, state: "answered", refused: question };
    connection.put(keys.manage);
    return;
  }
  decline(connection, asked);
  if (reason === undefined || !safePaste(reason)) {
    connection.put(keys.cancel);
    return;
  }
  const down = `${keys.down}${keys.between}`.repeat(question.refusal);
  connection.put(`${down}${keys.amend}\x1b[200~${reason}\x1b[201~${keys.submit}`);
}
function answerQuestion(
  connection: TerminalOwner,
  command: Answer,
  frame: string,
): Extract<Dispatch, "answered" | "expired" | "scope_mismatch"> {
  const { id } = command;
  const { ui } = connection.keyboard;
  const asked = connection.question;
  if (asked?.state !== "asked" || asked.id !== id || command.kind === "hostReply") {
    return "expired";
  }
  const question = questionOf(frame, ui);
  const isOther = command.kind === "decision" && command.call !== undefined && command.call !== asked.call;
  if (isOther || question?.address !== asked.address) {
    return "expired";
  }
  if (command.kind === "cancel") {
    connection.observe({ kind: "callbackIssue", id, reason: cancelledBy(command) });
    refuse(connection, asked, question, undefined);
    return "answered";
  }
  permissionEdits(command, connection.observe);
  if (command.verdict === "deny") {
    let reason = command.message;
    if (command.isInterrupt === true) {
      reason = undefined;
    }
    refuse(connection, asked, question, reason);
    return "answered";
  }
  if (command.answer !== undefined && digest(canonicalJsonOf(command.answer)) !== asked.inputHash) {
    // AGY's question takes a yes to the call as it stands. The person said yes to another one.
    connection.observe({ kind: "callbackIssue", id, reason: "updatedInput" });
    refuse(connection, asked, question, undefined);
    return "scope_mismatch";
  }
  connection.question = { ...asked, state: "answered" };
  if (question.agent === undefined) {
    connection.put(ui.keys.submit);
  } else {
    connection.put(ui.keys.approve);
  }
  return "answered";
}

export { answerQuestion, relayQuestion, withdrawQuestion };
