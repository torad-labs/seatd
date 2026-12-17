import { expect, test } from "bun:test";
import {
  fileIdentitySync,
  folderNamesSync,
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { releaseLock, takeLock } from "./check-lock.adapter.ts";

/*
 * One run of a check at a time, over real files. This protects that a live run's lock refuses a second run, naming
 * it; that a lock whose holder died is taken over; that while another run is taking over that lock this one refuses
 * instead of running beside it; that neither a taker that died part way nor a lock left holding no holder refuses
 * every later run until a person removes it; that a temporary or draft whose writer died before linking it is removed
 * by the next run while a live writer's is left; and that a run gives back only a lock it still holds.
 */

const HARNESS = "antigravity";
const WRITER = `${import.meta.dir}/_check-lock-writer.adapter.ts`;
/** Text long enough that a writer of it can be killed before its lock is linked. */
const LONG_TEXT = 67_108_864;
/** Looks at most this many times for a writer's first file before killing it anyway: a count, not a clock. */
const MOST_LOOKS = 1_000_000;
/** Writers killed at most, one after another, until one is killed before it linked its lock. */
const MOST_KILLS = 20;
/** What a writer killed before linking its lock leaves: its temporary, named for its pid. */
const KILLED_WRITERS_TEMPORARY = /^antigravity\.lock\.\d+\.dead-run\.[0-9a-f-]{36}\.tmp$/u;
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

/** Whether `name` in `folder` is a killed writer's temporary holding less than all of its text. */
function isShortTemporary(folder: string, name: string): boolean {
  const size = fileIdentitySync(`${folder}/${name}`)?.size ?? LONG_TEXT;
  return KILLED_WRITERS_TEMPORARY.test(name) && size < LONG_TEXT;
}

/**
 * Starts a real writer of the lock at `lock` and kills it outright the moment its first file appears, as a crash
 * would, until one is killed while its temporary was there and short and before it linked the lock, at most `kills`
 * of them: whether one was. Any other try (the looks ran out before the writer made anything, or it got further) has
 * what it left removed, so the next starts as the first did.
 */
async function killLockWriter(lock: string, kills = MOST_KILLS): Promise<boolean> {
  const folder = lock.slice(0, lock.lastIndexOf("/"));
  const writer = Bun.spawn([process.execPath, WRITER, lock, `${LONG_TEXT}`], {
    stdin: "pipe",
    stderr: "pipe",
  });
  await writer.stderr.getReader().read();
  await writer.stdin.end();
  for (let looks = 0; looks < MOST_LOOKS && folderNamesSync(folder)?.length === 0; looks += 1) {
    // Looking again at once is the point: the writer is killed as near the start of its lock as can be.
  }
  writer.kill("SIGKILL");
  await writer.exited;
  const left = folderNamesSync(folder) ?? [];
  const isShort = left.some((name) => isShortTemporary(folder, name));
  if (writer.signalCode === "SIGKILL" && readTextSync(lock) === undefined && isShort) {
    return true;
  }
  for (const name of left) {
    removeFolderSync(`${folder}/${name}`);
  }
  if (kills <= 1) {
    return false;
  }
  return await killLockWriter(lock, kills - 1);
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
    await Bun.write(`${lock}.taking-dead-run`, `${String(process.pid)} taking-run`);

    expect(takeLock(root, { harness: HARNESS, me: { pid: process.pid, token: "late-run" } })).toBe(
      "a check of antigravity is already running, or another run is taking over a lock its holder left",
    );
    expect(readTextSync(lock)).toBe(dead);
  }));

test("a taker that died part way through a takeover is itself taken over, and leaves nothing behind", () =>
  inRoot(async (root) => {
    const lock = `${root}/agent-checks/${HARNESS}.lock`;
    await Bun.write(lock, `${String(await deadPid())} dead-run`);
    await Bun.write(`${lock}.taking-dead-run`, `${String(await deadPid())} crashed-taker`);

    expect(takeLock(root, { harness: HARNESS, me: { pid: process.pid, token: "next-run" } })).toBeUndefined();
    expect(readTextSync(lock)).toBe(`${String(process.pid)} next-run`);
    expect(folderNamesSync(`${root}/agent-checks`)).toEqual([`${HARNESS}.lock`]);
  }));

test("a lock that holds no holder is taken over as one whose holder died", () =>
  inRoot(async (root) => {
    const lock = `${root}/agent-checks/${HARNESS}.lock`;
    await Bun.write(lock, "");

    expect(takeLock(root, { harness: HARNESS, me: { pid: process.pid, token: "next-run" } })).toBeUndefined();
    expect(readTextSync(lock)).toBe(`${String(process.pid)} next-run`);
  }));

test("a killed writer's unlinked temporary is removed by the next run, and a live writer's draft is left", () =>
  inRoot(async (root) => {
    const lock = `${root}/agent-checks/${HARNESS}.lock`;
    expect(await killLockWriter(lock)).toBe(true);
    const killed = expect.stringMatching(KILLED_WRITERS_TEMPORARY);
    expect(folderNamesSync(`${root}/agent-checks`)).toContainEqual(killed);
    // The drafts a build before the one whole-file write left, by name, beside it.
    const dead = String(await deadPid());
    const live = String(process.pid);
    const deadDrafts = [`${lock}.${dead}.dead-run.draft`, `${lock}.taking-old-run.${dead}.dead-run.draft`];
    const liveDraft = `${lock}.${live}.writing-run.draft`;
    await Promise.all(deadDrafts.map((draft) => Bun.write(draft, `${dead} dead-run`)));
    await Bun.write(liveDraft, `${live} writing-run`);

    expect(takeLock(root, { harness: HARNESS, me: { pid: process.pid, token: "next-run" } })).toBeUndefined();
    expect(folderNamesSync(`${root}/agent-checks`)?.toSorted()).toEqual(
      [`${HARNESS}.lock`, liveDraft.slice(liveDraft.lastIndexOf("/") + 1)].toSorted(),
    );
  }));
