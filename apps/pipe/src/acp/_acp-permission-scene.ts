import { expect } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { type AgentReply, askOf, createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A `seatd-pipe --agy` session whose `agy` asks leave for one call a turn, for the tests of Desktop's permission rules
 * (#135). The file system is the edge: `realPlaceOf` is a table of the one link the scene lays out, unless a test lays
 * out its own (`real-place.adapter.integration.test.ts` holds the real one).
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";
const CWD = "/workspace/project";
const LINK = "/workspace/project/escape";
const LINK_TARGET = "/etc";

interface World {
  /** What `agy` was told of each call it waited on. */
  readonly answers: readonly AgentReply[];
  readonly emitted: JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

function commandCall(command: string): JsonRecord {
  return { name: "run_command", title: "run_command", rawInput: wireObject([["CommandLine", command]]) };
}

function readCall(path: string): JsonRecord {
  return { name: "read_file", title: "read_file", rawInput: wireObject([["Path", path]]) };
}

function writeCall(path: string): JsonRecord {
  return {
    name: "write_file",
    title: "write_file",
    rawInput: wireObject([
      ["Path", path],
      ["Content", "x"],
    ]),
  };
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
  const emitted: JsonRecord[] = [];
  let prompts = 0;
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      prompts += 1;
      const asked = prompts;
      const asksBefore = askedOfDesktop(emitted).length;
      self.emit(askOf({ toolCallId: `call-${asked}`, ...calls[asked - 1] }));
      await waitUntil(
        () =>
          self.replies.length >= asked || (isHeld !== true && askedOfDesktop(emitted).length > asksBefore),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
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
  return { answers: agy.replies, emitted, stdin, running };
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
      world.answers.some((answer) => answer.id === `call-${n}`) ||
      askedOfDesktop(world.emitted).length > asksBefore,
    `turn ${n}'s request decided`,
  );
}

/** The calls `agy` was told may run, in the order it was told. */
function callsAllowed(world: World): readonly string[] {
  return world.answers.filter((answer) => answer.decision === "allow").map((answer) => answer.id);
}

/** The call of turn `n` may run. */
function allowed(n: number): AgentReply {
  return { id: `call-${n}`, decision: "allow" };
}

/** The call of turn `n` may not run, as `why` says. */
function refused(n: number, why: string): AgentReply {
  return { id: `call-${n}`, decision: "refuse", text: expect.stringContaining(why) };
}

/** Why `agy` is told a call may not run: Desktop's rules or its mode forbid it, or the person did. */
const BY_SETTINGS = "The user's settings do not allow this call";
const BY_PERSON = "The user did not allow this call";

async function end(world: World): Promise<void> {
  world.stdin.end();
  await world.running;
}

export type { World };
export {
  allowed,
  askedOfDesktop,
  BY_PERSON,
  BY_SETTINGS,
  CWD,
  callsAllowed,
  commandCall,
  end,
  LINK,
  readCall,
  refused,
  startCall,
  startSession,
  turn,
  write,
  writeCall,
};
