import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_UNKNOWN_LAUNCH, type ManagedRequest } from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Cleanups, createCleanups } from "./_cleanups.ts";
import { type CliRun, EXIT_BAD_INVOCATION, EXIT_FAILED, jsonOf, seatdAt } from "./_cli.ts";
import { objectOf } from "./_json-reading.ts";
import { DEADLINE, managedFixture } from "./_managed-pipe.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";

/*
 * `seatd managed` sends the one request on its standard input as a client of the daemon would, prints the
 * daemon's reply as one line, and when asked waits for a launch to be ready or a retirement to be settled.
 */

const cleanups: Cleanups = createCleanups();
afterEach(cleanups.runAll);
const fixture: ReturnType<typeof managedFixture> = managedFixture(cleanups);
const KEY = "claude:one";
type Launch = Extract<ManagedRequest, { op: "launch" }>;

/** A daemon whose managed launcher is the real one, or the file `launcher` names. */
async function booted(launcher?: (home: string) => string): Promise<PlainDaemon> {
  const place = await fixture.home();
  if (launcher === undefined) {
    return fixture.boot(place);
  }
  return fixture.boot(place, { [SEATD_VARIABLE.managedLauncher.current]: launcher(place.home) });
}
function launchOf(daemon: PlainDaemon): Launch {
  const template = {
    id: "cat",
    workspace: "shared",
    cwd: daemon.place.home,
    argv: ["/bin/cat"],
    adapter: "raw",
  } as const;
  return { op: "launch", launchKey: KEY, session: KEY, seat: "cli", template };
}
/** `seatd managed` as its own process against the daemon, with `stdin` as its standard input. */
function managedCli(daemon: PlainDaemon, stdin: string, flags: readonly string[] = []): Promise<CliRun> {
  return seatdAt(daemon.place.root, ["managed", ...flags], { stdin });
}
function sent(daemon: PlainDaemon, request: ManagedRequest, flags: readonly string[] = []): Promise<CliRun> {
  return managedCli(daemon, JSON.stringify(request), flags);
}
/** The one line a run printed on standard output, as the JSON object it is. */
function printed(run: CliRun): JsonObject {
  const lines = run.stdout.trim().split("\n");
  if (lines.length !== 1) {
    throw new Error(`expected one line on stdout, got ${lines.length}: ${JSON.stringify(run.stdout)}`);
  }
  return objectOf(lines[0] ?? "");
}

test(
  "one run launches a session and prints it ready, and one run retires it and prints it settled",
  async () => {
    const daemon = await booted();
    const launched = await sent(daemon, launchOf(daemon), ["--wait-ready"]);
    expect(launched.exitCode).toBe(0);
    const receipt = printed(launched);
    // Read before the receipt is matched: a matcher that stands for any value takes that value's place in it.
    const { episode } = receipt;
    if (typeof episode !== "string") {
      throw new Error("the ready receipt names no episode");
    }
    expect(receipt).toMatchObject({
      launchKey: KEY,
      session: KEY,
      status: "ready",
      child: expect.any(Number),
      generation: expect.any(Number),
    });
    // Whoever comes back asks for the same launch and is given the same receipt, wrapped as `--json` wraps.
    const seen = await sent(daemon, { op: "inspect", launchKey: KEY }, ["--wait-ready", "--json"]);
    expect(seen.exitCode).toBe(0);
    expect(jsonOf(seen)).toMatchObject({
      ok: true,
      command: "managed",
      result: { status: "ready", episode },
    });
    const retire = { op: "retire", launchKey: KEY, episode } as const;
    const retired = await sent(daemon, retire, ["--wait-settled"]);
    expect(retired.exitCode).toBe(0);
    expect(printed(retired)).toMatchObject({ launchKey: KEY, status: "settled" });
    // The name is free again: the same launch under the same key is the settled one, read back.
    expect(printed(await sent(daemon, { op: "inspect", launchKey: KEY }))).toMatchObject({
      status: "settled",
    });
  },
  DEADLINE,
);

test(
  "words for a held session are passed to its holder, and a launch that names the holder prints what it ended",
  async () => {
    const daemon = await booted();
    const { episode } = printed(await sent(daemon, launchOf(daemon), ["--wait-ready"]));
    // `send` names the session alone, and its reply names the launch the words went to.
    const words = { op: "send", session: KEY, id: "m1", text: "hello" } as const;
    const passed = await sent(daemon, words);
    expect(passed.exitCode).toBe(0);
    expect(printed(passed)).toMatchObject({ launchKey: KEY, episode, receipt: { id: "m1" } });
    // Neither wait goes with it, and nothing is sent.
    const waited = await sent(daemon, { ...words, id: "m2" }, ["--wait-ready"]);
    expect(waited.exitCode).toBe(EXIT_BAD_INVOCATION);
    expect(waited.stderr).toContain("--wait-ready goes with a launch or an inspect request, not send");
    // A launch under another key is refused with the field that takes the session over, written as it is sent.
    const other = { ...launchOf(daemon), launchKey: "claude:two", seat: "cli-two" } as const;
    const refused = await sent(daemon, other, ["--json"]);
    expect(refused.exitCode).toBe(EXIT_FAILED);
    expect(jsonOf(refused)).toMatchObject({
      ok: false,
      error: "BACKEND_DENIED",
      reason: expect.stringContaining(`launch with "takeOver": "${KEY}" to end it and start this one`),
    });
    // The same launch with that field waits like any other, and the receipt printed last still says what it ended.
    const taken = await sent(daemon, { ...other, takeOver: KEY }, ["--wait-ready"]);
    expect(taken.exitCode).toBe(0);
    const receipt = printed(taken);
    const next = receipt.episode;
    expect(receipt).toMatchObject({
      launchKey: "claude:two",
      status: "ready",
      tookOver: { launchKey: KEY, episode, turn: "unknown" },
    });
    const first = printed(await sent(daemon, { op: "inspect", launchKey: KEY }));
    expect(first).toMatchObject({ status: "settled" });
    if (typeof next !== "string") {
      throw new Error("the ready receipt names no episode");
    }
    const retire = { op: "retire", launchKey: "claude:two", episode: next } as const;
    expect((await sent(daemon, retire, ["--wait-settled"])).exitCode).toBe(0);
  },
  DEADLINE,
);

test(
  "a launch the daemon does not have is refused in the daemon's code and words, also while waiting",
  async () => {
    const daemon = await booted();
    const inspect = { op: "inspect", launchKey: "nobody" } as const;
    const refused = await sent(daemon, inspect, ["--json"]);
    expect(refused.exitCode).toBe(EXIT_FAILED);
    expect(jsonOf(refused)).toMatchObject({
      ok: false,
      command: "managed",
      error: "BACKEND_DENIED",
      reason: MANAGED_UNKNOWN_LAUNCH,
    });
    const plain = await sent(daemon, inspect);
    expect(plain.exitCode).toBe(EXIT_FAILED);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toContain(MANAGED_UNKNOWN_LAUNCH);
    // A wait ends at once with the refusal: there is nothing to wait for.
    const waited = await sent(daemon, inspect, ["--wait-ready", "--json"]);
    expect(waited.exitCode).toBe(EXIT_FAILED);
    expect(jsonOf(waited)).toMatchObject({ ok: false, error: "BACKEND_DENIED" });
  },
  DEADLINE,
);

test(
  "a launch that cannot start ends the wait with its receipt printed and a refusal that says why",
  async () => {
    const daemon = await booted((home: string) => `${home}/no-such-seatd-pipe`);
    const failed = await sent(daemon, launchOf(daemon), ["--wait-ready"]);
    expect(failed.exitCode).toBe(EXIT_FAILED);
    expect(printed(failed)).toMatchObject({
      launchKey: KEY,
      status: "failed",
      reason: expect.stringContaining("no seatd-pipe at"),
    });
    expect(failed.stderr).toContain("LAUNCH_ENDED");
    expect(failed.stderr).toContain("no seatd-pipe at");
    // Asked again, the launch is the same failed one, and `--json` carries its receipt beside the refusal.
    const again = await sent(daemon, { op: "inspect", launchKey: KEY }, ["--wait-ready", "--json"]);
    expect(again.exitCode).toBe(EXIT_FAILED);
    expect(jsonOf(again)).toMatchObject({
      ok: false,
      command: "managed",
      error: "LAUNCH_ENDED",
      reason: expect.stringContaining(`${KEY} is failed and never became ready`),
      result: { status: "failed" },
    });
  },
  DEADLINE,
);

test(
  "standard input that is no managed request, and a wait that does not go with the request, send nothing",
  async () => {
    const daemon = await booted();
    const usage = async (stdin: string, flags: readonly string[]): Promise<string> => {
      const run = await managedCli(daemon, stdin, flags);
      expect(run.exitCode, stdin).toBe(EXIT_BAD_INVOCATION);
      expect(run.stdout, stdin).toBe("");
      return run.stderr;
    };
    expect(await usage("launch it", [])).toContain("standard input must contain a JSON object");
    expect(await usage(JSON.stringify({ op: "inspect" }), [])).toContain("invalid managed pipe request");
    const launch = JSON.stringify(launchOf(daemon));
    const lookup = JSON.stringify({ op: "lookup", launchKey: KEY, id: "one" });
    expect(await usage(lookup, ["--wait-ready"])).toContain(
      "--wait-ready goes with a launch or an inspect request, not lookup",
    );
    expect(await usage(launch, ["--wait-settled"])).toContain(
      "--wait-settled goes with a retire request, not launch",
    );
    expect(await usage(launch, ["--wait-ready", "--wait-settled"])).toContain("cannot be combined");
    // None of them reached the daemon: the launch they named was never made.
    const none = await sent(daemon, { op: "inspect", launchKey: KEY }, ["--json"]);
    expect(jsonOf(none)).toMatchObject({ ok: false, reason: MANAGED_UNKNOWN_LAUNCH });
  },
  DEADLINE,
);
