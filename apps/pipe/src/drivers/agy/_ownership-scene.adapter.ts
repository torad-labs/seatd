import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { ClaudePlaces } from "../../adapters/host-files/claude-typed-skill.adapter.ts";
import { exchangeRecords } from "../../adapters/sqlite/exchange.sqlite.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { type Call, type DesktopInput, encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { received } from "./_desktop-stdio.adapter.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const COLUMNS = 80;
const { rmSync, temporary }: typeof fixture = fixture;

// No open command or model process. Supply only endpoint observations and
// record bytes at the real adapter's final PTY boundary. MCP uses a private
// loopback transport, with Desktop as the only RPC responder.
const bar = "─".repeat(COLUMNS);
const panel = ["owner", bar, ">", bar, "? for shortcuts   Gemini Helium · low"].join("\n");
interface OwnershipScene {
  dir: string;
  adapter: InteractiveAgy;
  wall: InteractiveAgy;
  writes: string[];
  frames: JsonRecord[];
  bound: ReturnType<typeof bindOperations>;
  db: ReturnType<typeof exchangeRecords>;
  reply(...response: [id: string, result: JsonRecord, error?: string]): Dispatch | Promise<Dispatch>;
  control(call: Call): Dispatch | Promise<Dispatch>;
  ask(...question: [name: string, call: string, input: JsonRecord]): {
    answers: JsonRecord[];
    id: string;
    gone: PromiseWithResolvers<void>;
  };
  show(view: string): void;
  close(): Promise<void>;
}

/** A scene's AGY, told the person's Claude setup at `claude` when the scene names one. */
function terminal(dir: string, launch: readonly string[], claude?: ClaudePlaces): InteractiveAgy {
  const adapter = new InteractiveAgy({
    start: (): never => {
      throw new Error("This scene starts no program");
    },
    standard: { folder: dir, library: "" },
    binary: "",
    prefix: "claude-antigravity--",
    launch: parseClaudeArgs(launch, { fallbackVersion: "2.1.358" }),
    model: "gemini-helium",
    effort: "low",
    log: (): void => undefined,
    witness: {
      dir,
      binDir: dir,
      generation: "fixture",
      origin: { bootId: undefined, pidDomain: undefined },
      close: (): void => undefined,
    },
    ...(claude && { claude }),
  });
  return adapter;
}
function callers(
  wall: InteractiveAgy,
  frames: JsonRecord[],
  bound: OwnershipScene["bound"],
): Pick<OwnershipScene, "reply" | "control" | "ask"> {
  const reply = (id: string, result: JsonRecord, error?: string): Dispatch | Promise<Dispatch> =>
    bound.read(
      encodeDesktop({
        type: "control_response",
        id,
        result,
        ...(error !== undefined && error !== "" && { error }),
      }),
    );
  const control = (call: Call): Dispatch | Promise<Dispatch> => bound.read(encodeDesktop(call));
  const ask = (
    name: string,
    call: string,
    input: JsonRecord,
  ): { answers: JsonRecord[]; id: string; gone: PromiseWithResolvers<void> } => {
    const gone = Promise.withResolvers<void>();
    const answers: JsonRecord[] = [];
    const run = hookRunOf({
      payload: {
        conversationId: "root",
        hookEventName: "PreToolUse",
        toolCall: { id: call, name, args: input },
      },
      gone: gone.promise,
      answer: (value: JsonRecord): void => {
        answers.push(value);
        gone.resolve();
      },
    });
    if (!run) {
      throw new Error("bad hook fixture");
    }
    wall.routes.take(run);
    return { answers, id: String(frames.at(-1)?.request_id), gone };
  };
  return { reply, control, ask };
}
/** `claude` says where in the scene's folder the person's Claude setup lies, when it has one. */
function scene(launch: readonly string[] = [], claude?: (dir: string) => ClaudePlaces): OwnershipScene {
  const dir = temporary("seatd-ownership-");
  const writes: string[] = [];
  const frames: JsonRecord[] = [];
  let frame = panel;
  const adapter = terminal(dir, launch, claude?.(dir));
  const translator = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) => {
    frames.push(JSON.parse(line));
  });
  const bound = bindOperations({ translator, adapter }, dir);
  const wall = adapter;
  Object.assign(adapter, {
    profile: dir,
    mode: "default",
    roster: agyRosterOf("gemini-helium-low\tGemini Helium (Low)"),
    screen: { frame: () => frame, [Symbol.dispose]: (): void => undefined },
    term: { write: (key: string) => writes.push(key), close: (): void => undefined },
  });
  wall.routes.cwd = dir;
  const { reply, control, ask } = callers(wall, frames, bound);
  const db = exchangeRecords(bound.path);
  return {
    bound,
    wall,
    adapter,
    control,
    reply,
    ask,
    frames,
    writes,
    db,
    dir,
    show(view: string): void {
      frame = view;
      wall.redraw();
    },
    async close(): Promise<void> {
      wall.finish();
      await bound.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      const output = received(frames);
      if (JSON.stringify(output) !== JSON.stringify(frames)) {
        throw new Error("Desktop lost or reordered a callback");
      }
    },
  };
}
/** AGY's editor program hands over the text in AGY's editor. The reply is what the editor is left with. */
function handOver(s: OwnershipScene, draft: string): JsonRecord[] {
  const answers: JsonRecord[] = [];
  receiveHook(s.wall, {
    payload: { draft },
    gone: new Promise<void>(() => undefined),
    answer: (value: JsonRecord): void => {
      answers.push(value);
    },
  });
  return answers;
}
function paste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;
const KEY_INTERVAL = 400;
function liveEditor(s: OwnershipScene): { file: string; live(bodies: string[], draft?: string): void } {
  const root = "owned";
  const directory = join(s.dir, "brain", root, ".system_generated", "logs");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "transcript_full.jsonl");
  writeFileSync(file, "");
  Object.assign(s.adapter.queries, { identity: { conversation: root, model: undefined } });
  let clock = 0;
  Object.assign(s.adapter.keyboard, {
    clock: () => {
      clock += KEY_INTERVAL;
      return clock;
    },
  });
  const live = (bodies: string[], draft = ""): void => {
    let selectedPrompt: string;
    if (draft) {
      selectedPrompt = `> ${draft}`;
    } else {
      selectedPrompt = ">";
    }
    let selectedHint: "press ↑ to edit queued messages" | "esc to cancel";
    if (bodies.length > 0) {
      selectedHint = "press ↑ to edit queued messages";
    } else {
      selectedHint = "esc to cancel";
    }
    s.show(
      [
        "owner",
        ...bodies.map((x) => `▸ ${x}`),
        bar,
        selectedPrompt,
        bar,
        `${selectedHint}    Gemini Helium · low`,
      ].join("\n"),
    );
  };

  return { file, live };
}

function queue(
  s: OwnershipScene,
  live: ReturnType<typeof liveEditor>["live"],
  inputs: DesktopInput[],
): unknown[] {
  const writes: unknown[] = [];
  const rows: string[] = [];
  live(rows);
  for (const record of inputs) {
    writes.push(s.bound.read(encodeDesktop(record)));
    live(rows, "A");
    rows.push("A");
    live(rows);
  }
  return writes;
}

const row = (content: string, index: number): string =>
  `${JSON.stringify({
    type: "USER_INPUT",
    status: "DONE",
    source: "USER_EXPLICIT",
    content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>`,
    [wireNames.stepIndex]: index,
  })}\n`;

/** AGY's finished answer, as its transcript records one. */
const said = (content: string, index: number): string =>
  `${JSON.stringify({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    source: "MODEL",
    content,
    [wireNames.stepIndex]: index,
  })}\n`;

export { bar, handOver, liveEditor, type OwnershipScene, panel, paste, queue, row, said, scene };
