import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { SHUTDOWN_DEADLINE_MS } from "#features/daemon/daemon.types.ts";
import { finishDaemon } from "../src/composition/daemon-finish.ts";
import type { ClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import { awaitValue } from "./_awaits.ts";
import { claudeSeatLauncher } from "./_claude-seat.ts";
import { createCleanups } from "./_cleanups.ts";
import { bootDaemon, drive, makeHome, unwrap } from "./_harness.ts";
import { neverClosing } from "./_never-closing-inbox.ts";

/*
 * A stopped daemon ends at its one force deadline whatever its disposal still waits for (the process, not this
 * test, ends there). The edge here is the socket of a seat's inbox, which never finishes closing: the daemon's
 * drain cannot finish, the deadline passes, and nothing after it waits on the socket.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("a socket that never finishes closing does not keep a stopped daemon alive past its deadline", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const programs = new Map<string, ClaudeBox>();
  const daemon = await bootDaemon(home, {
    launcher: claudeSeatLauncher(programs),
    inboxListener: neverClosing(),
  });
  // Not stop(): the root's disposal waits on the socket for ever, which is what the daemon's end must not.
  cleanups.add((): Promise<void> => {
    daemon.host.close();
    return Promise.resolve();
  });
  unwrap(await daemon.host.spawn({ seat: "alpha", provider: "claude" }));
  await awaitValue(
    daemon,
    async (): Promise<string | undefined> =>
      unwrap(await daemon.host.list()).seats.find((row) => row.seat === "alpha")?.inbox,
    { what: "the inbox of alpha" },
  );
  daemon.host.close();
  daemon.root.signals.raise("SIGTERM");
  const code = await drive(daemon.root, daemon.exited);
  expect(daemon.root.deadline.isPassed()).toBe(true);
  const said: string[] = [];
  const ended = await finishDaemon(daemon.root, code, (line) => said.push(line));
  expect(ended).toBe(code);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("the shutdown deadline had passed");
});

test("the force deadline stays armed after a graceful stop, through whatever the run leaves to dispose", async () => {
  const daemon = await cleanups.startDaemon();
  daemon.host.close();
  daemon.root.signals.raise("SIGTERM");
  expect(await drive(daemon.root, daemon.exited)).toBe(0);
  expect(daemon.root.deadline.isPassed()).toBe(false);
  daemon.root.clock.advance(SHUTDOWN_DEADLINE_MS);
  expect(daemon.root.deadline.isPassed()).toBe(true);
  await daemon.root.deadline.passed;
});

test("a stop with no drain, here a crash, arms the deadline when the run ends", async () => {
  const daemon = await cleanups.startDaemon();
  daemon.host.close();
  daemon.root.signals.fail(new Error("e2e crash"));
  expect(await drive(daemon.root, daemon.exited)).toBe(1);
  expect(daemon.root.deadline.isPassed()).toBe(false);
  daemon.root.clock.advance(SHUTDOWN_DEADLINE_MS);
  expect(daemon.root.deadline.isPassed()).toBe(true);
});
