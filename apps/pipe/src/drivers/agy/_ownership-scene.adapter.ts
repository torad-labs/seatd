import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { exchangeRecords } from "../../adapters/sqlite/exchange.sqlite.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { type Call, encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { received } from "./_desktop-stdio.adapter.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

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

function terminal(dir: string): InteractiveAgy {
  const adapter = new InteractiveAgy({
    standard: { folder: dir, library: "", namespace: [] },
    binary: "",
    prefix: "claude-antigravity--",
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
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
function scene(): OwnershipScene {
  const dir = temporary("seatd-ownership-");
  const writes: string[] = [];
  const frames: JsonRecord[] = [];
  let frame = panel;
  const adapter = terminal(dir);
  const translator = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) => {
    frames.push(JSON.parse(line));
  });
  const bound = bindOperations({ translator, adapter }, dir);
  const wall = adapter;
  Object.assign(adapter, {
    profile: dir,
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
function paste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

export { bar, type OwnershipScene, panel, paste, scene };
