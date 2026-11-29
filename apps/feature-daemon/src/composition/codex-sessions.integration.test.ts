import { describe, expect, test } from "@seatd/host/_seated-tests";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { drive, refusalOf, unwrap } from "../../e2e/_harness.ts";
import { bootCodexDaemon, exitsAfterWake, stays } from "./_codex-daemon.ts";
import {
  awaitExited,
  awaitScanAsked,
  isAlive,
  latestReply,
  launches,
  newestArgs,
  OLD_ROW_SESSION,
  OLDER_SESSION,
  PICKER_ONLY,
  RUNNING_SESSION,
  replyIn,
  resumedAfterStop,
  resumeOf,
  resumeWordsOf,
  SEAT,
  SPAWNED_SESSION,
  writeRollout,
} from "./_codex-probes.ts";

/*
 * A codex seat's session through the whole cycle the daemon runs it in, as the daemon root wires it:
 * the transcript lookup finds the rollout a seat's process began, hands its session to the
 * declarations service to record, and restart asks the same lookup which session the seat runs before
 * it stops the seat (15-fleet-commands.md §2.3, §3.3, §8). Everything goes through the real socket.
 * Only the PTY (sim seats that play a script), systemd (memory scopes) and the clock are fakes; the
 * rollouts are files the test writes where Codex writes them.
 */

/** Exits in the folder the seat was declared in, having begun no rollout; stays up anywhere else. */
function exitsInDeclaredFolder(spec: ProcessSpec, folders: { readonly declared: string }): SimScript {
  if (spec.cwd === folders.declared) {
    return exitsAfterWake();
  }
  return stays();
}

describe("a codex seat's session, found from the rollout its process began", () => {
  test("a session found from the process the declarations service started is recorded, and a resume after the seat stops continues it", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await writeRollout(daemon, { sessionId: RUNNING_SESSION, cwd: declared });

    const found = await latestReply(daemon);
    const resumed = await resumedAfterStop(daemon);

    expect(found).toEqual({ text: replyIn(RUNNING_SESSION), source: "transcript" });
    expect(resumed.ok).toBe(true);
    expect(resumeWordsOf(newestArgs(daemon))).toEqual(resumeOf(RUNNING_SESSION));
  });

  test("a session found in an openclaw agent's codex home, a folder the codex profile names, is recorded, and a resume after the seat stops continues it", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await writeRollout(daemon, {
      sessionId: RUNNING_SESSION,
      cwd: declared,
      sessionsDir: ".openclaw/agents/scout/agent/codex-home/sessions",
    });

    const found = await latestReply(daemon);
    const resumed = await resumedAfterStop(daemon);

    expect(found).toEqual({ text: replyIn(RUNNING_SESSION), source: "transcript" });
    expect(resumed.ok).toBe(true);
    expect(resumeWordsOf(newestArgs(daemon))).toEqual(resumeOf(RUNNING_SESSION));
  });
});

describe("a codex seat's session, when its row is declared again while its process runs", () => {
  test("restart of a live codex seat resumes the session its process runs, over one its row was declared again with", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await writeRollout(daemon, { sessionId: RUNNING_SESSION, cwd: declared });
    // Declared again as it was, and then with an older session only: the row still declares what the
    // running process was launched from.
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(
      await daemon.host.declare({
        seat: SEAT,
        provider: "codex",
        workDir: declared,
        harnessSessionId: OLDER_SESSION,
      }),
    );

    const restarted = await drive(daemon.root, daemon.host.restart(SEAT));

    expect(restarted.ok).toBe(true);
    expect(launches(daemon).count).toBe(2);
    expect(resumeWordsOf(newestArgs(daemon))).toEqual(resumeOf(RUNNING_SESSION));
  });

  test("a session found from the process after its row is declared again with another session only is recorded over that one, and a resume after the seat stops continues it", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await writeRollout(daemon, { sessionId: RUNNING_SESSION, cwd: declared });
    unwrap(
      await daemon.host.declare({
        seat: SEAT,
        provider: "codex",
        workDir: declared,
        harnessSessionId: OLDER_SESSION,
      }),
    );

    // No restart asks: the status lookup alone finds the running session and records it.
    const found = await latestReply(daemon);
    const resumed = await resumedAfterStop(daemon);

    expect(found).toEqual({ text: replyIn(RUNNING_SESSION), source: "transcript" });
    expect(resumed.ok).toBe(true);
    expect(resumeWordsOf(newestArgs(daemon))).toEqual(resumeOf(RUNNING_SESSION));
  });
});

describe("a codex seat's session, when a process the host's spawn verb started is elsewhere", () => {
  test("a process the host's spawn verb started elsewhere, after the declared one exited, gives restart nothing: its session is neither resumed nor recorded", async () => {
    await using daemon = await bootCodexDaemon({ scriptFor: exitsInDeclaredFolder });
    const { declared, elsewhere } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    // Started through the declarations service, its process exits having begun no rollout.
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await awaitExited(daemon);
    // The legacy spawn verb starts the seat's name as codex in another folder, and that process
    // begins a rollout of its own there.
    unwrap(await daemon.host.spawn({ seat: SEAT, provider: "codex", workDir: elsewhere }));
    await writeRollout(daemon, { sessionId: SPAWNED_SESSION, cwd: elsewhere });

    // The lookup reads that rollout as the seat's, found from the spawned process's start.
    const found = await latestReply(daemon);
    const restarted = await drive(daemon.root, daemon.host.restart(SEAT));

    expect(found).toEqual({ text: replyIn(SPAWNED_SESSION), source: "transcript" });
    expect(refusalOf(restarted)).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
    expect(await isAlive(daemon)).toBe(true);
    expect(daemon.recording.signalsTo(SEAT)).toEqual([]);
    expect(launches(daemon)).toEqual({ count: 2, cwd: elsewhere });
    expect(refusalOf(await resumedAfterStop(daemon))).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
    expect(launches(daemon).count).toBe(2);
  });
});

describe("a codex seat's session, when its row is declared elsewhere", () => {
  test("a row re-declared elsewhere while its process runs gets neither the session found in it nor the one a restart would continue", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared, elsewhere } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await writeRollout(daemon, { sessionId: OLD_ROW_SESSION, cwd: declared });
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: elsewhere }));

    // The lookup still finds the rollout where the process was launched.
    const found = await latestReply(daemon);
    const restarted = await drive(daemon.root, daemon.host.restart(SEAT));

    expect(found).toEqual({ text: replyIn(OLD_ROW_SESSION), source: "transcript" });
    expect(refusalOf(restarted)).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
    expect(await isAlive(daemon)).toBe(true);
    expect(daemon.recording.signalsTo(SEAT)).toEqual([]);
    expect(refusalOf(await resumedAfterStop(daemon))).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
    expect(launches(daemon)).toEqual({ count: 1, cwd: declared });
  });

  test("a row re-declared while its spawn is under way never records nor resumes the session that process begins", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared, elsewhere } = daemon.folders;
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
    const scan = daemon.held.hold();
    const starting = daemon.host.start({ seat: SEAT });
    await awaitScanAsked(daemon, scan);
    // The launch was built from the row as declared; the row changes before the process exists.
    const other = await daemon.connect();
    unwrap(await other.declare({ seat: SEAT, provider: "codex", workDir: elsewhere }));
    scan.release();
    unwrap(await drive(daemon.root, starting));
    await writeRollout(daemon, { sessionId: OLD_ROW_SESSION, cwd: declared });

    const found = await latestReply(daemon);
    const restarted = await drive(daemon.root, daemon.host.restart(SEAT));

    expect(found).toEqual({ text: replyIn(OLD_ROW_SESSION), source: "transcript" });
    expect(launches(daemon)).toEqual({ count: 1, cwd: declared });
    expect(refusalOf(restarted)).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
    expect(daemon.recording.signalsTo(SEAT)).toEqual([]);
    expect(refusalOf(await resumedAfterStop(daemon))).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
    expect(launches(daemon).count).toBe(1);
  });
});
