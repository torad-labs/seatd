import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { envOf } from "../../cli/src/style/_env-of.ts";
import { EXIT_FAILED, SEATD_ENTRY } from "./_cli.ts";
import { textFieldOf } from "./_json-reading.ts";
import { type RichRun, type RichWorld, richWorld } from "./_rich-cli.ts";

/*
 * The path a real agent takes: a private daemon run from this checkout as its own process, at a cap of one seat, whose
 * seat is a real shell script on a real PTY that runs the candidate `seatd done` itself with the identity its process
 * was started with. No owner frees the slot; the seat's own Done does.
 */

const TEST_TIMEOUT_MS = 120_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const FIRST = "builder-a";
const SECOND = "reviewer-b";
const RESULT = "all checks passed: 42 files, 0 findings; report at out/report.md";
const POLL_MS = 100;
/**
 * The longest a stopped seat may hold its slot: the Done's 2 s grace before its stop, the scope's 8 s stop timeout,
 * the 2 s margin the daemon gives the scope's control, and 3 s for the CLI and the polling. A slower release fails.
 */
const RELEASE_DEADLINE_MS = 15_000;
const SEAT_EPISODE = /^seat_[1-9]\d*$/u;

let world: RichWorld;

beforeAll(async () => {
  world = await richWorld({ daemonEnv: envOf("SEATD_MAX_SEATS=1") });
});

afterAll(async () => {
  await world.close();
});

/** A single-quoted shell word. */
function quoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * The first seat's program: it waits for the test's go file, then says Done through the candidate CLI with the
 * identity its process inherited, keeps what the CLI printed, and keeps running, so only the Done ends its run.
 */
function finishingScript(go: string, out: string): string {
  const seatd = [process.execPath, SEATD_ENTRY].map(quoted).join(" ");
  return [
    `while [ ! -e ${quoted(go)} ]; do sleep 0.1; done`,
    // The receipt is the CLI's last act: the daemon stops the run once it hangs up, so nothing after it is awaited.
    `SEATD_ROOT=${quoted(world.root)} ${seatd} done ${quoted(RESULT)} > ${quoted(out)} 2>&1`,
    "exec sleep 600",
  ].join("\n");
}

/** The parsed envelope of a `--json` run. */
function envelopeOf(run: RichRun): JsonObject {
  return JSON.parse(run.out.trim().split("\n").at(-1) ?? "null");
}

/**
 * The result of `seatd --json <args>`, which must succeed. `--json` goes first, since a declaration's program
 * arguments follow `--` and would take it as theirs.
 */
async function json(args: readonly string[]): Promise<Record<string, unknown>> {
  const run = await world.pipe(["--json", ...args]);
  const envelope = envelopeOf(run);
  if (run.code !== 0 || envelope.ok !== true || !isJsonObjectValue(envelope.result)) {
    throw new Error(`seatd --json ${args.join(" ")} failed (${run.code}): ${run.out} ${run.err}`);
  }
  return envelope.result;
}

/** Whether the roster shows the seat running. */
async function isRunning(seat: string): Promise<boolean> {
  const { seats } = await json(["list"]);
  if (!Array.isArray(seats)) {
    throw new Error("list answered no seats");
  }
  return seats.some((row) => row?.seat === seat && row?.exited !== true);
}

/** Waits on the real clock until the seat is no longer running, with no one acting on it. */
async function awaitGone(seat: string): Promise<void> {
  const deadline = Date.now() + RELEASE_DEADLINE_MS;
  while (await isRunning(seat)) {
    if (Date.now() > deadline) {
      throw new Error(`${seat} was still running`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/**
 * Starts the seat once the slot is free. A seat that has exited holds its slot until it settles (its scope is
 * stopped), so a refusal for capacity is tried again until then; any other refusal fails the test.
 */
async function startWhenFree(seat: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + RELEASE_DEADLINE_MS;
  for (;;) {
    const run = await world.pipe(["--json", "start", seat]);
    const envelope = envelopeOf(run);
    if (run.code === 0 && envelope.ok === true && isJsonObjectValue(envelope.result)) {
      return envelope.result;
    }
    if (
      textFieldOf(envelope, "reason")?.includes("SEAT_CAPACITY_EXHAUSTED") !== true ||
      Date.now() > deadline
    ) {
      throw new Error(`start ${seat} failed (${run.code}): ${run.out} ${run.err}`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/** Declares a seat whose program is `/bin/sh -c script` in the world's work folder. */
async function declareSh(seat: string, script: string): Promise<void> {
  await json(["declare", seat, "--provider", "/bin/sh", "--work-dir", world.work, "--", "-c", script]);
}

/** Starts the first seat, and shows the second refused for capacity while the first runs. */
async function startFirstAtCapacity(): Promise<string> {
  const first = await json(["start", FIRST]);
  expect(first.episode).toMatch(SEAT_EPISODE);
  const refused = await world.pipe(["--json", "start", SECOND]);
  expect(refused.code).toBe(EXIT_FAILED);
  expect(textFieldOf(envelopeOf(refused), "reason")).toContain("SEAT_CAPACITY_EXHAUSTED");
  expect(await json(["result", FIRST])).toMatchObject({ state: "running", episode: first.episode });
  return String(first.episode);
}

/** Frees the slot by the owner's ordinary stop of the second seat, and starts the first seat's declaration again. */
async function startFirstAgain(go: string): Promise<string> {
  await json(["stop", SECOND]);
  await awaitGone(SECOND);
  await Bun.file(go).delete();
  const again = await startWhenFree(FIRST);
  expect(again.episode).toMatch(SEAT_EPISODE);
  return String(again.episode);
}

test("a seat on a real PTY says Done itself at a cap of one, frees its slot, and its declaration starts a new run", async () => {
  const go = `${world.dir}/go`;
  const out = `${world.dir}/done.out`;
  await declareSh(FIRST, finishingScript(go, out));
  await declareSh(SECOND, "exec sleep 600");
  const episode = await startFirstAtCapacity();

  // The seat's own Done, and nothing else, ends its run and frees the slot.
  await Bun.write(go, "");
  await awaitGone(FIRST);
  expect(await Bun.file(out).text()).toContain(`done: ${FIRST} ${episode} recorded its result`);
  const second = await startWhenFree(SECOND);
  expect(second.episode).toMatch(SEAT_EPISODE);
  expect(await json(["result", FIRST, "--episode", episode])).toEqual({
    state: "done",
    seat: FIRST,
    episode,
    doneAt: expect.any(Number),
    result: RESULT,
  });

  const again = await startFirstAgain(go);
  expect(again).not.toBe(episode);
  expect(await json(["result", FIRST])).toMatchObject({ state: "running", episode: again });
  expect(await json(["result", FIRST, "--episode", episode])).toMatchObject({
    state: "done",
    result: RESULT,
  });
});
