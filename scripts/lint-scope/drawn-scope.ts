// The lint scope as the check reads it, drawn by scripts/lint-scope/biome-scope.ts in a process of its own after the
// check's install step, since the scope reads files with TypeScript from node_modules. This file loads no
// TypeScript, so the check that imports it loads none before its install.

import { RUNNING_BUN } from "../bun-pin.ts";
import { type Environment, TEMP_FOLDER } from "../environment.ts";
import { programRun } from "../program-run.ts";
import type { BiomeScope } from "./lint-scope.ts";

const isText = (value: unknown): value is string => typeof value === "string";

function wholeFrom(value: object): BiomeScope | undefined {
  if ("why" in value && isText(value.why)) {
    return { kind: "whole", why: value.why };
  }
}

function pathsFrom(value: object): BiomeScope | undefined {
  if (
    "changed" in value &&
    typeof value.changed === "number" &&
    "paths" in value &&
    Array.isArray(value.paths) &&
    value.paths.every(isText)
  ) {
    return { kind: "paths", changed: value.changed, paths: value.paths };
  }
}

/**
 * The reader of each kind of scope, keyed by every kind BiomeScope has, so a kind added to it has no reader until tsc
 * is given one, and each reader builds a whole BiomeScope, so a field renamed or added there fails tsc here.
 */
type ScopeReaders = { readonly [Kind in BiomeScope["kind"]]: (value: object) => BiomeScope | undefined };

const READERS: ScopeReaders = { whole: wholeFrom, paths: pathsFrom };

const isKind = (kind: unknown): kind is BiomeScope["kind"] => isText(kind) && Object.hasOwn(READERS, kind);

/** The scope biome-scope.ts printed, or undefined when what it printed is no scope. */
function scopeFrom(printed: string): BiomeScope | undefined {
  let value: unknown;
  try {
    value = JSON.parse(printed);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return;
    }
    throw error;
  }
  if (typeof value !== "object" || value === null || !("kind" in value) || !isKind(value.kind)) {
    return;
  }
  return READERS[value.kind](value);
}

/**
 * How long the scope may run before it is taken for hung. It runs git, then reads every source the tree holds and
 * resolves each import to find the files a change reaches, so its cost grows with the tree. Over this tree's 909
 * tracked files, at a load near 78, the importer graph, which parses each source with TypeScript, took about 1.9 s
 * (Oct 20, 2026). Two minutes is over 60 times that, so a run past it is hung rather than slow, and Biome lints the
 * whole tree instead.
 */
const SCOPE_TIMEOUT_MS = 120_000;

/** The signals the host ends a process with: its memory killer's, a stop's, a closed terminal's, an interrupt's. */
const HOST_SIGNALS: ReadonlySet<unknown> = new Set(["SIGKILL", "SIGTERM", "SIGHUP", "SIGINT"]);

/**
 * How long the scope may run, which a test shortens, the environment it and its scratch folder's mkdir and rm run in,
 * this process's unless given, and the folder its scratch folder is made in, /tmp unless a test names another.
 */
interface ScopeOptions {
  readonly timeoutMs?: number;
  readonly env?: Environment;
  readonly scratchIn?: string;
}

/** A finished run of biome-scope.ts: what it printed on each of its outputs, and how it ended. */
interface ScopeRun {
  readonly printed: string;
  readonly said: string;
  readonly exitCode: number | null;
  readonly signalCode: Bun.Subprocess["signalCode"];
  /** Whether it was killed for running past its time. */
  readonly isPastItsTime: boolean;
}

/** Where the scope runs, in what environment, and how long it may. */
interface ScopePlace {
  readonly cwd: string;
  readonly env: Environment;
  readonly timeoutMs: number;
}

/**
 * Runs `command` to its end, reading both of its outputs, and kills it once it runs past `timeoutMs`. It is awaited,
 * never run synchronously, so the process that asks for the scope keeps running while it is drawn: a test file whose
 * tests run at once keeps each test's clock its own. The scope's git runs read and write pipes of their own, so a
 * killed scope's outputs close with it.
 */
async function scopeRun(command: readonly string[], { cwd, env, timeoutMs }: ScopePlace): Promise<ScopeRun> {
  const child = Bun.spawn([...command], { cwd, env: { ...env }, stdout: "pipe", stderr: "pipe" });
  let isPastItsTime = false;
  const timer = setTimeout(() => {
    isPastItsTime = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [printed, said] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return {
      printed,
      said: said.trim(),
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      isPastItsTime,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** The scope a run of biome-scope.ts, given `timeoutMs`, drew, or why it drew none. */
function scopeOf(run: ScopeRun, timeoutMs: number): DrawnScope {
  if (run.isPastItsTime) {
    return { kind: "whole", why: `the lint scope did not finish within ${timeoutMs} ms` };
  }
  // A process a signal ended has no exit code. One of the signals the host ends a process with, as its memory killer
  // or a stop does, points at the host. Any other, as SIGSEGV or SIGABRT from a crash, points at the script.
  if (run.signalCode !== null && HOST_SIGNALS.has(run.signalCode)) {
    return { kind: "whole", why: `the lint scope was ended by ${String(run.signalCode)}` };
  }
  if (run.signalCode !== null) {
    return { kind: "undrawn", why: `the lint scope crashed with ${String(run.signalCode)}: ${run.said}` };
  }
  if (run.exitCode !== 0) {
    return { kind: "undrawn", why: `the lint scope exited ${String(run.exitCode)}: ${run.said}` };
  }
  return (
    scopeFrom(run.printed) ?? {
      kind: "undrawn",
      why: `the lint scope printed no scope: ${run.printed.trim()}`,
    }
  );
}

/** The scope biome-scope.ts drew, or why it drew none. */
export type DrawnScope = BiomeScope | { readonly kind: "undrawn"; readonly why: string };

/**
 * The scope `scripts/lint-scope/biome-scope.ts` draws for the tree at `root`, or why it drew none: it could not start,
 * exited non-zero, crashed, or printed what is no scope. A run the host ends, past its time or by a signal the host
 * ends processes with, is the whole tree, which holds every path the scope would. The Bun running the check runs it, as
 * every tool here runs, with `--no-install`, so a tree with no node_modules fails here rather than draw the scope with a
 * TypeScript Bun installed, which `bun.lock` does not pin. Its scratch files, as its copy of the index, go in a folder
 * of this run's under /tmp, which it is given as its argument, whatever TMPDIR says. That folder is removed here after
 * the run, since a scope ended past its time runs no cleanup of its own. A folder that cannot be made, as on a full
 * disk or with no mkdir to run, is the host's, so the whole tree is linted, saying why. No program this runs throws out
 * of it, so the check's other steps still run and report.
 */
export async function drawnScope(
  root: string,
  { timeoutMs = SCOPE_TIMEOUT_MS, env = Bun.env, scratchIn = TEMP_FOLDER }: ScopeOptions = {},
): Promise<DrawnScope> {
  const scratch = `${scratchIn}/seatd-scope-${crypto.randomUUID()}`;
  try {
    const made = programRun(["mkdir", "-p", "--", scratch], { cwd: root, env });
    if (!made.hasSucceeded) {
      return { kind: "whole", why: `the lint scope's scratch folder could not be made: ${made.said}` };
    }
    let run: ScopeRun;
    try {
      run = await scopeRun([RUNNING_BUN, "--no-install", "scripts/lint-scope/biome-scope.ts", scratch], {
        cwd: root,
        env,
        timeoutMs,
      });
    } catch (error) {
      return { kind: "undrawn", why: `the lint scope could not start: ${String(error)}` };
    }
    return scopeOf(run, timeoutMs);
  } finally {
    // A folder rm cannot remove stays behind, with no step failing for it.
    programRun(["rm", "-rf", "--", scratch], { cwd: root, env });
  }
}
