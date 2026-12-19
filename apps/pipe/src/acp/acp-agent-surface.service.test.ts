import { expect, test } from "bun:test";
import type { Disposition, SurfaceRow } from "./_acp-agent-surface-rows.ts";
import { ROW_ID, SETUP_ID, SURFACE } from "./_acp-agent-surface-table.ts";
import type { AgentReply } from "./_acp-fake.ts";
import { closeAndSettle } from "./_acp-model-close.ts";
import { frameKeyOf } from "./_acp-model-trace.ts";
import {
  agentReplies,
  initialize,
  liveAgent,
  type ModelWorld,
  settle,
  startModelSession,
} from "./_acp-model-world.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Every message an ACP agent can send the client, driven once through the real translator in the middle of a running
 * turn, and what became of it: forwarded to Desktop (as which frames, beyond what the same turn sends without it),
 * answered, refused, or dropped. A row's declared disposition is the contract (`_acp-agent-surface-table.ts`). A
 * dropped row passes only when nothing changed against the baseline, the same session without it: no frame more or
 * less, and the agent's request answered as it was, both before Desktop's input closes and by the end.
 */

/** A cite names translator functions (`file.ts: name, name; file.ts: name`), never a line number, which drifts. */
const CITE = /^[\w.\-]+\.ts: \w+(?:, \w+)*(?: \(\w+\))?(?:; [\w.\-]+\.ts: \w+(?:, \w+)*)*$/v;

interface Observed {
  readonly frames: readonly string[];
  /** The replies to the request the row is about: its own, or its setup's. */
  readonly replies: readonly AgentReply[];
  readonly repliesBeforeClose: readonly AgentReply[];
}

interface Outcome {
  readonly row: string;
  readonly added: readonly string[];
  readonly missing: readonly string[];
  readonly reply: string;
  readonly replyBeforeClose: string;
}

function messageOf(row: SurfaceRow): JsonRecord {
  let id: number | undefined;
  if (row.isRequest) {
    id = ROW_ID;
  }
  return wireObject([
    ["jsonrpc", "2.0"],
    ["id", id],
    ["method", row.method],
    ["params", row.params],
  ]);
}

function repliesTo(world: ModelWorld, id: number): readonly AgentReply[] {
  return agentReplies(world).filter((reply) => reply.id === id);
}

/** One session with a turn running: the setup and then the row are sent in the middle of it. */
async function observe(setup: JsonRecord | undefined, row: SurfaceRow | undefined): Promise<Observed> {
  const world = startModelSession();
  initialize(world, "init");
  await settle(world);
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "hello" } });
  await settle(world);
  const messages: JsonRecord[] = [];
  if (setup !== undefined) {
    messages.push(setup);
  }
  if (row !== undefined) {
    messages.push(messageOf(row));
  }
  for (const message of messages) {
    liveAgent(world)?.emit(message);
    await settle(world);
  }
  let asked = ROW_ID;
  if (row?.isRequest !== true && setup !== undefined) {
    asked = SETUP_ID;
  }
  const repliesBeforeClose = repliesTo(world, asked);
  await closeAndSettle(world);
  await world.session;
  return {
    frames: world.harness.emitted.map(frameKeyOf),
    replies: repliesTo(world, asked),
    repliesBeforeClose,
  };
}

function byText(left: string, right: string): number {
  return left.localeCompare(right);
}

/** What is in `from` and not in `other`, counted: a frame sent twice where the baseline sends it once is added once. */
function lessOf(from: readonly string[], other: readonly string[]): readonly string[] {
  const left = [...other];
  const less: string[] = [];
  for (const key of from) {
    const at = left.indexOf(key);
    if (at < 0) {
      less.push(key);
    } else {
      left.splice(at, 1);
    }
  }
  return less.sort(byText);
}

function replyName(replies: readonly AgentReply[]): string {
  const [only] = replies;
  if (replies.length !== 1 || only === undefined) {
    return `${replies.length} replies`;
  }
  if ("code" in only) {
    return `refused ${only.code}`;
  }
  return "result";
}

function rowName(row: SurfaceRow): string {
  return `${row.method} ${row.label}`.trim();
}

function outcomeOf(row: SurfaceRow, seen: Observed, baseline: Observed): Outcome {
  return {
    row: rowName(row),
    added: lessOf(seen.frames, baseline.frames),
    missing: lessOf(baseline.frames, seen.frames),
    reply: replyName(seen.replies),
    replyBeforeClose: replyName(seen.repliesBeforeClose),
  };
}

/** What the row declares; a dropped row declares that nothing changes against its baseline. */
function declaredOutcome(row: SurfaceRow, disposition: Disposition, baseline: Observed): Outcome {
  const named = { row: rowName(row), added: [], missing: [] };
  if (disposition.kind === "forwarded") {
    const reply = disposition.reply ?? "0 replies";
    return { ...named, added: [...disposition.frames].sort(byText), reply, replyBeforeClose: "0 replies" };
  }
  if (disposition.kind === "answered") {
    return { ...named, reply: "result", replyBeforeClose: "result" };
  }
  if (disposition.kind === "refused") {
    const refused = `refused ${disposition.code}`;
    return { ...named, reply: refused, replyBeforeClose: refused };
  }
  return {
    ...named,
    reply: replyName(baseline.replies),
    replyBeforeClose: replyName(baseline.repliesBeforeClose),
  };
}

function isCited(disposition: Disposition): boolean {
  return disposition.kind !== "dropped" || (disposition.reason.length > 0 && CITE.test(disposition.cite));
}

test("every message an ACP agent can send is forwarded, answered, refused or dropped as its row declares", async () => {
  const baselines = new Map<JsonRecord | undefined, Observed>();
  const observed: Outcome[] = [];
  const declared: Outcome[] = [];
  for (const [row, disposition] of SURFACE) {
    const baseline = baselines.get(row.setup) ?? (await observe(row.setup, undefined));
    baselines.set(row.setup, baseline);
    observed.push(outcomeOf(row, await observe(row.setup, row), baseline));
    declared.push(declaredOutcome(row, disposition, baseline));
  }
  expect(observed).toEqual(declared);
  expect(SURFACE.filter(([, disposition]) => !isCited(disposition)).map(([row]) => rowName(row))).toEqual([]);
});
