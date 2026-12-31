import { MAX_PROGRAM_PLAN_BYTES as MAX_PLAN_BYTES } from "@seatd/client/program-frames";
import type { ProgramJsonObject } from "@seatd/client/program-types";
import { type CheckObjective, type ProgramPlan, verifyReactions } from "@seatd/program/reactions";
import { validOutput } from "@seatd/program/schema";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { type Command, programs, simulateProgram } from "../composition/program-router.ts";
import { type History, type Receipt, replay } from "../run/reactions.policy.ts";
import { compile } from "./author.adapter.ts";
import { requireFit } from "./program-frames.policy.ts";

interface Options {
  root: string | undefined;
  send?(command: Command): Promise<unknown>;
  spec: string | undefined;
  id: string | undefined;
  output: string | undefined;
  signals?: string | undefined;
}
function required(word: string | undefined): string {
  if (word === undefined || word === "") {
    throw new Error("Expected a program argument");
  }
  return word;
}
async function json<T>(path: string | undefined): Promise<T> {
  const file = Bun.file(required(path));
  if (file.size > MAX_PLAN_BYTES) {
    throw new Error("Program input too large");
  }
  return await file.json();
}

async function submit(options: Options, request: Command): Promise<unknown> {
  if (options.send) {
    return await options.send(request);
  }
  return await programs(required(options.root), request);
}

async function jsonOrInlineObject(raw: string | undefined): Promise<ProgramJsonObject> {
  const input = required(raw);
  const trimmed = input.trim();
  let parsed: JsonValue;
  if (trimmed.startsWith("{")) {
    if (new TextEncoder().encode(trimmed).byteLength > MAX_PLAN_BYTES) {
      throw new Error("Program input too large");
    }
    parsed = JSON.parse(trimmed);
  } else {
    parsed = await json<JsonValue>(input);
  }
  if (!isJsonObjectValue(parsed)) {
    throw new Error("Expected a JSON object payload");
  }
  return parsed;
}

const FIXTURE_ARITY = 3;

async function loadPlan(source: string, supplied: CheckObjective | undefined): Promise<ProgramPlan> {
  if (source.endsWith(".ts")) {
    return await compile(source, supplied);
  }
  return await json<ProgramPlan>(source);
}

function sourceOf(
  input: string,
  supplied: CheckObjective | undefined,
): "independent" | "derived" | "embedded" {
  if (supplied) {
    return "independent";
  }
  if (input.endsWith(".ts")) {
    return "derived";
  }
  return "embedded";
}

async function replayLocalPlan(
  raw: ProgramPlan,
  objective: CheckObjective,
  fixture: string | undefined,
): Promise<ReturnType<typeof replay>> {
  requireFit(raw);
  const history: History = await Bun.file(required(fixture)).json();
  if (JSON.stringify(history.admission.plan) !== JSON.stringify(raw)) {
    throw new Error("Replay plan mismatch");
  }
  return replay({ ...history, admission: { ...history.admission, plan: raw, objective } });
}

async function local(words: string[], options: Options): Promise<unknown> {
  const [action, file, fixture] = words;
  if (
    (action === "check" && words.length !== 2) ||
    (action !== "check" && action !== "run" && words.length !== FIXTURE_ARITY)
  ) {
    throw new Error("Expected a program and the matching fixture or history");
  }
  let supplied: CheckObjective | undefined;
  if (options.spec !== undefined) {
    supplied = await json<CheckObjective>(options.spec);
  }
  const input = required(file);
  if (action === "replay" && input.endsWith(".ts")) {
    throw new Error("Replay requires a data-only plan, not TypeScript. Build the trusted declaration first.");
  }
  const raw = await loadPlan(input, supplied);
  const objective = supplied ?? raw.objective;
  if (action === "replay") {
    return await replayLocalPlan(raw, objective, fixture);
  }
  const plan = verifyReactions(raw, objective);
  requireFit(plan);
  if (action === "check") {
    const objectiveSource = sourceOf(input, supplied);
    return { ok: true, objectiveSource, subscriptions: plan.subscriptions, objective: plan.objective };
  }
  if (action === "batch") {
    return submit(options, {
      action,
      id: required(options.id),
      plan,
      batch: await json(required(fixture)),
      ...(options.signals !== undefined && { signals: options.signals }),
    });
  }
  if (action === "run") {
    return await submit(options, {
      action,
      id: options.id ?? crypto.randomUUID(),
      plan,
      subject: words.slice(2).join(" "),
      ...(options.signals !== undefined && { signals: options.signals }),
    });
  }
  return await simulateProgram(plan, await json(fixture));
}

async function proof(argument: string | undefined): Promise<Receipt> {
  const receipt: Receipt | null = await Bun.file(required(argument)).json();
  if (
    !receipt ||
    typeof receipt !== "object" ||
    !validOutput({ operation: "string" }, receipt.request) ||
    typeof receipt.application !== "string" ||
    typeof receipt.outcome !== "string"
  ) {
    throw new Error("Expected application receipt with its original operation");
  }
  return receipt;
}

async function command(words: string[]): Promise<Command> {
  const [action, id, argument, run] = words;
  if (action === "init" || action === "list" || action === "inventory") {
    return { action, id: "" };
  }
  const base = { action: required(action), id: required(id) };
  if (action === "abandon") {
    const arity = 4;
    if (words.length !== arity) {
      throw new Error("Expected abandon ID SLOT RUN");
    }
    return { ...base, slotId: required(argument), originalRun: required(run) };
  }
  if (action === "withdraw") {
    return { ...base, slotId: required(argument) };
  }
  if (action === "cursors") {
    return base;
  }
  if (action === "project") {
    return { ...base, projection: await json(argument) };
  }
  if (
    action === "receipt" ||
    action === "answer" ||
    ((action === "reconcile" || action === "recover") && argument !== undefined)
  ) {
    const receipt = await proof(argument);
    return { ...base, receipt };
  }
  if (action === "observe") {
    return { ...base, observation: await json(argument) };
  }
  if (!["reconcile", "recover", "show", "cancel", "archive", "replay", "drain-copy"].includes(base.action)) {
    throw new Error("Unsupported program command");
  }
  return base;
}

async function programClient(words: string[], options: Options): Promise<unknown> {
  const [action] = words;
  if (
    action === "batch" ||
    action === "check" ||
    action === "test" ||
    action === "run" ||
    (action === "replay" && (options.spec !== undefined || words.length === FIXTURE_ARITY))
  ) {
    return await local(words, options);
  }
  return await submit(options, await command(words));
}

const LINK_ARITY: Readonly<Record<string, number>> = {
  attach: 6,
  links: 2,
  cancelChild: 5,
  trigger: 5,
  prepare: 5,
  ready: 5,
  barrier: 5,
  activate: 5,
};

async function linkRequest(words: string[], role: string | undefined): Promise<Record<string, unknown>> {
  const [action, parent, port, trigger, version, file] = words;
  const id = required(parent);
  const transferred = (action === "trigger" || action === "cancelChild") && version === "2";
  const successor = action === "ready" || action === "activate" || transferred;
  if (successor !== (role !== undefined) && !(action === "cancelChild" && role === undefined)) {
    throw new Error("Use --role only for ready, activate and trigger at epoch 2");
  }
  if (action === "links") {
    return { id };
  }
  const link = { id, port: required(port), trigger: required(trigger) };
  if (action === "attach") {
    return { ...link, revision: position(version, "parent revision"), child: await json<ProgramPlan>(file) };
  }
  let epoch = 1;
  if (action === "activate" || transferred) {
    epoch = 2;
  }
  if (String(epoch) !== version) {
    throw new Error("Expected epoch 1 through barrier and epoch 2 after barrier");
  }
  return { ...link, epoch, ...(action === "cancelChild" && { action: "cancel" }) };
}

const TAP_ARITY: Readonly<Record<string, number>> = {
  subscribe: 3,
  annotate: 3,
  deltas: 6,
  ack: 5,
  revoke: 4,
  menu: 2,
  decisions: 2,
  select: 3,
};

function position(word: string | undefined, name: string, minimum = 0): number {
  const value = Number(word);
  if (!Number.isSafeInteger(value) || value < minimum || String(value) !== word) {
    throw new Error(`Expected an integer ${name} of at least ${minimum}`);
  }
  return value;
}

async function tapRequest(words: string[], role: string | undefined): Promise<Record<string, unknown>> {
  const [action = "", run, argument, version, cursor, count] = words;
  const id = required(run);
  if (role !== undefined && !["menu", "select", "deltas", "ack"].includes(action)) {
    throw new Error(`Use host credentials without --role for ${action}`);
  }
  if (action === "menu" || action === "decisions") {
    return { id };
  }
  if (action === "select") {
    return { id, selection: await json(argument) };
  }
  if (action === "subscribe") {
    return { id, profile: await json(argument) };
  }
  if (action === "annotate") {
    return { id, record: await json(argument) };
  }
  const key = { id, subscriber: required(argument), revision: position(version, "revision") };
  if (action === "deltas") {
    return { ...key, after: position(cursor, "after"), limit: position(count, "limit", 1) };
  }
  if (action === "ack") {
    return { ...key, through: position(cursor, "through") };
  }
  return key;
}

export { jsonOrInlineObject, LINK_ARITY, linkRequest, programClient, TAP_ARITY, tapRequest };
