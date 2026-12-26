import { afterAll, expect, test } from "bun:test";
import { moveSessionFilesSync } from "./session-files-move.adapter.ts";

/* The files Claude keeps of a session, moved to another project's folder: all of them, or none when a name is taken. */

const ROOT = `/tmp/seatd-session-files-move-${crypto.randomUUID()}`;

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

/** A session's transcript with a subagent's beside it, in the folder of project `a` of `name`'s own place. */
async function sessionIn(name: string): Promise<{ readonly to: string; move(): void }> {
  const from = `${ROOT}/${name}/a`;
  const to = `${ROOT}/${name}/b`;
  await Bun.write(`${from}/s-1.jsonl`, "said\n");
  await Bun.write(`${from}/s-1/subagents/agent-1.jsonl`, "helped\n");
  await Bun.write(`${from}/s-2.jsonl`, "another session\n");
  const moves = ["s-1.jsonl", "s-1"].map((file) => ({ from: `${from}/${file}`, to: `${to}/${file}` }));
  return { to, move: (): void => moveSessionFilesSync(to, moves) };
}

async function filesIn(name: string): Promise<readonly string[]> {
  const found = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: `${ROOT}/${name}` }));
  return found.sort();
}

test("a session's transcript and those of its subagents are moved whole, and no other session's", async () => {
  const { to, move } = await sessionIn("whole");
  move();
  expect(await filesIn("whole")).toEqual(["a/s-2.jsonl", "b/s-1.jsonl", "b/s-1/subagents/agent-1.jsonl"]);
  expect(await Bun.file(`${to}/s-1.jsonl`).text()).toBe("said\n");
  // Moved a second time there is nothing left to move, and what was moved stays.
  const moved = await filesIn("whole");
  move();
  expect(await filesIn("whole")).toEqual(moved);
});

test("a name already taken there stops the move before anything is moved, and nothing is replaced", async () => {
  const { to, move } = await sessionIn("taken");
  await Bun.write(`${to}/s-1/kept.txt`, "someone's\n");
  expect(move).toThrow("already there");
  expect(await filesIn("taken")).toEqual([
    "a/s-1.jsonl",
    "a/s-1/subagents/agent-1.jsonl",
    "a/s-2.jsonl",
    "b/s-1/kept.txt",
  ]);
});
