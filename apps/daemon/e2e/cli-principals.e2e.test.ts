import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive } from "./_awaits.ts";
import {
  bootWithWorkDir,
  type CliOptions,
  type CliRun,
  EXIT_FAILED,
  isSeatAlive,
  jsonOf,
  providerFlags,
  seatd,
  seatdDriven,
  startSeat,
  TOKEN_HEX_LENGTH,
} from "./_cli.ts";
import { createFleetWorld, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/** The token a `seatd` command runs as. See `_cli.ts` for how the CLI is run. */

/** The commands that name no seat, and one that names it twice, run at once. */
const COMMANDS_AT_ONCE = ["list", "whoami", "status builder-a", "list", "status builder-a"];

const world = createFleetWorld();
afterEach(world.runAll);

test(
  "concurrent host, seat and invalid tokens stay distinct; the seat can still manage a peer without leaking its token",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(["ok\r\n"]) });
    const seatToken = await startSeat(daemon, workDir);
    const asSeat: CliOptions = { env: [["TORAD_SEAT_TOKEN", seatToken]] };

    const batch = (options: CliOptions): Promise<CliRun[]> =>
      Promise.all(COMMANDS_AT_ONCE.map((line) => seatd(daemon, line.split(" "), options)));
    const unknown = "0".repeat(TOKEN_HEX_LENGTH);
    const [host, seat, denied] = await Promise.all([
      batch({}),
      batch(asSeat),
      seatd(daemon, ["--json", "list"], { env: [["TORAD_SEAT_TOKEN", unknown]] }),
    ]);
    expect(denied.exitCode).toBe(EXIT_FAILED);
    expect(jsonOf(denied)).toMatchObject({ ok: false, command: "list", error: "PRINCIPAL_DENIED" });
    expect(denied.stdout + denied.stderr).not.toContain(unknown);
    expect(denied.stdout + denied.stderr).not.toContain(seatToken);
    expect(host.map((run) => run.exitCode)).toEqual([0, 0, 0, 0, 0]);
    expect(seat.map((run) => run.exitCode)).toEqual([0, 0, 0, 0, 0]);
    const identity = COMMANDS_AT_ONCE.indexOf("whoami");
    expect(host[identity]?.stdout).toStartWith("host");
    expect(seat[identity]?.stdout).toStartWith("builder-a");

    // Only the authenticated seat's token is carried forward to manage its peer.
    const started = await seatd(daemon, ["--json", "start", "reviewer-b", ...providerFlags(workDir)], asSeat);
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
    for (const run of [...host, ...seat, started, listed, read, sent, stopped, doctor, version]) {
      expect(run.stdout).not.toContain(seatToken);
      expect(run.stderr).not.toContain(seatToken);
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);
