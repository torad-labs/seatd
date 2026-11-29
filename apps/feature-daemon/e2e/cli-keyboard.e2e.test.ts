import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { bootWithWorkDir, EXIT_BAD_INVOCATION, jsonOf, seatd, startSeat } from "./_cli.ts";
import { createFleetWorld, FAST_TEST_TIMEOUT_MS, SLOW_TEST_TIMEOUT_MS, WAKE_TURN } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/** readScreen, sendKey, interrupt and whoami by `seatd` command. See `_cli.ts` for how the CLI is run. */

/** Ctrl-C, the byte 0x03. */
const CTRL_C = "\u0003";
/** What the seat has been typed by the time the bad key is refused: the wake, two keys, two Ctrl-Cs. */
const CHUNKS_BEFORE_REFUSAL = 5;

const world = createFleetWorld();
afterEach(world.runAll);

describe("readScreen", () => {
  test(
    "readScreen prints the frame, answers unchanged to a hash it still has, and --json is the wire object",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: scriptOf(["the seat answered\r\n"]),
      });
      await startSeat(daemon, workDir);

      const screen = await seatd(daemon, ["readScreen", "builder-a"]);
      expect(screen.exitCode).toBe(0);
      expect(screen.stdout).toContain("the seat answered");

      const wire = jsonOf(await seatd(daemon, ["--json", "readScreen", "builder-a"]));
      const hash = wire.result?.hash;
      expect(typeof hash).toBe("string");
      expect(String(wire.result?.frame)).toContain("the seat answered");

      const unchanged = await seatd(daemon, ["readScreen", "builder-a", "--since", String(hash)]);
      expect(unchanged).toMatchObject({ exitCode: 0, stdout: "" });
      expect(unchanged.stderr).toBe(`unchanged ${hash}\n`);
      const unchangedJson = jsonOf(
        await seatd(daemon, ["--json", "readScreen", "builder-a", "--since", String(hash)]),
      );
      expect(unchangedJson.result).toEqual({ unchanged: true, hash });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("sendKey and interrupt", () => {
  test(
    "sendKey types the key and Enter; interrupt types C-c alone and signals nothing; a bad key name goes nowhere",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: scriptOf(["ok\r\n", "one\r\n", "two\r\n"]),
      });
      await startSeat(daemon, workDir);

      const answered = await seatd(daemon, ["sendKey", "builder-a", "y"]);
      expect(answered).toMatchObject({ exitCode: 0, stdout: "✓ sent y to builder-a\n" });
      const escaped = await seatd(daemon, ["--json", "sendKey", "builder-a", "Escape"]);
      expect(jsonOf(escaped)).toEqual({
        ok: true,
        command: "sendKey",
        result: { seat: "builder-a", key: "Escape" },
      });
      // The wake first, then each key followed by Enter, as the fleet's `key` verb sent it.
      expect(daemon.recording.typedInto("builder-a")).toEqual([WAKE_TURN, "y\r", "\u001b\r"]);

      // Ctrl-C typed into the seat as the fleet's interrupt typed it into the pane: the byte 0x03 and no
      // Enter. The seat's process gets no signal, which would shut an interactive harness down.
      const interrupted = await seatd(daemon, ["interrupt", "builder-a"]);
      expect(interrupted).toMatchObject({ exitCode: 0, stdout: "✓ interrupted builder-a with C-c\n" });
      expect(jsonOf(await seatd(daemon, ["--json", "interrupt", "builder-a"]))).toEqual({
        ok: true,
        command: "interrupt",
        result: { seat: "builder-a", key: "C-c" },
      });
      expect(daemon.recording.typedInto("builder-a")).toEqual([WAKE_TURN, "y\r", "\u001b\r", CTRL_C, CTRL_C]);
      expect(daemon.recording.signalsTo("builder-a")).toEqual([]);

      const refused = await seatd(daemon, ["sendKey", "builder-a", "Hyper"]);
      expect(refused.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(refused.stderr).toContain("unknown key Hyper");
      expect(daemon.recording.typedInto("builder-a")).toHaveLength(CHUNKS_BEFORE_REFUSAL);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("whoami", () => {
  test(
    "whoami says who the token is",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });

      const run = await seatd(daemon, ["--json", "whoami"]);

      expect(run.exitCode).toBe(0);
      expect(jsonOf(run)).toMatchObject({ ok: true, command: "whoami" });
      expect(typeof jsonOf(run).result?.seat).toBe("string");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
