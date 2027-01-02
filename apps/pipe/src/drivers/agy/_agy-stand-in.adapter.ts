import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { asksCommand } from "./_agy-question-screens.policy.ts";
import { isNamed, MODELS, QUEUED, RULES, valuesOf } from "./_agy-stand-in.policy.ts";
import { hookCommands, runShell, StandInServers } from "./_agy-stand-in-folders.adapter.ts";
import { defaultTerminal } from "./agy-terminal-profile.policy.ts";

/*
 * A stand-in for AGY, which the pipe starts as it starts AGY: on a terminal, with AGY's arguments. It draws AGY's
 * editor and footer, takes AGY's keys, writes AGY's transcript and runs the hooks of each folder it was given. No model
 * is asked. An answer says which model it is on and what it was sent. Two messages are not answered at once: one that
 * begins with HOLD is being answered until the cancel key, and one that begins with RUN calls a command first. What it
 * holds queued is in the file QUEUED of its home, for a test to see, and the rules it was started with are in RULES.
 * As it starts to answer it comes for the servers in its folders that it has no connection to, and asks its hooks
 * meanwhile. An answer to TOOLS says which tools it had listed when the hooks let it go on, and what they told it.
 */

const HOLD = "hold";
const RUN = "run ";
const TOOLS = "tools";
const EFFORTS = ["low", "high"];
const COLUMNS = 100;
const PASTE = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ESCAPE = "\u001b[";
const CLEAR_SCREEN = `${ESCAPE}H${ESCAPE}2J`;
const ANSWERING = "esc to cancel";
const END_OF_INPUT = "\u0004";
const { join, mkdirSync, readFileSync, writeFileSync }: typeof fixture = fixture;
const { keys, labels, launch }: typeof defaultTerminal = defaultTerminal;

/** The key that what was typed begins with. */
function keyAt(typed: string): string | undefined {
  return [keys.alternate, keys.editor, keys.submit, END_OF_INPUT, keys.cancel].find((one) =>
    typed.startsWith(one),
  );
}

class StandIn {
  readonly folders: readonly string[];
  /** What it was told for this session of the tools it may and may not use. */
  readonly rules: JsonRecord;
  readonly logs: string;
  readonly conversation = crypto.randomUUID();
  readonly rows: string[] = [];
  readonly queue: string[] = [];
  readonly servers = new StandInServers();
  model: string;
  effort: string;
  draft = "";
  notice = "";
  /** AGY's question about a command, while it stands on the screen. */
  question: { readonly command: string; readonly answer: PromiseWithResolvers<string> } | undefined;
  /** Settled by the cancel key. There is one exactly while a message is being answered. */
  stopped: PromiseWithResolvers<void> | undefined;

  constructor(args: readonly string[]) {
    this.folders = valuesOf(args, "--add-dir");
    this.model = valuesOf(args, "--model").at(-1) ?? "gemini-helium";
    this.effort = valuesOf(args, "--effort").at(-1) ?? "low";
    const settings = parseJsonRecordLine(valuesOf(args, launch.settings).at(-1) ?? "{}");
    this.rules = recordField(settings, launch.rules) ?? {};
    writeFileSync(join(Bun.env.HOME ?? "", RULES), JSON.stringify(this.rules));
    const brain = join(Bun.env.HOME ?? "", AGY_PROFILE, "brain");
    this.logs = join(brain, this.conversation, ".system_generated/logs");
  }

  get isAnswering(): boolean {
    return this.stopped !== undefined;
  }

  get label(): string {
    return `${MODELS.get(this.model) ?? this.model} · ${this.effort}`;
  }

  draw(): void {
    if (this.question !== undefined) {
      const asked = asksCommand(this.question.command).split("\n").join("\r\n");
      process.stdout.write(`${CLEAR_SCREEN}${asked}`);
      return;
    }
    const border = "─".repeat(COLUMNS);
    let status = labels.idle;
    if (this.isAnswering && this.queue.length > 0) {
      status = labels.queued;
    } else if (this.isAnswering) {
      status = ANSWERING;
    }
    const typed = `${labels.prompt} ${this.draft}`.trimEnd().split("\n").join("\r\n  ");
    const shown = [`  ${this.notice}`, border, typed, border, `${status}   ${this.label}`];
    process.stdout.write(`${CLEAR_SCREEN}${shown.join("\r\n")}`);
  }

  /** Writes the next row of the transcript, and answers its step. */
  record(fields: JsonRecord): number {
    const step = this.rows.length;
    const own = wireObject([
      ["step_index", step],
      ["created_at", new Date().toISOString()],
    ]);
    this.rows.push(JSON.stringify({ ...own, status: "DONE", ...fields }));
    mkdirSync(this.logs, { recursive: true });
    writeFileSync(join(this.logs, "transcript_full.jsonl"), `${this.rows.join("\n")}\n`);
    return step;
  }

  async hooks(event: string, about: JsonRecord = {}): Promise<JsonRecord> {
    const input = JSON.stringify({
      hookEventName: event,
      cwd: process.cwd(),
      conversationId: this.conversation,
      rootConversationId: this.conversation,
      ...about,
    });
    let said: JsonRecord = {};
    for (const command of this.folders.flatMap((folder) => hookCommands(folder, event))) {
      said = parseJsonRecordLine(await runShell(command, input)) ?? said;
    }
    return said;
  }

  /** What its hooks tell it before it asks its model, which it keeps in its record. */
  async beginInvocation(): Promise<string[]> {
    const steps = arrayField(await this.hooks("PreInvocation"), "injectSteps").filter(isJsonRecord);
    return steps.map((step) => {
      const content = stringField(recordField(step, "systemMessage"), "systemMessage") ?? "";
      this.record({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content });
      return content;
    });
  }

  async answer(message: string): Promise<void> {
    this.notice = "";
    this.stopped = Promise.withResolvers<void>();
    this.draw();
    const content = `<USER_REQUEST>\n${message}\n</USER_REQUEST>`;
    this.record({ type: "USER_INPUT", source: "USER_EXPLICIT", content });
    this.servers.connect(this.folders).catch(lost);
    const told = await this.beginInvocation();
    const tools = Object.fromEntries(this.servers.tools);
    if (message.startsWith(HOLD)) {
      await this.stopped.promise;
      this.cancel();
      return;
    }
    let said = `${this.label}: ${message}`;
    if (message.startsWith(RUN)) {
      said = await this.call(message.slice(RUN.length));
    } else if (message.startsWith(TOOLS)) {
      said = JSON.stringify({ tools, told });
    }
    this.record({ type: "PLANNER_RESPONSE", source: "MODEL", content: said });
    await this.hooks("Stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    this.stopped = undefined;
    const next = this.queue.splice(0).join("\n");
    this.draw();
    if (next !== "") {
      await this.answer(next);
    }
  }

  /** Runs its hook before a command, then asks on its screen, as AGY does, and says what came of it. Nothing is run. */
  async call(command: string): Promise<string> {
    const args = { [wireNames.commandLine]: command, [wireNames.cwd]: process.cwd() };
    const name = "run_command";
    this.record({
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: "",
      [wireNames.toolCalls]: [{ name, args }],
    });
    const stepIdx = this.rows.length;
    const toolCall = { id: crypto.randomUUID(), name, args };
    const { decision } = await this.hooks("PreToolUse", { toolCall, stepIdx });
    if (decision !== "allow" && decision !== "force_ask") {
      return `not asked: ${command}`;
    }
    if (isNamed(arrayField(this.rules, "deny"), command)) {
      return `ruled out: ${command}`;
    }
    if (decision === "allow" && isNamed(arrayField(this.rules, "allow"), command)) {
      return `ran: ${command}`;
    }
    const answer = Promise.withResolvers<string>();
    this.question = { command, answer };
    this.draw();
    const typed = await answer.promise;
    this.question = undefined;
    this.draw();
    if (typed === keys.submit) {
      this.record({ type: "GENERIC", source: "MODEL", content: "done" });
      return `ran: ${command}`;
    }
    // The words of a no are written down as an input.
    const words = typed.slice(typed.indexOf(PASTE) + PASTE.length, typed.indexOf(PASTE_END));
    this.record({ type: "GENERIC", source: "MODEL", status: "ERROR", content: "declined" });
    const content = `<USER_REQUEST>\n${words}\n</USER_REQUEST>`;
    this.record({ type: "USER_INPUT", source: "USER_EXPLICIT", content });
    return `refused: ${command}, ${words}`;
  }

  /** What AGY does on its cancel key: no hook runs, and what it held queued is in its editor, all of it together. */
  cancel(): void {
    this.record({ type: "PLANNER_RESPONSE", source: "MODEL", status: "CANCELED", content: "" });
    this.stopped = undefined;
    this.draft = this.queue.splice(0).join("\n");
    this.notice = `${labels.answer} ${labels.stopped}`;
    this.draw();
  }

  /** Opens the editor's text in the program it was started with as its editor. */
  async edit(): Promise<void> {
    mkdirSync(this.logs, { recursive: true });
    const file = join(this.logs, "draft.txt");
    writeFileSync(file, this.draft);
    await runShell(`${Bun.env[wireNames.editor]} "$1"`, "", [file]);
    this.draft = readFileSync(file, "utf8").trimEnd();
    this.draw();
  }

  enter(): void {
    const message = this.draft;
    this.draft = "";
    const [command, name = ""] = message.split(" ");
    if (command === keys.picker) {
      const at = name.lastIndexOf("-");
      this.model = name.slice(0, at);
      this.effort = name.slice(at + 1);
    } else if (this.isAnswering) {
      this.queue.push(message);
      writeFileSync(join(Bun.env.HOME ?? "", QUEUED), this.queue.join("\n"));
    } else if (message !== "") {
      this.answer(message).catch(lost);
    }
    this.draw();
  }

  press(key: string): void {
    if (key === keys.submit || key === keys.alternate) {
      this.enter();
    } else if (key === keys.cancel) {
      this.stopped?.resolve();
    } else if (key === keys.editor) {
      this.edit().catch(lost);
    } else if (key === END_OF_INPUT) {
      process.exit(0);
    }
  }

  /** What was typed: pasted text, AGY's keys, and letters. */
  take(typed: string): void {
    if (this.question !== undefined) {
      this.question.answer.resolve(typed);
      return;
    }
    let rest = typed;
    while (rest !== "") {
      const end = rest.indexOf(PASTE_END);
      const key = keyAt(rest);
      if (rest.startsWith(PASTE) && end > 0) {
        this.draft += rest.slice(PASTE.length, end);
        rest = rest.slice(end + PASTE_END.length);
      } else if (key === undefined) {
        this.draft += rest.slice(0, 1);
        rest = rest.slice(1);
      } else {
        this.press(key);
        rest = rest.slice(key.length);
      }
    }
  }
}

function lost(error: unknown): void {
  process.stdout.write(`${CLEAR_SCREEN}the stand-in failed: ${String(error)}`);
  process.exit(1);
}

/** What comes before the arguments: the runtime, and this file. */
const OWN_ARGUMENTS = 2;
const given: readonly string[] = process.argv.slice(OWN_ARGUMENTS);
if (given[0] === "models") {
  const rows = Array.from(MODELS).flatMap(([id, label]) =>
    EFFORTS.map((effort) => `${id}-${effort}\t${label} (${effort})`),
  );
  process.stdout.write(`${rows.join("\n")}\n`);
} else {
  const agy = new StandIn(given);
  process.stdin.setRawMode(true);
  agy.draw();
  const decoder = new TextDecoder();
  for await (const bytes of process.stdin) {
    agy.take(decoder.decode(bytes, { stream: true }));
  }
}
