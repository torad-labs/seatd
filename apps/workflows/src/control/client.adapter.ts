import { placeRoot } from "@seatd/client/root-finder";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import type { WorkflowCase, WorkflowPlan } from "@seatd/workflow/plan";
import { verifyPlan } from "@seatd/workflow/verify";
import type { Command } from "../composition/programs.ts";
import { compareDecisions } from "../run/replay.service.ts";
import { simulate } from "../run/simulation.service.ts";
import { author } from "./author.adapter.ts";
import { credential } from "./authority.adapter.ts";
import { verified } from "./commands.service.ts";
import { LINK_ARITY, linkRequest, programClient, TAP_ARITY, tapRequest } from "./program.adapter.ts";
import { exchange } from "./socket.adapter.ts";
import { requireFit } from "./workflow-frames.policy.ts";

const USAGE =
  "seatd workflow build FILE [-o PLAN] [--modules FILE] [--map PATH] | check PLAN | test PLAN [CASE] | replay PLAN CASE [EDITED] | run PLAN [--id ID] | list | show ID | case-event ID CURSOR | resolve ID CASE ANSWER_JSON | steer ID EFFECT TEXT | cancel ID | migrate ID PLAN --from DIGEST | build/check/test/replay --spec FILE | batch PLAN WORK --spec FILE --id ID --root DIR | withdraw ID SLOT | abandon ID SLOT RUN | cursors ID [--slot SLOT] | project ID FILE [--slot SLOT] | observe ID FACT [--slot SLOT] | show ID --slot SLOT | replay ID [--slot SLOT] | attach ID PORT TRIGGER REVISION PLAN | links ID | trigger ID PORT TRIGGER 1 | prepare ID PORT TRIGGER 1 | ready ID PORT TRIGGER 1 --role ROLE | barrier ID PORT TRIGGER 1 | activate ID PORT TRIGGER 2 --role ROLE | trigger ID PORT TRIGGER 2 --role ROLE | --root DIR subscribe ID PROFILE / annotate ID RECORD / revoke ID SUBSCRIBER REVISION / allocations ID SUBSCRIBER REVISION AFTER LIMIT [--role ROLE] / deltas ID SUBSCRIBER REVISION AFTER LIMIT [--role ROLE] / ack ID SUBSCRIBER REVISION THROUGH [--role ROLE] / menu ID [--role ROLE] / select ID SELECTION [--role ROLE] | --program-root DIR init / drain-copy SOURCE / run PLAN SUBJECT --spec FILE --id ID / show ID / answer ID RECEIPT / recover ID [RECEIPT] / observe ID FACT / inventory / archive ID";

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
  const root = await placeRoot({ rootFlag: path, env: Bun.env });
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

async function load(file: string | undefined): Promise<WorkflowPlan> {
  const raw: unknown = await Bun.file(need(file)).json();
  return verified(raw);
}

/** The plan as this machine runs it, if a run takes it. */
function runnable(plan: WorkflowPlan): WorkflowPlan {
  const sessions = Object.fromEntries(
    Object.entries(plan.sessions).map(([name, template]) => [
      name,
      { ...template, cwd: Bun.fileURLToPath(Bun.pathToFileURL(template.cwd)) },
    ]),
  );
  const placed = { ...plan, sessions };
  requireFit(placed);
  return placed;
}

async function testCase(plan: WorkflowPlan, name: string): Promise<WorkflowCase> {
  const embedded = plan.cases.find((record) => record.name === name);
  if (embedded !== undefined) {
    return embedded;
  }
  const fixture: WorkflowCase = await Bun.file(name).json();
  return fixture;
}

async function local(args: string[]): Promise<unknown> {
  const [action, file, name, edited] = args;
  const plan = await load(file);
  if (action === "check") {
    runnable(plan);
    const verdict = verifyPlan(plan);
    if (verdict.ok) {
      return {
        ok: true,
        demand: verdict.demand,
        proved: verdict.proved,
        cases: verdict.cases,
        assumptions: verdict.assumptions,
      };
    }
    throw new Error("invalid plan");
  }
  if (action === "test" && name === undefined) {
    if (plan.cases.length === 0) {
      throw new Error("no recorded cases");
    }
    return plan.cases.map((record) => simulate(plan, record));
  }
  const fixture = await testCase(plan, need(name));
  if (action === "replay") {
    let candidate = plan;
    if (edited !== undefined) {
      candidate = await load(edited);
    }
    return await compareDecisions(plan, fixture, candidate);
  }
  return simulate(plan, fixture);
}

function validateCommand(words: string[], action: string, options: RemoteOptions): void {
  if (Object.hasOwn(TAP_ARITY, action) && options.path === undefined) {
    throw new Error("Expected --root for the workflow service");
  }
  const { id, output, from } = options;
  const arity: Record<string, number> = {
    ...LINK_ARITY,
    ...TAP_ARITY,
    list: 1,
    run: 2,
    show: 2,
    "case-event": 3,
    cancel: 2,
    resolve: 4,
    steer: 4,
    migrate: 3,
  };
  if (
    arity[action] !== words.length ||
    output !== undefined ||
    (id !== undefined && action !== "run") ||
    (from !== undefined && action !== "migrate")
  ) {
    throw new Error(USAGE);
  }
}

async function sendProgram(path: string, command: Command): Promise<unknown> {
  const root = await rootOf(path);
  const proof = await credential(root);
  const objective = command.plan?.objective;
  let response: Awaited<ReturnType<typeof exchange>>;
  if (command.receipt) {
    const { request, ...receipt } = command.receipt;
    const requestDigest = Bun.CryptoHasher.hash("sha256", JSON.stringify(request), "hex");
    response = await exchange(`${root}/workflows.sock`, {
      ...command,
      ...proof,
      receipt,
      requestDigest,
      operation: request.operation,
    });
  } else {
    response = await exchange(`${root}/workflows.sock`, { ...command, ...proof, objective });
  }
  if (!isJsonObjectValue(response) || response.ok !== true) {
    if (isJsonObjectValue(response) && typeof response.message === "string") {
      throw new Error(response.message);
    }
    throw new Error("Invalid program response");
  }
  return response.reply;
}

function served(words: string[], spec: string | undefined): boolean {
  const [action = ""] = words;
  return (
    (action === "run" && spec !== undefined) ||
    ["batch", "withdraw", "abandon", "cursors", "project"].includes(action) ||
    ["answer", "recover", "observe", "archive", "inventory"].includes(action) ||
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

async function client(argv: readonly string[]): Promise<unknown> {
  const args = [...argv];
  const path = flag(args, "--root");
  const role = flag(args, "--role");
  const id = flag(args, "--id");
  const output = flag(args, "-o");
  const from = flag(args, "--from");
  const programRoot = flag(args, "--program-root");
  const spec = flag(args, "--spec");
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
  if (action === "build") {
    if (role !== undefined || slotId !== undefined || words.length !== 2) {
      throw new Error(USAGE);
    }
    return author(need(words[1]), { modules, map, spec, output, runnable });
  }
  if (modules !== undefined || map !== undefined) {
    throw new Error("Authoring modules and maps are build-only");
  }
  if (slotId !== undefined) {
    selectSlot(words, spec);
  }
  if (slotId !== undefined || programRoot !== undefined || spec !== undefined || served(words, spec)) {
    return await routeProgram(words, { role, path, programRoot, spec, id, output, slotId });
  }
  if (["check", "test", "replay"].includes(action)) {
    return local(words);
  }
  return await remote(words, { id, output, from, path, role });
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
  if (root === undefined && (slotId !== undefined || served(words, spec))) {
    if (path === undefined) {
      throw new Error("Expected --root for the workflow service");
    }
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
  from: string | undefined;
  path: string | undefined;
  role: string | undefined;
}

async function remote(words: string[], options: RemoteOptions): Promise<unknown> {
  const [action = "", first, second, third] = words;
  const { id, from, path, role } = options;
  validateCommand(words, action, options);
  const root = await rootOf(path);
  let request: Record<string, unknown> = { id: first };
  if (Object.hasOwn(LINK_ARITY, action)) {
    request = await linkRequest(words, role);
  } else if (Object.hasOwn(TAP_ARITY, action)) {
    request = await tapRequest(words, role);
  } else if (action === "run") {
    request = { id: id ?? crypto.randomUUID(), plan: runnable(await load(first)) };
  } else if (action === "migrate") {
    request = { id: first, plan: runnable(await load(second)), digest: need(from) };
  } else if (action === "case-event") {
    request = { id: first, cursor: Number(need(second)) };
  } else if (action === "steer") {
    request = { id: first, effect: need(second), text: need(third) };
  } else if (action === "resolve") {
    request = { id: first, caseId: need(second), answer: JSON.parse(need(third)) };
  }
  const proof = await credential(root, role);
  const response = await exchange(`${root}/workflows.sock`, { action, ...proof, ...request });
  if (!isJsonObjectValue(response) || response.ok !== true) {
    if (isJsonObjectValue(response) && typeof response.message === "string") {
      throw new Error(response.message);
    }
    throw new Error("invalid workflow response");
  }
  return response.reply;
}

export { client, rootOf, USAGE };
