import { expect, test } from "bun:test";
import type { Disposition, SurfaceRow } from "./_acp-agent-surface-rows.ts";
import { ASK_ID, SURFACE } from "./_acp-agent-surface-table.ts";
import { closeAndSettle } from "./_acp-model-close.ts";
import { frameKeyOf } from "./_acp-model-trace.ts";
import { agentReplies, initialize, liveAgent, settle, startModelSession } from "./_acp-model-world.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * Everything `agy`'s driver can tell the session, told once in the middle of a running turn, and what became of it: as
 * which frames Desktop has it, beyond what the same turn sends without it, and what `agy` was answered. A row's
 * declared disposition is the contract (`_acp-agent-surface-table.ts`).
 */

interface Observed {
  readonly frames: readonly string[];
  /** What `agy` was answered to the call the row is about. */
  readonly replies: readonly string[];
}

interface Outcome {
  readonly row: string;
  readonly added: readonly string[];
  readonly missing: readonly string[];
  readonly replies: readonly string[];
}

/** One session with a turn running: `said` is told in the middle of it. */
async function observe(said: readonly AgyNews[]): Promise<Observed> {
  const world = startModelSession();
  initialize(world, "init");
  await settle(world);
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "hello" } });
  await settle(world);
  for (const news of said) {
    liveAgent(world)?.emit(news);
    await settle(world);
  }
  await closeAndSettle(world);
  await world.session;
  return {
    frames: world.harness.emitted.map(frameKeyOf),
    replies: agentReplies(world)
      .filter((reply) => reply.id === ASK_ID)
      .map((reply) => reply.decision),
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

function declaredOutcome(row: SurfaceRow, { frames, reply }: Disposition): Outcome {
  let replies: readonly string[] = [];
  if (reply !== undefined) {
    replies = [reply];
  }
  return { row: row.name, added: [...frames].sort(byText), missing: [], replies };
}

test("everything agy says is drawn, answered or kept as its row declares", async () => {
  const observed: Outcome[] = [];
  const declared: Outcome[] = [];
  for (const [row, disposition] of SURFACE) {
    let setup: readonly AgyNews[] = [];
    if (row.setup !== undefined) {
      setup = [row.setup];
    }
    const baseline = await observe(setup);
    const seen = await observe([...setup, row.news]);
    observed.push({
      row: row.name,
      added: lessOf(seen.frames, baseline.frames),
      missing: lessOf(baseline.frames, seen.frames),
      replies: seen.replies,
    });
    declared.push(declaredOutcome(row, disposition));
  }
  expect(observed).toEqual(declared);
});
