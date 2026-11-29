import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonLines, writeFile } from "./_transcript-locator-fixtures.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/** How much of an ISO timestamp names its day, `YYYY-MM-DD`, and how much names its second. */
const DAY_CHARACTERS = 10;
const SECOND_CHARACTERS = 19;
/** Codex's own instructions ride in the first line of every rollout, so that line is long. */
const INSTRUCTIONS_LENGTH = 22_000;
/** The session_meta line is stamped this long after the session was created, as Codex writes it with the first turn. */
const META_AFTER_CREATION_MS = 3000;
const HOLDER_IDENTITY = /^(?<pid>\d+) (?<parentPid>\d+)\n/u;

/** A disposable process with real rollout descriptors and otherwise uninterpreted argv. */
interface RolloutWriter extends AsyncDisposable {
  readonly process: SeatProcess;
  readonly args: readonly string[];
}

type Environment = Readonly<Record<string, string>>;

interface RolloutOptions {
  readonly extraDescriptors?: number;
  readonly extraChildren?: number;
  readonly toolChildren?: number;
  readonly evidenceChildren?: readonly {
    readonly paths: readonly string[];
    readonly environment?: Environment;
  }[];
  readonly isWrapped?: boolean;
  readonly isReadOnly?: boolean;
  readonly wrapperDepth?: number;
  readonly environment?: Environment;
  readonly childEnvironment?: Environment;
  readonly toolEnvironment?: Environment;
  /** These tools use the holder binary, not Apple's cat, so macOS shows their environment. */
  readonly hasToolsShowingEnvironment?: boolean;
}

interface HolderNode {
  readonly mode?: "r" | "a" | "cat";
  readonly paths?: readonly string[];
  readonly extraDescriptors?: number;
  readonly environment?: Environment;
  readonly children?: readonly HolderNode[];
  readonly args?: readonly string[];
}

/** A waiting wrapper owns no rollout descriptor; the writer owns the files at the end of its child chain. */
function holderTree(request: {
  paths: readonly string[];
  args: readonly string[];
  options: RolloutOptions;
}): HolderNode {
  const { paths, args, options } = request;
  let mode: "r" | "a" = "a";
  if (options.isReadOnly === true) {
    mode = "r";
  }
  let toolMode: "r" | "cat" = "cat";
  if (options.hasToolsShowingEnvironment === true) {
    toolMode = "r";
  }
  const extraDescriptors = options.extraDescriptors ?? 0;
  const tool: HolderNode = { mode: toolMode, environment: options.toolEnvironment ?? {} };
  const tools = Array.from({ length: options.toolChildren ?? 0 }, () => tool);
  let writer: HolderNode = {
    mode,
    paths,
    extraDescriptors,
    args,
    children: [
      ...(options.evidenceChildren ?? []).map(
        (evidence): HolderNode => ({ mode, extraDescriptors, ...evidence }),
      ),
      ...tools,
    ],
  };
  if (options.isWrapped !== true) {
    return writer;
  }
  for (let depth = 1; depth < (options.wrapperDepth ?? 1); depth += 1) {
    writer = { args, children: [writer] };
  }
  return {
    args,
    children: [
      ...Array.from({ length: options.extraChildren ?? 0 }, (): HolderNode => ({ mode: "cat" })),
      { ...writer, environment: options.childEnvironment ?? {} },
    ],
  };
}

/** Each child has a length-prefixed argv and environment overlay; paths and harness arguments are never shell text. */
function nodeWords(node: HolderNode): readonly string[] {
  const paths = node.paths ?? [];
  const children = node.children ?? [];
  return [
    node.mode ?? "r",
    String(node.extraDescriptors ?? 0),
    String(paths.length),
    ...paths,
    String(children.length),
    ...children.flatMap((child) => {
      const environment = Object.entries(child.environment ?? {}).map(([key, value]) => `${key}=${value}`);
      const words = [String(environment.length), ...environment, ...nodeWords(child)];
      return [String(words.length), ...words];
    }),
    ...(node.args ?? []),
  ];
}

let compiledHolder: string | undefined;

/** Build once per test runner with the host toolchain; the native fixture is not part of the daemon. */
function holderBinary(): string {
  if (compiledHolder !== undefined) {
    return compiledHolder;
  }
  const directory = mkdtempSync(join(tmpdir(), "seatd-rollout-holder-"));
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  const binary = join(directory, "hold-rollouts");
  const result = Bun.spawnSync([
    "cc",
    "-std=c11",
    "-O2",
    "-o",
    binary,
    join(import.meta.dir, "_rollout-holder.c"),
  ]);
  if (!result.success) {
    throw new Error(`compiling the rollout holder failed: ${result.stderr.toString()}`);
  }
  compiledHolder = binary;
  return binary;
}

interface HeldRollout extends RolloutWriter {
  readonly parentPid: number;
}

async function spawnHolder(
  node: HolderNode,
  options: { readonly mode: "root" | "detached"; readonly environment?: Environment },
): Promise<HeldRollout> {
  const binary = holderBinary();
  const startedAtMs = Date.now();
  // A Bun process can add threads even after its ready signal, invalidating a Linux scan between its two reads.
  const child = Bun.spawn([binary, options.mode, ...nodeWords(node)], {
    env: { ...process.env, ...options.environment },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  // Closing the lifetime pipe ends the whole tree, even when the test runner itself goes away.
  const dispose = async (): Promise<void> => {
    child.stdin.end();
    await child.exited;
    // In detached mode the writer outlives its launcher and still owns stderr.
    await stderr;
  };
  const reply = await new Response(child.stdout).text().catch(async (error: unknown) => {
    await dispose();
    throw error;
  });
  const identity = HOLDER_IDENTITY.exec(reply);
  if (identity === null) {
    await dispose();
    throw new Error(`rollout holder exited before readiness: ${await stderr}`);
  }
  const received = reply.slice(identity[0].length).split("\0");
  received.pop();
  return {
    process: { pid: Number(identity.groups?.pid), startedAtMs },
    parentPid: Number(identity.groups?.parentPid),
    args: received,
    [Symbol.asyncDispose]: dispose,
  };
}

function holdRollouts(
  paths: readonly string[],
  args: readonly string[] = [],
  options: RolloutOptions = {},
): Promise<RolloutWriter> {
  return spawnHolder(holderTree({ paths, args, options }), {
    mode: "root",
    environment: options.environment ?? {},
  });
}

/** A writer reparented after its launcher exits, still held by the test runner's lifetime pipe. */
function detachedRollout(path: string): Promise<HeldRollout> {
  return spawnHolder({ mode: "a", paths: [path] }, { mode: "detached" });
}

function utcParts(wallMs: number): { readonly day: string; readonly stamp: string } {
  const iso = new Date(wallMs).toISOString();
  return {
    day: iso.slice(0, DAY_CHARACTERS).replaceAll("-", "/"),
    stamp: iso.slice(0, SECOND_CHARACTERS).replaceAll(":", "-"),
  };
}

/** A rollout as Codex files it: `<root>/YYYY/MM/DD/rollout-<start>-<id>.jsonl`, opening with its session_meta. */
function writeRollout(options: {
  readonly root: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly startedAtMs: number;
  readonly userText?: string;
  /** The id the session_meta names, when it is not the one the file name ends with. */
  readonly metaId?: string;
}): string {
  const { day, stamp } = utcParts(options.startedAtMs);
  const path = join(options.root, day, `rollout-${stamp}-${options.sessionId}.jsonl`);
  const meta = {
    timestamp: new Date(options.startedAtMs + META_AFTER_CREATION_MS).toISOString(),
    type: "session_meta",
    payload: {
      id: options.metaId ?? options.sessionId,
      timestamp: new Date(options.startedAtMs).toISOString(),
      cwd: options.cwd,
      originator: "codex-tui",
      instructions: "x".repeat(INSTRUCTIONS_LENGTH),
    },
  };
  const turn = {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: options.userText ?? "hi" }],
    },
  };
  writeFile(path, jsonLines([meta, turn]));
  return path;
}

function codexRoot(homeDir: string): string {
  return join(homeDir, ".codex", "sessions");
}

export { codexRoot, detachedRollout, holdRollouts, utcParts, writeRollout };
