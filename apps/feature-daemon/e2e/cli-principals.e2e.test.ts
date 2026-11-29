import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive } from "./_awaits.ts";
import {
  bootWithWorkDir,
  type CliOptions,
  EXIT_FAILED,
  isSeatAlive,
  jsonOf,
  providerFlags,
  seatd,
  seatdDriven,
  startSeat,
  TOKEN_HEX_LENGTH,
} from "./_cli.ts";
import { createFleetWorld, FAST_TEST_TIMEOUT_MS, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/** The token a `seatd` command runs as. See `_cli.ts` for how the CLI is run. */

/** The commands that name no seat, and one that names it twice, run at once. */
const COMMANDS_AT_ONCE = ["list", "whoami", "status builder-a", "list", "status builder-a"];

const world = createFleetWorld();
afterEach(world.runAll);

describe("a seat's own token", () => {
  test(
    "does to another seat what the host's does: starts it, reads it, messages it and stops it, and is never printed",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      const seatToken = await startSeat(daemon, workDir);
      const asSeat: CliOptions = { env: [["TORAD_SEAT_TOKEN", seatToken]] };

      const started = await seatd(
        daemon,
        ["--json", "start", "reviewer-b", ...providerFlags(workDir)],
        asSeat,
      );
      expect(started.exitCode).toBe(0);
      expect(jsonOf(started).result).toMatchObject({ seat: "reviewer-b" });
      const listed = await seatd(daemon, ["--json", "list"], asSeat);
      expect(listed.exitCode).toBe(0);
      expect(jsonOf(listed).result).toMatchObject({
        seats: [{ seat: "builder-a" }, { seat: "reviewer-b" }],
      });
      const read = await seatd(daemon, ["--json", "status", "reviewer-b"], asSeat);
      expect(read.exitCode).toBe(0);
      expect(jsonOf(read).result).toMatchObject({ seat: "reviewer-b", processSource: "process" });
      const sent = await seatd(daemon, ["--json", "sendMessage", "reviewer-b", "hi"], asSeat);
      expect(sent.exitCode).toBe(0);
      expect(jsonOf(sent).result).toMatchObject({ state: "queued" });
      const stopped = await seatdDriven(daemon, ["stop", "reviewer-b"], asSeat);
      expect(stopped).toMatchObject({ exitCode: 0, stdout: "✓ stopped reviewer-b\n" });
      await awaitAlive(daemon, "reviewer-b", { isAlive: false });
      expect(await isSeatAlive(daemon, "builder-a")).toBe(true);

      const doctor = await seatd(daemon, ["doctor"], asSeat);
      const version = await seatd(daemon, ["version"], asSeat);
      for (const run of [started, listed, read, sent, stopped, doctor, version]) {
        expect(run.stdout).not.toContain(seatToken);
        expect(run.stderr).not.toContain(seatToken);
      }
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "holds several commands at once, as the host's does",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      const seatToken = await startSeat(daemon, workDir);
      const asSeat: CliOptions = { env: [["TORAD_SEAT_TOKEN", seatToken]] };

      const runs = await Promise.all(COMMANDS_AT_ONCE.map((line) => seatd(daemon, line.split(" "), asSeat)));

      expect(runs.map((run) => run.exitCode)).toEqual([0, 0, 0, 0, 0]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("tokens that are not a seat's own", () => {
  test(
    "a token the daemon does not know is refused and exit 4",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });
      const unknown = "0".repeat(TOKEN_HEX_LENGTH);

      const run = await seatd(daemon, ["--json", "list"], { env: [["TORAD_SEAT_TOKEN", unknown]] });

      expect(run.exitCode).toBe(EXIT_FAILED);
      expect(jsonOf(run)).toMatchObject({ ok: false, command: "list", error: "PRINCIPAL_DENIED" });
      expect(run.stdout).not.toContain(unknown);
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "several commands at once on the host token all answer, beside the harness's own host connection",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
      await startSeat(daemon, workDir);

      const runs = await Promise.all(COMMANDS_AT_ONCE.map((line) => seatd(daemon, line.split(" "))));

      expect(runs.map((run) => run.exitCode)).toEqual([0, 0, 0, 0, 0]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
