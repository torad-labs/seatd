import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive } from "./_awaits.ts";
import {
  bootWithWorkDir,
  CLI_FIRST_SIM_PID,
  declareArgs,
  EXIT_FAILED,
  EXIT_UNKNOWN_SEAT,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  seatd,
  seatdDriven,
  startSeat,
  TOKEN_SHAPE,
} from "./_cli.ts";
import { createFleetWorld, type FleetDaemon, SLOW_TEST_TIMEOUT_MS, WAKE_TURN } from "./_fleet.ts";
import { lastSpecOf, pinnedSessionOf, scriptOf } from "./_harness.ts";

/**
 * A seat's life by `seatd` command: declare, start, status, list, stop and undeclare. See `_cli.ts` for
 * how the CLI is run.
 */

/** The list's first line, which totals its one seat. */
const LIST_TOTALS = /^1 seat: /u;
/**
 * A running seat's line in the list's tree, whose pid is one of the CLI tests' sim pids: its name, its strip of recent
 * activity, its activity, its state and its pid.
 */
const LIST_ROW = /builder-a\s+[●○◐✗?·]+\s+\S+\s+running\s+pid 92\d{4}/u;
/** Words that would name a state of the agent, which the daemon never claims. */
const AGENT_STATE_WORDS = /thinking|idle|done/iu;
/** Commands that name a seat, each with a name the daemon has never heard of. */
const UNKNOWN_SEAT_COMMANDS: ReadonlyArray<readonly string[]> = [
  ["stop", "ghost"],
  ["status", "ghost"],
  ["readScreen", "ghost"],
  ["sendMessage", "ghost", "boo"],
  ["sendKey", "ghost", "y"],
  ["interrupt", "ghost"],
];

const world = createFleetWorld();
afterEach(world.runAll);

/** `builder-a` declared by command with a model and one extra argument, then started by command. */
async function startByCommand(daemon: FleetDaemon, workDir: string): Promise<void> {
  const extra = ["--model", "test-model", "--", "--flag-one"];
  await seatd(daemon, declareArgs("builder-a", { workDir, extra }));
  await seatd(daemon, ["start", "builder-a"]);
}

describe("declare and start by command", () => {
  test(
    "a seat is declared and started, in words and in --json, and the declaration reaches the spawn",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      const extra = ["--model", "test-model", "--", "--flag-one"];

      const declared = await seatd(daemon, declareArgs("builder-a", { workDir, extra }));
      expect(declared).toMatchObject({ exitCode: 0, stdout: "✓ declared builder-a (new)\n", stderr: "" });
      // A declare is a whole upsert for the model; effort and extra arguments left out keep what is stored.
      const redeclared = await seatd(daemon, [
        "--json",
        ...declareArgs("builder-a", { workDir, extra: ["--model", "test-model"] }),
      ]);
      expect(jsonOf(redeclared)).toEqual({
        ok: true,
        command: "declare",
        result: { seat: "builder-a", updated: true },
      });

      // The extra arguments survive a re-declare that leaves them out, and the declaration reaches the spawn.
      const started = await seatd(daemon, ["--json", "start", "builder-a"]);
      const reply = jsonOf(started);
      expect(started.exitCode).toBe(0);
      expect(reply).toMatchObject({
        ok: true,
        command: "start",
        result: { seat: "builder-a", wakeSent: true },
      });
      expect(Object.keys(reply.result ?? {}).sort((left, right) => left.localeCompare(right))).toEqual([
        "episode",
        "pid",
        "seat",
        "wakeSent",
        "warnings",
      ]);
      expect(reply.result?.pid).toBeGreaterThanOrEqual(CLI_FIRST_SIM_PID);
      expect(started.stdout).not.toMatch(TOKEN_SHAPE);
      // The declared model and effort are flags ahead of the declared arguments, and a fresh claude start is
      // pinned to a session of its own after them.
      const spec = lastSpecOf(daemon.recording, "builder-a");
      const declaredArgs = ["--model", "test-model", "--effort", "high", "--flag-one"];
      expect(spec.args).toEqual([
        ...declaredArgs,
        "--session-id",
        pinnedSessionOf(spec),
        "--name",
        "builder-a",
      ]);
      expect(spec.env.TORAD_SEAT_MODEL).toBe("test-model");
      expect(daemon.recording.typedInto("builder-a")).toEqual([WAKE_TURN]);
    },
    LONG_TEST_TIMEOUT_MS,
  );
});

describe("a live seat started again", () => {
  test(
    "a live seat cannot be started again, and the refusal is the daemon's, with exit 4",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      await startSeat(daemon, workDir);

      const again = await seatd(daemon, ["--json", "start", "builder-a"]);
      expect(again.exitCode).toBe(EXIT_FAILED);
      expect(jsonOf(again)).toMatchObject({ ok: false, command: "start", error: "SPAWN_FAILED" });
      const againInWords = await seatd(daemon, ["start", "builder-a"]);
      expect(againInWords.stdout).toBe("");
      expect(againInWords.stderr).toStartWith("✗ seatd start builder-a: spawn failed: ");
      expect(againInWords.stderr).toContain("  SPAWN_FAILED · exit 4\n");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("list and status by command", () => {
  test(
    "a running seat is listed and its status names where each part came from",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      await startByCommand(daemon, workDir);

      const listed = await seatd(daemon, ["list"]);
      expect(listed.exitCode).toBe(0);
      expect(listed.stdout.split("\n")[0]).toMatch(LIST_TOTALS);
      expect(listed.stdout).toMatch(LIST_ROW);
      const listedJson = jsonOf(await seatd(daemon, ["list", "--json"]));
      expect(listedJson.result).toMatchObject({ seats: [{ seat: "builder-a", exited: false }] });

      const status = await seatd(daemon, ["status", "builder-a"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("[process]");
      expect(status.stdout).toContain("claude");
      expect(status.stdout).toContain("[declaration]");
      expect(status.stdout).not.toMatch(AGENT_STATE_WORDS);
      const statusJson = jsonOf(await seatd(daemon, ["status", "builder-a", "--json"]));
      expect(statusJson.result).toMatchObject({
        seat: "builder-a",
        processSource: "process",
        screenSource: "screen",
        declarationSource: "declaration",
        declaration: { provider: "claude", workDir, model: "test-model", effort: "high" },
        lastAssistant: { text: "ok", source: "screen" },
      });
    },
    LONG_TEST_TIMEOUT_MS,
  );
});

describe("stop and undeclare by command", () => {
  test(
    "stopping ends the seat, stopping a seat that is not running is not an error, and undeclare forgets it",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      await startSeat(daemon, workDir);

      const stopped = await seatdDriven(daemon, ["stop", "builder-a"]);
      expect(stopped).toMatchObject({ exitCode: 0, stdout: "✓ stopped builder-a\n" });
      await awaitAlive(daemon, "builder-a", { isAlive: false });
      // The declaration outlives the process, and stopping a seat that is not running is not an error.
      const stoppedAgain = await seatdDriven(daemon, ["stop", "builder-a"]);
      expect(stoppedAgain).toMatchObject({ exitCode: 0, stdout: "✓ builder-a is not running\n" });
      expect(jsonOf(await seatdDriven(daemon, ["--json", "stop", "builder-a"])).result).toEqual({
        killed: false,
      });

      const undeclared = await seatd(daemon, ["undeclare", "builder-a"]);
      expect(undeclared).toMatchObject({ exitCode: 0, stdout: "✓ undeclared builder-a\n" });
      // The daemon answers a seat it holds no declaration for as an unknown seat.
      const undeclaredAgain = await seatd(daemon, ["undeclare", "builder-a"]);
      expect(undeclaredAgain.exitCode).toBe(EXIT_UNKNOWN_SEAT);
      expect(undeclaredAgain.stderr).toContain("UNKNOWN_SEAT");
    },
    LONG_TEST_TIMEOUT_MS,
  );

  test(
    "a name the daemon has never heard of is an unknown seat, exit 3, for every command that names a seat",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });

      const runs = await Promise.all(
        UNKNOWN_SEAT_COMMANDS.map(async (args) => ({ args, run: await seatdDriven(daemon, args) })),
      );

      for (const { args, run } of runs) {
        expect({ args, exitCode: run.exitCode }).toEqual({ args, exitCode: EXIT_UNKNOWN_SEAT });
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain("UNKNOWN_SEAT");
      }
      expect(jsonOf(await seatd(daemon, ["--json", "status", "ghost"]))).toMatchObject({
        ok: false,
        command: "status",
        error: "UNKNOWN_SEAT",
      });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
