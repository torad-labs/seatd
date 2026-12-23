import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { bootWithWorkDir, EXIT_BAD_INVOCATION, jsonOf, seatd, startSeat } from "./_cli.ts";
import { createFleetWorld, type FleetDaemon, SLOW_TEST_TIMEOUT_MS, WAKE_TURN } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/** readScreen, sendKey and interrupt by `seatd` command. See `_cli.ts` for how the CLI is run. */

/** Ctrl-C, the byte 0x03. */
const CTRL_C = "\u0003";

const world = createFleetWorld();
afterEach(world.runAll);

async function unchangedScreenHash(daemon: FleetDaemon): Promise<string> {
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
  return String(hash);
}

describe("a live terminal by command", () => {
  test(
    "readScreen stays unchanged until input; receipts match the key bytes and invalid keys type nothing",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: scriptOf(["the seat answered\r\n", "one\r\n", "two\r\n"]),
      });
      await startSeat(daemon, workDir);

      const hash = await unchangedScreenHash(daemon);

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

      const changed = jsonOf(await seatd(daemon, ["--json", "readScreen", "builder-a", "--since", hash]));
      expect(changed.result?.hash).not.toBe(hash);
      expect(changed.result?.frame).toContain("two");

      // Ctrl-C typed into the seat as the fleet's interrupt typed it into the pane: the byte 0x03 and no
      // Enter. The seat's process gets no signal, which would shut an interactive harness down.
      const keys = await seatd(daemon, ["sendKeys", "builder-a", "a", "b"]);
      expect(keys).toMatchObject({ exitCode: 0, stdout: "✓ sent a b to builder-a\n" });
      const typed = await seatd(daemon, ["type", "builder-a", "--", "four"]);
      expect(typed).toMatchObject({ exitCode: 0, stdout: "✓ typed 4 characters into builder-a\n" });
      const interrupted = await seatd(daemon, ["interrupt", "builder-a"]);
      expect(interrupted).toMatchObject({ exitCode: 0, stdout: "✓ interrupted builder-a with C-c\n" });
      expect(jsonOf(await seatd(daemon, ["--json", "interrupt", "builder-a"]))).toEqual({
        ok: true,
        command: "interrupt",
        result: { seat: "builder-a", key: "C-c" },
      });
      const delivered = [WAKE_TURN, "y\r", "\u001b\r", "ab", "four", CTRL_C, CTRL_C];
      expect(daemon.recording.typedInto("builder-a")).toEqual(delivered);
      expect(daemon.recording.signalsTo("builder-a")).toEqual([]);

      const refused = await seatd(daemon, ["sendKey", "builder-a", "Hyper"]);
      expect(refused.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(refused.stderr).toContain("unknown key Hyper");
      const invalidSequence = await seatd(daemon, ["sendKeys", "builder-a", "Escape", "Shout"]);
      expect(invalidSequence.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(invalidSequence.stderr).toContain("unknown key Shout");
      expect(daemon.recording.typedInto("builder-a")).toEqual(delivered);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
