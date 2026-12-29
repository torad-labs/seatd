import { afterEach, expect, test } from "@seatd/host/_linux-tests";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import type { SeatObservedProcess } from "#features/seats/seat-process-inspection.port.ts";
import { activityScope, blockedActivityServer, statusWhen } from "./_activity-scope.ts";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";

const DEADLINE_MS = 5000;
const POLL_MS = 20;
const QUIET_MS = 3000;
const TEST_TIMEOUT_MS = 15_000;
const cleanups = createCleanups();
afterEach(cleanups.runAll);

test(
  "a terminal-reading scope member cannot hide a leader awaiting a network response",
  async () => {
    const scope = activityScope();
    const daemon = await cleanups.startDaemon({
      ...scope.options,
      clockStartMs: Date.now(),
      harnessProfiles: JSON.stringify([{ provider: "sh", executable: "sh", status: { idle: ["ready"] } }]),
    });
    const server = blockedActivityServer();
    cleanups.add(server.close);
    const reader = unwrap(await daemon.host.spawn({ seat: "input-helper", provider: "/bin/cat" }));
    const leader = unwrap(
      await daemon.host.spawn({
        seat: "input-child-network-leader",
        provider: "/bin/sh",
        extraArgs: ["-c", "printf 'ready\\n'; exec /usr/bin/curl --silent \"$1\"", "--", server.url],
      }),
    );
    scope.configure(leader.pid, reader.pid);
    await server.requested;
    daemon.root.clock.advance(QUIET_MS);
    const status = await statusWhen(daemon, "input-child-network-leader", {
      accepts: (read: StatusResult): boolean =>
        read.activity?.evidence?.cpuDeltaTicks === 0 && read.activity.evidence.processCount === 2,
    });
    expect(status.activity?.evidence).toMatchObject({
      cpuDeltaTicks: 0,
      processCount: 2,
      terminalInputCount: 0,
      coverage: "scope",
      state: "unknown",
    });
    expect(status.activity?.state).toBe("working");
  },
  TEST_TIMEOUT_MS,
);

async function terminalReader(pid: number): Promise<SeatObservedProcess> {
  const observer = hostObserver();
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    const snapshot = observer.observe({ pid }, { isFresh: true });
    if (snapshot.kind === "known") {
      const [leader] = snapshot.processes;
      if (leader?.hasTerminalInputWait) {
        return leader;
      }
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error("The owned fixture never entered a readable terminal syscall.");
}

test("holder-off input on a changed controlling tty cannot claim the allocated seat PTY", async () => {
  const scope = activityScope();
  const daemon = await cleanups.startDaemon({ ...scope.options, clockStartMs: Date.now() });
  const { pid } = unwrap(
    await daemon.host.spawn({
      seat: "changed-controlling-tty",
      provider: "/usr/bin/python3",
      extraArgs: [
        "-c",
        [
          "import os,pty,fcntl,termios,signal",
          "signal.signal(signal.SIGHUP,signal.SIG_IGN)",
          "master,slave=pty.openpty()",
          "fcntl.ioctl(0,termios.TIOCNOTTY,0)",
          "fcntl.ioctl(slave,termios.TIOCSCTTY,0)",
          "os.dup2(slave,0)",
          "os.read(0,1)",
        ].join("\n"),
      ],
    }),
  );
  scope.configure(pid);
  const reader = await terminalReader(pid);
  const input = await Bun.file(`/proc/${pid}/fd/0`).stat();
  const allocated = await Bun.file(`/proc/${pid}/fd/1`).stat();
  expect(reader.tty).toBe(input.rdev);
  expect(input.rdev).not.toBe(allocated.rdev);
  expect(reader.tasks).toHaveLength(1);
  daemon.root.clock.advance(QUIET_MS);
  const status = await statusWhen(daemon, "changed-controlling-tty", {
    accepts: (read: StatusResult): boolean => read.activity?.evidence?.cpuDeltaTicks === 0,
  });
  expect(status.activity).toMatchObject({
    state: "working",
    source: "process",
    evidence: {
      state: "unknown",
      coverage: "scope",
      processCount: 1,
      cpuDeltaTicks: 0,
      terminalInputCount: 0,
    },
  });
  expect(status.activity?.evidence?.uncertainties.join(" ")).toContain("allocated seat PTY");
});
