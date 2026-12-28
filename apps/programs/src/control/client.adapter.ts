import { connectPrograms } from "@seatd/client/program-client";
import type { ProgramClient, ProgramJsonObject } from "@seatd/client/program-types";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import { type Command, IDENTIFIER } from "../composition/program-router.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import { author } from "./author.adapter.ts";
import { credential } from "./authority.adapter.ts";
import { LINK_ARITY, linkRequest, programClient, TAP_ARITY, tapRequest } from "./program.adapter.ts";

const CLIENT_DEADLINE = 180_000;

const USAGE =
  "seatd build FILE [--objective FILE] [-o PLAN] [--modules FILE] [--map PATH] | check PROGRAM [--objective FILE] | test PROGRAM FIXTURE | replay PLAN TRACE | run PROGRAM [SUBJECT] [--objective FILE] [--id ID] [--root DIR] | batch PLAN WORK [--objective FILE] --id ID [--root DIR] | reset-workspace ABSOLUTE_PATH | list | show ID [--slot SLOT] | cancel ID | receipt ID RECEIPT | reconcile ID [RECEIPT] | answer ID RECEIPT | recover ID [RECEIPT] | observe ID FACT [--slot SLOT] | replay ID [--slot SLOT] | withdraw ID SLOT | abandon ID SLOT RUN | cursors ID [--slot SLOT] | project ID FILE [--slot SLOT] | inventory | archive ID | attach ID PORT TRIGGER REVISION PLAN | links ID | trigger ID PORT TRIGGER 1 | prepare ID PORT TRIGGER 1 | ready ID PORT TRIGGER 1 --role ROLE | barrier ID PORT TRIGGER 1 | activate ID PORT TRIGGER 2 --role ROLE | trigger ID PORT TRIGGER 2 --role ROLE | [--root DIR] subscribe ID PROFILE / annotate ID RECORD / revoke ID SUBSCRIBER REVISION / deltas ID SUBSCRIBER REVISION AFTER LIMIT [--role ROLE] / ack ID SUBSCRIBER REVISION THROUGH [--role ROLE] / menu ID [--role ROLE] / select ID SELECTION [--role ROLE] / decisions ID | --program-root DIR init / drain-copy SOURCE / run PLAN SUBJECT --spec FILE --id ID / show ID / receipt ID RECEIPT / reconcile ID [RECEIPT] / answer ID RECEIPT / recover ID [RECEIPT] / observe ID FACT / inventory / archive ID";

function flag(args: string[], key: string): string | undefined {
  const matches = (word: string): boolean => word === key || word.startsWith(`${key}=`);
  const index = args.findIndex(matches);
  const option = args[index];
  if (option === undefined) {
    return undefined;
  }
  args.splice(index, 1);
  let value: string | undefined = option.slice(key.length + 1);
  if (option === key) {
    [value] = args.splice(index, 1);
  }
  if (value === undefined || value.length === 0 || value.startsWith("--") || args.some(matches)) {
    throw new Error(`expected one value for ${key}`);
  }
  return value;
}

async function rootOf(path: string | undefined): Promise<string> {
  const root = await resolveRuntimeRoot({ rootFlag: path, env: Bun.env });
  if (!root.ok) {
    throw new Error(describeRootRefusal(root.error));
  }
  return root.value;
}

function need(word: string | undefined): string {
  if (word === undefined) {
    throw new Error(USAGE);
  }
  return word;
}

function validateCommand(words: string[], action: string, options: RemoteOptions): void {
  const { id, output } = options;
  const arity: Record<string, number> = {
    ...LINK_ARITY,
    ...TAP_ARITY,
    list: 1,
    show: 2,
    inspect: 2,
    cancel: 2,
    "reset-workspace": 2,
  };
  if (arity[action] !== words.length || output !== undefined || id !== undefined) {
    throw new Error(USAGE);
  }
}

async function programsAt(path: string | undefined, role?: string): Promise<ProgramClient> {
  const root = await rootOf(path);
  return connectPrograms(programAddress(root), await credential(root, role), { timeoutMs: CLIENT_DEADLINE });
}

// Compiled plans use domain types rather than a JSON index signature.
function fieldsOf(fields: object): ProgramJsonObject {
  return JSON.parse(JSON.stringify(fields));
}

async function announceRun(id: string, path: string | undefined): Promise<void> {
  if (!IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  let root = "";
  if (path !== undefined) {
    root = ` --root ${Bun.$.escape(path)}`;
  }
  await Bun.stderr.write(
    `Run ID: ${id}\nStatus: seatd inspect ${id}${root}\nRecovery: seatd reconcile ${id}${root}\n`,
  );
}

async function sendProgram(path: string | undefined, command: Command): Promise<unknown> {
  const programs = await programsAt(path);
  const { id, action, receipt, ...fields } = command;
  if (receipt) {
    const { request, ...result } = receipt;
    const requestDigest = Bun.CryptoHasher.hash("sha256", JSON.stringify(request), "hex");
    const answer = { id, receipt: fieldsOf(result), requestDigest, operation: request.operation };
    if (action === "answer") {
      return programs.answer(answer);
    }
    if (action === "recover") {
      return programs.recover(answer);
    }
    if (action === "receipt") {
      return programs.receipt(answer);
    }
    return programs.reconcile(answer);
  }
  if (action === "run") {
    await announceRun(id, path);
  }
  const reply = await programs.call(action, fieldsOf({ id, ...fields, objective: command.plan?.objective }));
  if (action === "run" && typeof reply === "object" && reply !== null && !Array.isArray(reply)) {
    return { ...reply, id };
  }
  return reply;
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
  const arity: Record<string, number> = { observe: 3, project: 3, cursors: 2, show: 2, replay: 2 };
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
  const { path, id, role, output, programRoot, spec, slotId } = options;
  const { modules, map } = build;
  const [action] = words;
  if (
    action !== "run" ||
    words.length !== 1 ||
    command[0] === undefined ||
    command[0].length === 0 ||
    [role, output, programRoot, spec, slotId, modules, map].some((value) => value !== undefined)
  ) {
    throw new Error("Use run [--id ID] -- COMMAND [ARG ...]");
  }
  const programs = await programsAt(path);
  const runId = id ?? crypto.randomUUID();
  await announceRun(runId, path);
  return programs.run({ id: runId, argv: command, cwd: process.cwd() });
}

function needsProgram(words: string[], options: Route): boolean {
  const [action = ""] = words;
  return (
    options.slotId !== undefined ||
    options.programRoot !== undefined ||
    options.spec !== undefined ||
    served(words) ||
    ["check", "test", "replay"].includes(action)
  );
}

function launchObjective(args: string[]): string | undefined {
  const legacy = flag(args, "--spec");
  const independent = flag(args, "--objective");
  if (legacy !== undefined && independent !== undefined) {
    throw new Error("Supply only one launch objective");
  }
  return independent ?? legacy;
}

async function client(argv: readonly string[]): Promise<unknown> {
  const args = [...argv];
  const separator = args.indexOf("--");
  let command: string[] | undefined;
  if (separator >= 0) {
    command = args.splice(separator).slice(1);
  }
  const path = flag(args, "--root");
  const role = flag(args, "--role");
  const id = flag(args, "--id");
  const output = flag(args, "-o");
  const programRoot = flag(args, "--program-root");
  const spec = launchObjective(args);
  const slotId = flag(args, "--slot");
  const modules = flag(args, "--modules");
  const map = flag(args, "--map");
  const words = args.filter((word) => word !== "--json");
  const [action] = words;
  if (action === undefined || action === "--help" || action === "-h") {
    return USAGE;
  }
  if (words.some((word) => word.startsWith("--"))) {
    throw new Error("unrecognized workflow option");
  }
  const route = { role, path, programRoot, spec, id, output, slotId };
  if (command !== undefined) {
    return await sendCommand(words, command, route, { modules, map });
  }
  if (action === "build") {
    if (role !== undefined || slotId !== undefined || words.length !== 2) {
      throw new Error(USAGE);
    }
    return author(need(words[1]), { modules, map, spec, output });
  }
  if (modules !== undefined || map !== undefined) {
    throw new Error("Authoring modules and maps are build-only");
  }
  if (slotId !== undefined) {
    selectSlot(words, spec);
  }
  if (needsProgram(words, route)) {
    return await routeProgram(words, route);
  }
  return await remote(words, { id, output, path, role });
}
interface Route {
  slotId: string | undefined;
  role: string | undefined;
  path: string | undefined;
  programRoot: string | undefined;
  spec: string | undefined;
  id: string | undefined;
  output: string | undefined;
}
async function routeProgram(words: string[], options: Route): Promise<unknown> {
  const { role, path, programRoot: root, spec, id, output, slotId } = options;
  if (role !== undefined || (root !== undefined && path !== undefined)) {
    throw new Error("Use one program root without role credentials");
  }
  if (slotId !== undefined && root !== undefined) {
    throw new Error("Use --root for batch slots");
  }
  if (root === undefined && (slotId !== undefined || served(words))) {
    return await programClient(words, {
      root,
      spec,
      id,
      output,
      send: (command: Command) => sendProgram(path, { ...command, ...(slotId !== undefined && { slotId }) }),
    });
  }
  return await programClient(words, { root, spec, id, output });
}
interface RemoteOptions {
  id: string | undefined;
  output: string | undefined;
  path: string | undefined;
  role: string | undefined;
}

async function remote(words: string[], options: RemoteOptions): Promise<unknown> {
  const [action = "", first] = words;
  const { path, role } = options;
  validateCommand(words, action, options);
  if (action === "reset-workspace") {
    if (role !== undefined) {
      throw new Error("Workspace reset requires host credentials");
    }
    return (await programsAt(path)).resetWorkspace({ workspace: need(first) });
  }
  let request: Record<string, unknown> = { id: first };
  if (Object.hasOwn(LINK_ARITY, action)) {
    request = await linkRequest(words, role);
  } else if (Object.hasOwn(TAP_ARITY, action)) {
    request = await tapRequest(words, role);
  }
  const programs = await programsAt(path, role);
  const { action: override, ...fields } = request;
  if (override === "cancel") {
    return programs.call("cancel", fieldsOf(fields));
  }
  return programs.call(action, fieldsOf(fields));
}

export { client, flag, rootOf, USAGE };
