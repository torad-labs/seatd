import { arrayField, isJsonRecord, parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { QUEUED } from "./_agy-stand-in.policy.ts";
import { defaultTerminal } from "./agy-terminal-profile.policy.ts";

/*
 * A stand-in for AGY, which the pipe starts as it starts AGY: on a terminal, with AGY's arguments. It draws AGY's
 * editor and footer, takes AGY's keys, writes AGY's transcript and runs the hooks of each folder it was given. No model
 * is asked. An answer says which model it is on and what it was sent. Two messages are not answered at once: one that
 * begins with HOLD is being answered until the cancel key, and one that begins with RUN calls a command first. What it
 * holds queued is in the file QUEUED of its home, for a test to see.
 */

const HOLD = "hold";
const RUN = "run ";
const MODELS: ReadonlyMap<string, string> = new Map([
  ["gemini-helium", "Gemini Helium"],
  ["gemini-neon", "Gemini Neon"],
]);
const EFFORTS = ["low", "high"];
const COLUMNS = 100;
const PASTE = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ESCAPE = "\u001b[";
const CLEAR_SCREEN = `${ESCAPE}H${ESCAPE}2J`;
const ANSWERING = "esc to cancel";
const END_OF_INPUT = "\u0004";
const { existsSync, join, mkdirSync, readFileSync, writeFileSync }: typeof fixture = fixture;
const { keys, labels }: typeof defaultTerminal = defaultTerminal;

/** The value after each `flag` among the arguments. */
function valuesOf(args: readonly string[], flag: string): readonly string[] {
  return args.flatMap((arg, at) => {
    const value = args[at + 1];
    if (arg !== flag || value === undefined) {
      return [];
    }
    return [value];
  });
}

function hookCommands(folder: string, event: string): readonly string[] {
  const file = join(folder, ".agents/hooks.json");
  if (!existsSync(file)) {
    return [];
  }
  return Object.values(parseJsonRecordLine(readFileSync(file, "utf8")) ?? {})
    .filter(isJsonRecord)
    .flatMap((group) => arrayField(group, event))
    .filter(isJsonRecord)
    .flatMap((entry) => [entry, ...arrayField(entry, "hooks").filter(isJsonRecord)])
    .flatMap((hook) => stringField(hook, "command") ?? []);
}

async function runShell(command: string, input: string, args: readonly string[] = []): Promise<string> {
  const child = Bun.spawn(["/bin/sh", "-c", command, "sh", ...args], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [said] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return said;
}

/** The key that what was typed begins with. */
function keyAt(typed: string): string | undefined {
  return [keys.alternate, keys.recall, keys.editor, keys.submit, END_OF_INPUT, keys.cancel].find((one) =>
    typed.startsWith(one),
  );
}

class StandIn {
  readonly folders: readonly string[];
  readonly logs: string;
  readonly conversation = crypto.randomUUID();
  readonly rows: string[] = [];
  readonly queue: string[] = [];
  model: string;
  effort: string;
  draft = "";
  notice = "";
  /** Settled by the cancel key. There is one exactly while a message is being answered. */
  stopped: PromiseWithResolvers<void> | undefined;

  constructor(args: readonly string[]) {
    this.folders = valuesOf(args, "--add-dir");
    this.model = valuesOf(args, "--model").at(-1) ?? "gemini-helium";
    this.effort = valuesOf(args, "--effort").at(-1) ?? "low";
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
    this.rows.push(JSON.stringify({ [wireNames.stepIndex]: step, status: "DONE", ...fields }));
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

  async answer(message: string): Promise<void> {
    this.notice = "";
    this.stopped = Promise.withResolvers<void>();
    this.draw();
    await this.hooks("PreInvocation");
    const content = `<USER_REQUEST>\n${message}\n</USER_REQUEST>`;
    this.record({ type: "USER_INPUT", source: "USER_EXPLICIT", content });
    if (message.startsWith(HOLD)) {
      await this.stopped.promise;
      this.cancel();
      return;
    }
    let said = `${this.label}: ${message}`;
    if (message.startsWith(RUN)) {
      said = await this.call(message.slice(RUN.length));
    }
    const stepIdx = this.record({ type: "PLANNER_RESPONSE", source: "MODEL", content: said });
    await this.hooks("Stop", { stepIdx, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    this.stopped = undefined;
    const next = this.queue.splice(0).join("\n");
    this.draw();
    if (next !== "") {
      await this.answer(next);
    }
  }

  /** Asks its hook before a command, as AGY does, and says what came of it. Nothing is run. */
  async call(command: string): Promise<string> {
    const args = { [wireNames.commandLine]: command, [wireNames.cwd]: process.cwd() };
    const toolCall = { id: crypto.randomUUID(), name: "run_command", args };
    const stepIdx = this.rows.length;
    const { decision } = await this.hooks("PreToolUse", { toolCall, stepIdx });
    if (decision === "deny") {
      this.record({ type: "GENERIC", source: "MODEL", status: "ERROR", content: "refused" });
      return `refused: ${command}`;
    }
    this.record({ type: "GENERIC", source: "MODEL", content: "done" });
    return `ran: ${command}`;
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
    } else if (key === keys.recall) {
      this.draft = this.queue.splice(0).join("\n");
      this.draw();
    } else if (key === END_OF_INPUT) {
      process.exit(0);
    }
  }

  /** What was typed: pasted text, AGY's keys, and letters. */
  take(typed: string): void {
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
