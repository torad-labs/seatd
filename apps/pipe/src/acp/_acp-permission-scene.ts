import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A `seatd-pipe --acp` session whose `agy` asks leave for one call a turn, for the tests of Desktop's permission rules
 * (#135). The file system is the edge: `realPlaceOf` is a table of the one link the scene lays out, unless a test lays
 * out its own (`real-place.adapter.integration.test.ts` holds the real one).
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";
const CWD = "/workspace/project";
const LINK = "/workspace/project/escape";
const LINK_TARGET = "/etc";

interface Answer {
  readonly id: JsonValue;
  readonly result: JsonRecord;
}

interface World {
  readonly answers: Answer[];
  readonly emitted: JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

const OPTIONS = [
  { optionId: "allow", kind: "allow_once", name: "Allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
];

function commandCall(command: string): JsonRecord {
  return { kind: "execute", title: command, rawInput: { command } };
}

function readCall(path: string): JsonRecord {
  return { kind: "read", title: "Read a file", locations: [{ path }], rawInput: { path } };
}

function startCall(cwd: string): JsonRecord {
  return {
    name: "call_mcp_tool",
    rawInput: wireObject([
      ["ServerName", "ccd_session"],
      ["ToolName", "start_session"],
      ["Arguments", { cwd }],
    ]),
  };
}

function realPlaceOf(path: string): string | undefined {
  if (path === LINK || path.startsWith(`${LINK}/`)) {
    return `${LINK_TARGET}${path.slice(LINK.length)}`;
  }
  return path;
}

/** The `can_use_tool` requests Desktop was sent, each with its `request_id`. */
function askedOfDesktop(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted
    .map((line) => recordField(line, "request"))
    .filter((request): request is JsonRecord => stringField(request, "subtype") === "can_use_tool");
}

/** A session whose `agy` asks leave for `calls[n]` in turn `n + 1`, its answers recorded. */
function startSession(
  mode: string,
  calls: readonly JsonRecord[],
  options: {
    /** A path's real place; the scene's one link by default. */
    placeOf?(path: string): string | undefined;
    /** Whether `agy` holds each turn until its request is answered, so a card stays open past the turn's start. */
    readonly isHeld?: boolean;
    /** More arguments the session is launched with. */
    readonly args?: readonly string[];
  } = {},
): World {
  const { placeOf = realPlaceOf, isHeld = false, args = [] } = options;
  const answers: Answer[] = [];
  const emitted: JsonRecord[] = [];
  let prompts = 0;
  const fake = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts += 1;
      const asked = prompts;
      const asksBefore = askedOfDesktop(emitted).length;
      self.emit({
        jsonrpc: "2.0",
        id: asked,
        method: "session/request_permission",
        params: {
          sessionId: ROSTER_SESSION_ID,
          toolCall: { toolCallId: `call-${asked}`, ...calls[asked - 1] },
          options: OPTIONS,
        },
      });
      await waitUntil(
        () => answers.length >= asked || (isHeld !== true && askedOfDesktop(emitted).length > asksBefore),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const agy: FakeAgy = {
    ...fake,
    connection: {
      ...fake.connection,
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        answers.push({ id, result });
        return true;
      },
    },
  };
  const harness = createSessionHarness({ argv: [MODEL, `--permission-mode=${mode}`, ...args], agy });
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      cwd: CWD,
      home: "/home/zq",
      realPlaceOf: placeOf,
      writeLine: (line: JsonRecord): void => {
        emitted.push(line);
      },
    },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  return { answers, emitted, stdin, running };
}

async function write(world: World, id: string, permissions: JsonRecord): Promise<void> {
  world.stdin.push(controlLine(id, { subtype: "apply_flag_settings", settings: { permissions } }));
  await waitUntil(() => findControlReply(world.emitted, id) !== undefined, "the write's answer");
  const subtype = recordField(findControlReply(world.emitted, id), "response")?.subtype;
  if (subtype !== "success") {
    throw new Error(`the write ${id} was answered ${JSON.stringify(subtype)}`);
  }
}

/** Sends turn `n`, and waits until `agy`'s request in it is answered or asked of Desktop. */
async function turn(world: World, n: number): Promise<void> {
  const asksBefore = askedOfDesktop(world.emitted).length;
  world.stdin.push({ type: "user", uuid: `u-${n}`, message: { role: "user", content: `Turn ${n}` } });
  await waitUntil(
    () =>
      world.answers.some((answer) => answer.id === n) || askedOfDesktop(world.emitted).length > asksBefore,
    `turn ${n}'s request decided`,
  );
}

function selected(optionId: string): JsonRecord {
  return { outcome: { outcome: "selected", optionId } };
}

async function end(world: World): Promise<void> {
  world.stdin.end();
  await world.running;
}

export type { World };
export {
  askedOfDesktop,
  CWD,
  commandCall,
  end,
  LINK,
  readCall,
  selected,
  startCall,
  startSession,
  turn,
  write,
};
