// The chat as a whole: its model and mode, everything else Desktop can ask, and closing, reopening and forking it.

import { claudeProjectFolderOf } from "../apps/pipe/src/acp/acp-args.policy.ts";
import { claudeConfigDirOf, claudeTranscriptPathOf } from "../apps/pipe/src/acp/acp-files.adapter.ts";
import {
  arrayField,
  isJsonRecord,
  recordField,
  stringField,
  wireObject,
} from "../apps/pipe/src/acp/acp-json.policy.ts";
import { requests } from "../apps/pipe/src/translators/_desktop-cases.ts";
import { encodeDesktop } from "../apps/pipe/src/translators/desktop-wire.policy.ts";
import type { Desk } from "./_agy-use-case-desk.ts";
import { Flow, needs, type Run } from "./_agy-use-case-flow.ts";

const WORD = "HERON";
const RECALL = "Say only the word I asked you to remember.";
const CONTRACT = new URL("../docs/desktop-agy-contract/operations.json", import.meta.url);
const CONTROL = "desktop/controls/out/";
/** What the contract calls a request the pipe answers from AGY. Any other one may be refused, in words. */
const SERVED: readonly string[] = ["native", "composed"];
/**
 * Requests that are a case of their own in some flow, or that would sign someone in or send something to somebody: no
 * sample of them is sent.
 */
const LEFT_OUT: ReadonlySet<string> = new Set([
  "add_directory",
  "cancel_async_message",
  "claude_authenticate",
  "claude_oauth_callback",
  "claude_oauth_wait_for_completion",
  "end_session",
  "get_task_output",
  "initialize",
  "interrupt",
  "message_rated",
  "report_under_notice",
  "set_model",
  "set_permission_mode",
  "stop_task",
  "submit_feedback",
  "submit_survey_feedback",
  "ui_attach",
  "ui_detach",
  "ultrareview_launch",
  "update_queued_message",
]);

/** The requests the contract says are served, by name. */
async function servedNames(): Promise<ReadonlySet<string>> {
  const contract: unknown = await Bun.file(CONTRACT).json();
  if (!isJsonRecord(contract)) {
    throw new Error("the contract cannot be read");
  }
  const rows = arrayField(contract, "desktop_rows").filter(isJsonRecord);
  const served = rows.filter((row) => {
    const isControl = stringField(row, "id")?.startsWith(CONTROL) === true;
    return isControl && SERVED.includes(stringField(row, "classification") ?? "");
  });
  return new Set(served.map((row) => stringField(recordField(row, "source"), "name") ?? ""));
}

/** Every other request Desktop can send, all at once. Each is answered, and each the contract says is served, is. */
async function asksTheRest(flow: Flow): Promise<void> {
  const { desk } = flow;
  const served = await servedNames();
  const sent = requests().filter(({ name }) => !LEFT_OUT.has(name));
  const answers = new Map<string, string>();
  await flow.step(`answers ${sent.length} other requests of Desktop's`, async () => {
    await Promise.all(
      sent.map(async (one) => {
        const line: unknown = JSON.parse(encodeDesktop(one));
        if (isJsonRecord(line)) {
          const answer = await desk.answerTo(recordField(line, "request") ?? {});
          answers.set(one.name, stringField(answer, "error") ?? "");
        }
      }),
    );
    return "";
  });
  const refused = [...answers].filter(([name, error]) => error !== "" && served.has(name));
  await Promise.all(
    refused.map(async ([name, error]) => {
      await flow.step(`serves ${name}`, () => Promise.reject(new Error(error)));
    }),
  );
}

async function settings(flow: Flow, other: string): Promise<void> {
  const { desk, folder } = flow;
  await flow.step("switches the mode to plan and back", async () => {
    await desk.request({ subtype: "set_permission_mode", mode: "plan" });
    const planned = await desk.reply("Say only PLANNED.");
    await desk.request({ subtype: "set_permission_mode", mode: "acceptEdits" });
    const asked = desk.asked.length;
    const said = await desk.reply("Create a file named edits.txt with the text YES. Then say DONE.");
    needs(await Bun.file(`${folder}/edits.txt`).exists(), `in accept-edits mode no file was made: ${said}`);
    needs(desk.asked.length === asked, "in accept-edits mode the person was asked");
    return planned;
  });
  await flow.step("adds a folder", async () => {
    const extra = `${flow.run.folder}/extra`;
    await Bun.write(`${extra}/far.txt`, "the animal is OTTER\n");
    await desk.request(
      wireObject([
        ["subtype", "add_directory"],
        ["mount_path", extra],
      ]),
    );
    const said = await desk.reply(`Read ${extra}/far.txt and say only the animal.`);
    needs(said.includes("OTTER"), `answered: ${said}`);
    return said;
  });
  await asksTheRest(flow);
  await flow.step("switches the model between answers", async () => {
    const switched = await desk.request({ subtype: "set_model", model: other });
    const said = await desk.reply("Say only SWITCHED.");
    needs(said.includes("SWITCHED"), `answered: ${said}`);
    return stringField(switched, "requested_model") ?? "";
  });
}

/** Opens a chat with other launch arguments and asks it one thing. */
async function opens(
  run: Run,
  name: string,
  how: { readonly args: readonly string[]; readonly ask: string; check(said: string, desk: Desk): void },
): Promise<void> {
  const flow = new Flow("session", run);
  await flow.step(name, async () => {
    const desk = flow.start(how.args);
    await desk.open();
    const said = await desk.reply(how.ask);
    how.check(said, desk);
    return said;
  });
  await flow.current?.close();
}

function recalls(said: string): void {
  needs(said.includes(WORD), `answered: ${said}`);
}

async function sessionFlow(run: Run): Promise<void> {
  const flow = new Flow("session", run);
  const desk = flow.start();
  await flow.step("opens", async () => {
    await desk.open();
    return await desk.reply(`Remember the word ${WORD}. Say only OK.`);
  });
  await settings(flow, run.other);
  const { chat } = desk;
  await flow.step("ends when Desktop closes it", async () => {
    await desk.request({ subtype: "end_session", reason: "host_closing" });
    return "";
  });
  await desk.close();
  await flow.step("leaves the chat's history where Desktop reads it", async () => {
    const path = claudeTranscriptPathOf(claudeConfigDirOf(Bun.env), {
      projectSlug: claudeProjectFolderOf(flow.folder),
      sessionId: chat,
    });
    const file = Bun.file(path ?? "");
    needs(await file.exists(), `there is no ${path}`);
    const kept = await file.text();
    needs(kept.includes(WORD) && kept.includes("SWITCHED"), "the file misses a part of the chat");
    return `${kept.split("\n").length - 1} lines`;
  });
  await Promise.all([
    opens(run, "reopens the chat", { args: [`--resume=${chat}`], ask: RECALL, check: recalls }),
    opens(run, "opens a chat AGY does not know, in a mode it has no name for", {
      args: [`--resume=${crypto.randomUUID()}`, "--permission-mode", "dontAsk"],
      ask: "Say only YES.",
      check: (said: string): void => needs(said.includes("YES"), `answered: ${said}`),
    }),
    opens(run, "opens with every permission given", {
      args: ["--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions"],
      ask: "Create a file named free.txt with the text YES. Then say DONE.",
      check: (said: string, free: Desk): void =>
        needs(free.asked.length === 0, `the person was asked: ${said}`),
    }),
  ]);
  // The chat is open in one place at a time, so its fork comes after it was reopened and closed.
  await opens(run, "forks the chat, in plan mode", {
    args: [`--resume=${chat}`, "--fork-session", "--permission-mode", "plan"],
    ask: RECALL,
    check: (said: string, fork: Desk): void => {
      recalls(said);
      needs(fork.chat !== chat, "the fork kept the id of the chat it was made from");
    },
  });
}

export { sessionFlow };
