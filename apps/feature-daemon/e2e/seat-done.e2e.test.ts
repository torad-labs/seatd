import { createSeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { DONE_RESULT_MAX_BYTES } from "@seatd/protocol/verb-done";
import { awaitAlive, awaitSeatGone } from "./_awaits.ts";
import {
  bootWithWorkDir,
  EXIT_BAD_INVOCATION,
  EXIT_FAILED,
  isSeatAlive,
  jsonOf,
  seatd,
  seatdDriven,
} from "./_cli.ts";
import { createFleetWorld, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { drive, refusalOf, scriptOf, unwrap } from "./_harness.ts";
import { declareAndStart, OTHER, resultOf, SEAT, seatClientOf, seatEnvOf, stopSeat } from "./_seat-done.ts";

/**
 * A seat ends its own run with `seatd done`, through the real CLI entry run with the seat's own environment, against
 * a daemon over a real socket and database file. Only the PTY is a fake.
 */

const world = createFleetWorld();
afterEach(world.runAll);

const RESULT_TEXT = "All tests pass.\nThe fix is on branch fix-login — ünïcode ✓";
const QUIET = scriptOf(["ok\r\n"]);

test(
  "at a cap of one seat, frees its slot for the next seat with no owner cleanup, and keeps its result and declaration",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, {
      scriptFor: QUIET,
      maxSeats: 1,
      storage: "sqlite-file",
    });
    await declareAndStart(daemon, { seat: SEAT, workDir });
    unwrap(await daemon.host.declare({ seat: OTHER, provider: "claude", workDir }));
    expect(refusalOf(await daemon.host.start({ seat: OTHER })).reason).toContain("SEAT_CAPACITY_EXHAUSTED");

    const finished = await seatdDriven(daemon, ["--json", "done", "-"], {
      env: seatEnvOf(daemon, SEAT),
      stdin: RESULT_TEXT,
    });
    expect(finished.exitCode).toBe(0);
    const receipt = jsonOf(finished).result;
    expect(receipt).toMatchObject({ seat: SEAT, repeated: false });
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended by its own Done" });
    unwrap(await daemon.host.start({ seat: OTHER }));

    const read = await seatd(daemon, ["--json", "result", SEAT, "--episode", String(receipt?.episode)]);
    expect(jsonOf(read).result).toEqual({
      state: "done",
      seat: SEAT,
      episode: receipt?.episode,
      doneAt: receipt?.doneAt,
      result: RESULT_TEXT,
    });
    // The declaration stayed: once the other seat leaves the one slot, the seat starts again from it.
    await stopSeat(daemon, OTHER);
    unwrap(await daemon.host.start({ seat: SEAT }));
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running" });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "with an earlier run's token, is refused, and the restarted run keeps running with no result",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET, maxSeats: 1 });
    const oldToken = await declareAndStart(daemon, { seat: SEAT, workDir });
    const oldEnv = seatEnvOf(daemon, SEAT);
    const oldConnection = await seatClientOf(world, { daemon, token: oldToken });
    const first = await resultOf(daemon, { seat: SEAT });
    unwrap(await drive(daemon.root, daemon.host.restart(SEAT)));
    await awaitAlive(daemon, SEAT, { isAlive: true });

    const stale = await seatdDriven(daemon, ["--json", "done", "late result"], { env: oldEnv });
    expect(stale.exitCode).toBe(EXIT_FAILED);
    expect((await createSeatdClient({ socketPath: daemon.root.config.socketPath, token: oldToken })).ok).toBe(
      false,
    );
    expect((await oldConnection.done({ result: "late result" })).ok).toBe(false);

    expect(await isSeatAlive(daemon, SEAT)).toBe(true);
    const now = await resultOf(daemon, { seat: SEAT });
    expect(now).toMatchObject({ state: "running", seat: SEAT });
    expect(now.episode).not.toBe(first.episode);
    expect(await resultOf(daemon, { seat: SEAT, episode: first.episode })).toMatchObject({
      state: "exited",
    });
    // The new run still holds the one slot.
    unwrap(await daemon.host.declare({ seat: OTHER, provider: "claude", workDir }));
    expect(refusalOf(await daemon.host.start({ seat: OTHER })).reason).toContain("SEAT_CAPACITY_EXHAUSTED");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "said twice, answers the first receipt again and changes nothing",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET });
    const token = await declareAndStart(daemon, { seat: SEAT, workDir });
    const asSeat = await seatClientOf(world, { daemon, token });
    const first = unwrap(await asSeat.done({ result: "the first answer", workId: undefined }));
    const again = unwrap(await asSeat.done({ result: "a second answer" }));
    expect(first.isRepeated).toBe(false);
    expect(again).toEqual({ ...first, isRepeated: true });

    asSeat.close();
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended once its caller hung up" });
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({
      state: "done",
      episode: first.episode,
      result: "the first answer",
    });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "from the host, a CLI with no seat identity, or an attach token, and with a result too large or empty, closes nothing",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET });
    const token = await declareAndStart(daemon, { seat: SEAT, workDir });
    const asSeat = await seatClientOf(world, { daemon, token });
    const fromHost = refusalOf(await daemon.host.done({ result: "not mine" }));
    expect(fromHost.error).toBe("PRINCIPAL_DENIED");
    expect(fromHost.reason).toStartWith("not-a-seat:");

    const noIdentity = await seatd(daemon, ["--json", "done", "not mine"]);
    expect(noIdentity.exitCode).toBe(EXIT_FAILED);
    expect(jsonOf(noIdentity)).toMatchObject({ error: "PRINCIPAL_DENIED" });
    expect(jsonOf(noIdentity).reason).toContain("no seat identity");

    const attach = unwrap(await daemon.host.mintAttachToken(SEAT));
    const asAttach = await seatClientOf(world, { daemon, token: attach.token });
    expect(refusalOf(await asAttach.done({ result: "not mine" })).error).toBe("PRINCIPAL_DENIED");
    expect(unwrap(await asAttach.result({ seat: SEAT })).state).toBe("running");
    expect(refusalOf(await asAttach.result({ seat: OTHER })).error).toBe("PRINCIPAL_DENIED");

    const tooLarge = refusalOf(await asSeat.done({ result: "x".repeat(DONE_RESULT_MAX_BYTES + 1) }));
    expect(tooLarge).toMatchObject({ error: "MALFORMED" });
    expect(tooLarge.reason).toStartWith("result-too-large:");
    expect(refusalOf(await asSeat.done({ result: "  \n" })).reason).toStartWith("result-empty:");
    const cliTooLarge = await seatd(daemon, ["--json", "done", "-"], {
      env: seatEnvOf(daemon, SEAT),
      stdin: "x".repeat(DONE_RESULT_MAX_BYTES + 1),
    });
    expect(cliTooLarge.exitCode).toBe(EXIT_BAD_INVOCATION);

    expect(await isSeatAlive(daemon, SEAT)).toBe(true);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running" });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "while a message to the seat is undelivered, names it, and the seat keeps running",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET });
    const token = await declareAndStart(daemon, { seat: SEAT, workDir });
    const asSeat = await seatClientOf(world, { daemon, token });
    unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "one more thing" }));

    const refused = refusalOf(await asSeat.done({ result: "finished" }));
    expect(refused.error).toBe("BACKEND_DENIED");
    expect(refused.reason).toStartWith("undelivered-work:");
    asSeat.close();
    expect(await isSeatAlive(daemon, SEAT)).toBe(true);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({
      state: "running",
      lastRefusal: refused.reason,
    });
  },
  SLOW_TEST_TIMEOUT_MS,
);
