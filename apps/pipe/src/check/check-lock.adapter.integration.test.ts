import { expect, test } from "bun:test";
import {
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { releaseLock, takeLock } from "./check-lock.adapter.ts";

/*
 * One run of a check at a time, over real files. This protects that a live run's lock refuses a second run, naming
 * it; that a lock whose holder died is taken over; that while another run is taking over that lock this one refuses
 * instead of running beside it; and that a run gives back only a lock it still holds.
 */

const HARNESS = "antigravity";
/**
 * Runs `body` against a root of its own with an `agent-checks` folder, removed when it ends. Each test removes only
 * its own: integration tests run concurrently, so a shared list emptied after each test would remove a root another
 * test is still using.
 */
async function inRoot(body: (root: string) => Promise<void> | void): Promise<void> {
  const root = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-lock-test-");
  try {
    makeFolderSync(`${root}/agent-checks`);
    await body(root);
  } finally {
    removeFolderSync(root);
  }
}

/** A pid that ran and has ended. */
async function deadPid(): Promise<number> {
  const ended = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
  await ended.exited;
  return ended.pid;
}

test("a live run's lock refuses a second run, naming its pid, and is given back by its holder only", () =>
  inRoot((root) => {
    const first = { pid: process.pid, token: "first-run" };
    const second = { pid: process.pid, token: "second-run" };

    expect(takeLock(root, { harness: HARNESS, me: first })).toBeUndefined();
    expect(takeLock(root, { harness: HARNESS, me: second })).toBe(
      `a check of antigravity is already running (pid ${String(process.pid)})`,
    );
    releaseLock(root, { harness: HARNESS, me: second });
    expect(readTextSync(`${root}/agent-checks/${HARNESS}.lock`)).toBe(`${String(process.pid)} first-run`);
    releaseLock(root, { harness: HARNESS, me: first });
    expect(readTextSync(`${root}/agent-checks/${HARNESS}.lock`)).toBeUndefined();
  }));

test("a lock whose holder died is taken over", () =>
  inRoot(async (root) => {
    await Bun.write(`${root}/agent-checks/${HARNESS}.lock`, `${String(await deadPid())} dead-run`);
    const me = { pid: process.pid, token: "new-run" };

    expect(takeLock(root, { harness: HARNESS, me })).toBeUndefined();
    expect(readTextSync(`${root}/agent-checks/${HARNESS}.lock`)).toBe(`${String(process.pid)} new-run`);
  }));

test("while another run takes over a dead holder's lock, this one refuses and leaves it to that run", () =>
  inRoot(async (root) => {
    const lock = `${root}/agent-checks/${HARNESS}.lock`;
    const dead = `${String(await deadPid())} dead-run`;
    await Bun.write(lock, dead);
    makeFolderSync(`${lock}.taking-dead-run`);

    expect(takeLock(root, { harness: HARNESS, me: { pid: process.pid, token: "late-run" } })).toBe(
      "a check of antigravity is already running, or another run is taking over a lock its holder left",
    );
    expect(readTextSync(lock)).toBe(dead);
  }));
