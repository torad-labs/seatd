import { connectPrograms } from "@seatd/client/program-client";
import type { ProgramClient } from "@seatd/client/program-types";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import type { Command } from "../composition/program-router.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import { author } from "./author.adapter.ts";
import { credential } from "./authority.adapter.ts";
import {
  BLOCKING_CLI_ACTIONS,
  USAGE as CLIENT_USAGE,
  forbidExtraFlags,
  parseClientFlags,
  type Route,
  flag as readFlag,
} from "./client-flags.policy.ts";
import { runRemoteCommand } from "./client-remote.adapter.ts";
import { programClient, TAP_ARITY } from "./program.adapter.ts";
import { announceRun, sendProgram } from "./program-send.adapter.ts";

const CLIENT_DEADLINE = 180_000;
const flag: typeof readFlag = readFlag;
const USAGE: typeof CLIENT_USAGE = CLIENT_USAGE;

async function rootOf(path: string | undefined): Promise<string> {
  const root = await resolveRuntimeRoot({ rootFlag: path, env: Bun.env });
  if (!root.ok) {
    throw new Error(describeRootRefusal(root.error));
  }
  return root.value;
}

async function programsAt(
  path: string | undefined,
  role?: string,
  options?: { readonly timeoutMs?: number; readonly action?: string },
): Promise<ProgramClient> {
  const root = await rootOf(path);
  let defaultTimeout = CLIENT_DEADLINE;
  if (options?.action !== undefined && BLOCKING_CLI_ACTIONS.has(options.action)) {
    defaultTimeout = 0;
  }
  const timeoutMs = options?.timeoutMs ?? defaultTimeout;
  return connectPrograms(programAddress(root), await credential(root, role), { timeoutMs });
}

function served(words: string[]): boolean {
  const [action = ""] = words;
  return (
    action === "run" ||
    ["batch", "withdraw", "abandon", "cursors", "project"].includes(action) ||
    ["receipt", "reconcile", "answer", "recover", "observe", "archive", "inventory"].includes(action) ||
    (action === "replay" && words.length === 2)
  );
}

function selectSlot(words: string[], spec: string | undefined): void {
  const [action = ""] = words;
  const arity: Record<string, number> = {
    ...TAP_ARITY,
    observe: 3,
    project: 3,
    cursors: 2,
    show: 2,
    replay: 2,
  };
  if (spec !== undefined || arity[action] !== words.length) {
    throw new Error(USAGE);
  }
}

async function sendCommand(
  words: string[],
  command: string[],
  options: Route,
  build: { modules: string | undefined; map: string | undefined },
): Promise<unknown> {
  const { path, id, role, output, input, signals, programRoot, spec, slotId } = options;
  const { modules, map } = build;
  const [action] = words;
  if (
    action !== "run" ||
    words.length !== 1 ||
    command[0] === undefined ||
    command[0].length === 0 ||
    [role, output, input, signals, programRoot, spec, slotId, modules, map].some(
      (value) => value !== undefined,
    )
  ) {
    throw new Error("Use run [--id ID] -- COMMAND [ARG ...]");
  }
  const programs = await programsAt(path, undefined, {
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    action: "run",
  });
  const runId = id ?? crypto.randomUUID();
  await announceRun(runId, path);
  return programs.run({ id: runId, argv: command, cwd: process.cwd() });
}

function needsProgram(words: string[], options: Route): boolean {
  const [action = ""] = words;
  if (Object.hasOwn(TAP_ARITY, action)) {
    return false;
  }
  return (
    options.slotId !== undefined ||
    options.programRoot !== undefined ||
    options.spec !== undefined ||
    served(words) ||
    ["check", "test", "replay"].includes(action)
  );
}

function resolveSignalsPath(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return Bun.fileURLToPath(new URL(raw, Bun.pathToFileURL(`${process.cwd()}/`)));
}

function validateRouteFlags(action: string, options: Route, signals: string | undefined): void {
  const { role, path, programRoot: root, input, slotId, onHeld } = options;
  if (role !== undefined || (root !== undefined && path !== undefined)) {
    throw new Error("Use one program root without role credentials");
  }
  if (input !== undefined && action !== "run") {
    throw new Error("--input goes with run");
  }
  if (signals !== undefined && !["run", "batch"].includes(action)) {
    throw new Error("--signals goes with run or batch");
  }
  if (onHeld !== undefined && !["run", "batch", "reconcile", "recover"].includes(action)) {
    throw new Error("--take goes with run, batch, reconcile or recover; for a run that waits, use take ID");
  }
  if (slotId !== undefined && root !== undefined) {
    throw new Error("Use --root for batch slots");
  }
}

async function routeProgram(words: string[], options: Route): Promise<unknown> {
  const { path, programRoot: root, spec, id, output, input, slotId, onHeld } = options;
  const signals = resolveSignalsPath(options.signals);
  const [action = ""] = words;
  validateRouteFlags(action, options, signals);
  const clientOptions = {
    root,
    spec,
    id,
    output,
    ...(input !== undefined && { input }),
    ...(signals !== undefined && { signals }),
  };
  if (root === undefined && (slotId !== undefined || served(words))) {
    return await programClient(words, {
      ...clientOptions,
      send: async (command: Command) =>
        sendProgram(
          await programsAt(path, undefined, {
            ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
            action: command.action,
          }),
          path,
          { ...command, ...(slotId !== undefined && { slotId }), ...(onHeld && { onHeld }) },
        ),
    });
  }
  return await programClient(words, clientOptions);
}

async function runTakeCommand(
  file: string | undefined,
  words: readonly string[],
  parsed: ReturnType<typeof parseClientFlags>,
): Promise<unknown> {
  const { route, extras } = parsed;
  forbidExtraFlags(extras);
  if (file === undefined || words.length !== 2 || route.role !== undefined || route.slotId !== undefined) {
    throw new Error(USAGE);
  }
  const takeClient = await programsAt(route.path, undefined, {
    ...(route.timeoutMs !== undefined && { timeoutMs: route.timeoutMs }),
    action: "take",
  });
  return await sendProgram(takeClient, route.path, { action: "take", id: file, onHeld: "take" });
}

async function dispatchParsedClient(
  words: string[],
  command: string[] | undefined,
  parsed: ReturnType<typeof parseClientFlags>,
): Promise<unknown> {
  const { route, extras, build } = parsed;
  if (command !== undefined) {
    forbidExtraFlags(extras);
    return await sendCommand(words, command, route, build);
  }
  const [action, file] = words;
  if (route.input !== undefined && action !== "run") {
    throw new Error("--input goes with run");
  }
  if (route.signals !== undefined && action !== "run" && action !== "batch") {
    throw new Error("--signals goes with run or batch");
  }
  if (action === "build") {
    forbidExtraFlags(extras);
    if (route.role !== undefined || route.slotId !== undefined || file === undefined || words.length !== 2) {
      throw new Error(USAGE);
    }
    return author(file, { ...build, spec: route.spec, output: route.output });
  }
  if (build.modules !== undefined || build.map !== undefined) {
    throw new Error("Authoring modules and maps are build-only");
  }
  if (action === "take") {
    return await runTakeCommand(file, words, parsed);
  }
  if (route.slotId !== undefined) {
    selectSlot(words, route.spec);
  }
  if (needsProgram(words, route)) {
    forbidExtraFlags(extras);
    return await routeProgram(words, route);
  }
  return await runRemoteCommand(words, {
    id: route.id,
    output: route.output,
    path: route.path,
    role: route.role,
    slotId: route.slotId,
    ...extras,
    usage: USAGE,
    programsAt: (targetPath: string | undefined, targetRole?: string) =>
      programsAt(targetPath, targetRole, {
        ...(route.timeoutMs !== undefined && { timeoutMs: route.timeoutMs }),
        ...(words[0] !== undefined && { action: words[0] }),
      }),
  });
}

async function client(argv: readonly string[]): Promise<unknown> {
  const args = [...argv];
  const separator = args.indexOf("--");
  let command: string[] | undefined;
  if (separator >= 0) {
    command = args.splice(separator).slice(1);
  }
  const parsed = parseClientFlags(args);
  const words = args.filter((word) => word !== "--json");
  const [action] = words;
  if (action === undefined || action === "--help" || action === "-h") {
    return USAGE;
  }
  if (words.some((word) => word.startsWith("--"))) {
    throw new Error("unrecognized workflow option");
  }
  return await dispatchParsedClient(words, command, parsed);
}

export { client, flag, rootOf, USAGE };
