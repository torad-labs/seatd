import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitAlive, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import { interruptedSeat, memoryHolderRig, SEAT } from "./_memory-holder-rig.ts";
import { loseAcceptedSpawnReply, recoveryAttemptOf, rememberRecoveryAttempt } from "./_recovery-crash-rig.ts";

const cleanups = createCleanups();
const rig = memoryHolderRig(cleanups);
const TEST_TIMEOUT_MS = 30_000;
const BOOT_ID = "cancelled-restoration-crash-boot";

setDefaultTimeout(TEST_TIMEOUT_MS);
afterEach(cleanups.runAll);

describe("durable cancellation across a restoration crash", () => {
  test("a cancelled holder process whose episode never opened is released on the next adoption", async () => {
    const { home, holder } = await interruptedSeat(rig);
    const wasAccepted = loseAcceptedSpawnReply(holder);
    const daemon = await rig.bootOver(home, holder, { bootId: BOOT_ID });
    await awaitValue(daemon, () => wasAccepted() || undefined, { what: "the accepted spawn's lost reply" });
    const [terminal] = holder.terminals;
    if (terminal === undefined) {
      throw new Error("the holder accepted no terminal");
    }
    expect(recoveryAttemptOf(terminal)).not.toBeEmpty();
    unwrap(await daemon.host.undeclare(SEAT));
    daemon.root.signals.fail(new Error("crash before the episode opened"));
    await drive(daemon.root, daemon.exited);
    await daemon.stop();
    expect(terminal.isOpen).toBe(true);
    const next = await rig.bootOver(home, holder, { bootId: BOOT_ID });
    await awaitAlive(next, SEAT, { isAlive: false });
    expect(terminal.signals).toContain("SIGKILL");
    expect(terminal.isOpen).toBe(false);
  });

  test("a cancelled restored generation with an open episode is stopped during the next adoption", async () => {
    const { home, holder } = await interruptedSeat(rig);
    const daemon = await rig.bootOver(home, holder, { bootId: BOOT_ID });
    await awaitAlive(daemon, SEAT, { isAlive: true });
    const [terminal] = holder.terminals;
    if (terminal === undefined) {
      throw new Error("the restoration launched no terminal");
    }
    await rememberRecoveryAttempt(home, SEAT, { attempt: recoveryAttemptOf(terminal) });
    unwrap(await daemon.host.undeclare(SEAT));
    daemon.root.signals.fail(new Error("crash before cancellation acknowledgement"));
    await drive(daemon.root, daemon.exited);
    await daemon.stop();
    expect(terminal.isOpen).toBe(true);
    const next = await rig.bootOver(home, holder, { bootId: BOOT_ID });
    await awaitAlive(next, SEAT, { isAlive: false });
    expect(terminal.isOpen).toBe(false);
  });
});

describe("explicit launches after an older cancellation", () => {
  test("a later explicit launch survives adoption beside a cancelled automatic attempt", async () => {
    const { home, holder } = await interruptedSeat(rig);
    holder.failNextSpawn("temporarily unavailable");
    const daemon = await rig.bootOver(home, holder, { bootId: BOOT_ID });
    unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
    const started = unwrap(await daemon.host.start({ seat: SEAT }));
    await rememberRecoveryAttempt(home, SEAT, { attempt: "the-earlier-automatic-attempt" });
    unwrap(await daemon.host.undeclare(SEAT));
    daemon.root.signals.fail(new Error("crash after a distinct explicit launch"));
    await drive(daemon.root, daemon.exited);
    await daemon.stop();
    const next = await rig.bootOver(home, holder, { bootId: BOOT_ID });
    await awaitAlive(next, SEAT, { isAlive: true });
    expect(unwrap(await next.host.list()).seats).toContainEqual(
      expect.objectContaining({ pid: started.pid }),
    );
  });
});
