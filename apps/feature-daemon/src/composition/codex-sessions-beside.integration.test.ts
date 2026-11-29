import { describe, expect, test } from "@seatd/host/_seated-tests";
import { SESSION_START_REACH_MS } from "#adapters/transcripts/transcript-locator.adapter.ts";
import { drive, lastSpecOf, refusalOf, unwrap } from "../../e2e/_harness.ts";
import { bootCodexDaemon, type CodexDaemon } from "./_codex-daemon.ts";
import {
  advance,
  awaitExited,
  awaitSeatExited,
  EARLIER_SESSION,
  EARLIER_WINDOW_PASSES_MS,
  EARLIER_WINDOW_REST_MS,
  LATER_ROLLOUT_LIES_MS,
  LATER_SEAT,
  LATER_SEAT_RUNS_MS,
  LATER_SESSION,
  newestArgs,
  OLD_ROLLOUT_AGE_MS,
  OLDER_SESSION,
  PAST_REACH_BY_MS,
  PICKER_ONLY,
  ROLLOUT_LIES_MS,
  replyIn,
  replyOf,
  resumedAfterStop,
  resumeOf,
  resumeWordsOf,
  SEAT,
  SEAT_RUNS_MS,
  SPAWNED_SESSION,
  writeRollout,
} from "./_codex-probes.ts";

/*
 * Codex seats that share a checkout: one seat's session beside another's, which a rollout begun in
 * the window of both can be told apart by only while neither process could have begun it
 * (15-fleet-commands.md §8). Everything goes through the real socket, as in
 * `codex-sessions.integration.test.ts`.
 */

/** How one seat's launch and another's name the same session, each in a form the daemon never makes. */
interface SharedForms {
  readonly named: string;
  earlier(workDir: string): readonly string[];
  readonly later: readonly string[];
}

const SHARED_FORMS: readonly SharedForms[] = [
  {
    named: "exec's own root and the interactive resume",
    earlier: (workDir: string): readonly string[] => ["exec", "-C", workDir, "resume", OLDER_SESSION],
    later: ["resume", OLDER_SESSION],
  },
  {
    // --yolo is codex's own alias of --dangerously-bypass-approvals-and-sandbox.
    named: "both through the root's --yolo",
    earlier: (): readonly string[] => ["--yolo", "exec", "resume", OLDER_SESSION],
    later: ["--yolo", "exec", "resume", OLDER_SESSION],
  },
];

/** Declares the seat with the old session its rollout holds, in the declared folder. */
async function declarePinned(daemon: CodexDaemon, seat: string): Promise<void> {
  unwrap(
    await daemon.host.declare({
      seat,
      provider: "codex",
      workDir: daemon.folders.declared,
      harnessSessionId: OLDER_SESSION,
    }),
  );
}

/** Declares both seats in the declared folder, with no session either pins. */
async function declareBoth(daemon: CodexDaemon): Promise<void> {
  const { declared } = daemon.folders;
  unwrap(await daemon.host.declare({ seat: SEAT, provider: "codex", workDir: declared }));
  unwrap(await daemon.host.declare({ seat: LATER_SEAT, provider: "codex", workDir: declared }));
}

/** Stops the later seat, waits for it to exit, and asks for a resume of it. */
async function laterResumedAfterStop(daemon: CodexDaemon): ReturnType<CodexDaemon["host"]["resume"]> {
  unwrap(await drive(daemon.root, daemon.host.stop(LATER_SEAT)));
  await awaitSeatExited(daemon, LATER_SEAT);
  return drive(daemon.root, daemon.host.resume(LATER_SEAT));
}

describe("a codex seat beside one that was pinned and has exited", () => {
  test("keeps its own rollout past the reach of their starts, and its session is recorded and resumed", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    await declareBoth(daemon);
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await advance(daemon, SEAT_RUNS_MS);
    await writeRollout(daemon, { sessionId: EARLIER_SESSION, cwd: declared });
    await advance(daemon, ROLLOUT_LIES_MS);
    // A look at the earlier seat takes its rollout and pins its session.
    expect(await replyOf(daemon, SEAT)).toEqual({ text: replyIn(EARLIER_SESSION), source: "transcript" });
    // Far enough on that the earlier rollout lies before the later seat's window.
    await advance(daemon, EARLIER_WINDOW_PASSES_MS);
    // The later seat starts within reach of the earlier one, which still runs, and begins its rollout
    // inside the earlier one's window.
    unwrap(await drive(daemon.root, daemon.host.start({ seat: LATER_SEAT })));
    await advance(daemon, LATER_SEAT_RUNS_MS);
    await writeRollout(daemon, { sessionId: LATER_SESSION, cwd: declared });
    await advance(daemon, LATER_ROLLOUT_LIES_MS);
    unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
    await awaitExited(daemon);
    // The log keeps the earlier process while the later one runs, so the first look at the later seat
    // comes well after the reach of their starts, with the earlier one still known.
    await advance(daemon, SESSION_START_REACH_MS + PAST_REACH_BY_MS);

    const found = await replyOf(daemon, LATER_SEAT);
    const resumed = await laterResumedAfterStop(daemon);

    expect(found).toEqual({ text: replyIn(LATER_SESSION), source: "transcript" });
    expect(resumed.ok).toBe(true);
    expect(resumeWordsOf(lastSpecOf(daemon.recording, LATER_SEAT).args)).toEqual(resumeOf(LATER_SESSION));
  });
});

describe("a codex seat beside one bound to a session by its own launch", () => {
  test("a process launched resuming its seat's session, and never looked at, leaves the later seat its own rollout after it exits", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    await declareBoth(daemon);
    unwrap(await drive(daemon.root, daemon.host.start({ seat: SEAT })));
    await advance(daemon, SEAT_RUNS_MS);
    await writeRollout(daemon, { sessionId: EARLIER_SESSION, cwd: declared });
    await advance(daemon, ROLLOUT_LIES_MS);
    expect(await replyOf(daemon, SEAT)).toEqual({ text: replyIn(EARLIER_SESSION), source: "transcript" });
    // The earlier seat is resumed into its session; no look at it follows, so only its launch binds it.
    expect((await resumedAfterStop(daemon)).ok).toBe(true);
    expect(resumeWordsOf(newestArgs(daemon))).toEqual(resumeOf(EARLIER_SESSION));
    await advance(daemon, EARLIER_WINDOW_PASSES_MS);
    unwrap(await drive(daemon.root, daemon.host.start({ seat: LATER_SEAT })));
    await advance(daemon, LATER_SEAT_RUNS_MS);
    await writeRollout(daemon, { sessionId: LATER_SESSION, cwd: declared });
    await advance(daemon, LATER_ROLLOUT_LIES_MS);
    unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
    await awaitExited(daemon);

    expect(await replyOf(daemon, LATER_SEAT)).toEqual({ text: replyIn(LATER_SESSION), source: "transcript" });
  });
});

describe("a codex seat beside one only its declaration pins", () => {
  test("a process the host's spawn verb started fresh under its seat's pin contends by its start, so the later seat takes no rollout it could have begun, while it runs or after it exits", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    await writeRollout(daemon, { sessionId: OLDER_SESSION, cwd: declared });
    await advance(daemon, OLD_ROLLOUT_AGE_MS);
    await declarePinned(daemon, SEAT);
    unwrap(await daemon.host.declare({ seat: LATER_SEAT, provider: "codex", workDir: declared }));
    unwrap(await daemon.host.spawn({ seat: SEAT, provider: "codex", workDir: declared }));
    expect(newestArgs(daemon)).not.toContain("resume");
    // Status answers from the seat's pin, though the process runs a conversation of its own.
    await advance(daemon, SEAT_RUNS_MS);
    expect(await replyOf(daemon, SEAT)).toEqual({ text: replyIn(OLDER_SESSION), source: "transcript" });
    await advance(daemon, EARLIER_WINDOW_REST_MS);
    unwrap(await drive(daemon.root, daemon.host.start({ seat: LATER_SEAT })));
    await advance(daemon, SEAT_RUNS_MS);
    // The spawned process's own rollout, then the later seat's: the earliest in the later seat's window
    // is one the spawned process could have begun.
    await writeRollout(daemon, { sessionId: SPAWNED_SESSION, cwd: declared });
    await advance(daemon, ROLLOUT_LIES_MS);
    await writeRollout(daemon, { sessionId: LATER_SESSION, cwd: declared });
    await advance(daemon, LATER_ROLLOUT_LIES_MS);

    const whileRunning = await replyOf(daemon, LATER_SEAT);
    unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
    await awaitExited(daemon);
    const afterExit = await replyOf(daemon, LATER_SEAT);
    const resumed = await laterResumedAfterStop(daemon);

    expect(whileRunning.source).toBe("screen");
    expect(afterExit.source).toBe("screen");
    expect(refusalOf(resumed)).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
  });
});

describe("a codex seat beside one the host's spawn verb started with image words", () => {
  test("a launch whose resume words are image values resumes nothing, so the later seat never takes the rollout that process begins, while it runs or after it exits", async () => {
    await using daemon = await bootCodexDaemon();
    const { declared } = daemon.folders;
    // An old rollout whose session the spawned launch's last word spells.
    await writeRollout(daemon, { sessionId: OLDER_SESSION, cwd: declared });
    await advance(daemon, OLD_ROLLOUT_AGE_MS);
    await declareBoth(daemon);
    // Every word after -i is an image, so this process starts a fresh session.
    const imageWords = ["-i", "exec", "resume", OLDER_SESSION];
    unwrap(
      await daemon.host.spawn({ seat: SEAT, provider: "codex", workDir: declared, extraArgs: imageWords }),
    );
    expect(newestArgs(daemon)).toEqual(imageWords);
    await advance(daemon, OLD_ROLLOUT_AGE_MS);
    unwrap(await drive(daemon.root, daemon.host.start({ seat: LATER_SEAT })));
    await advance(daemon, LATER_SEAT_RUNS_MS);
    // The spawned process's own rollout, then the later seat's.
    await writeRollout(daemon, { sessionId: SPAWNED_SESSION, cwd: declared });
    await advance(daemon, ROLLOUT_LIES_MS);
    await writeRollout(daemon, { sessionId: LATER_SESSION, cwd: declared });
    await advance(daemon, LATER_ROLLOUT_LIES_MS);

    const whileRunning = await replyOf(daemon, LATER_SEAT);
    unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
    await awaitExited(daemon);
    const afterExit = await replyOf(daemon, LATER_SEAT);
    const resumed = await laterResumedAfterStop(daemon);

    expect(whileRunning.source).toBe("screen");
    expect(afterExit.source).toBe("screen");
    expect(refusalOf(resumed)).toEqual({ error: "SPAWN_FAILED", reason: PICKER_ONLY });
  });
});

describe("a codex seat beside one the host's spawn verb started with arguments of its own, read as codex reads them", () => {
  for (const forms of SHARED_FORMS) {
    test(`two live seats resuming one session in forms the daemon never makes, ${forms.named}, are both refused its rollout, and the one left running has it once the other exits`, async () => {
      await using daemon = await bootCodexDaemon();
      const { declared } = daemon.folders;
      await writeRollout(daemon, { sessionId: OLDER_SESSION, cwd: declared });
      await advance(daemon, OLD_ROLLOUT_AGE_MS);
      await declarePinned(daemon, SEAT);
      await declarePinned(daemon, LATER_SEAT);
      unwrap(
        await daemon.host.spawn({
          seat: SEAT,
          provider: "codex",
          workDir: declared,
          extraArgs: forms.earlier(declared),
        }),
      );
      unwrap(
        await daemon.host.spawn({
          seat: LATER_SEAT,
          provider: "codex",
          workDir: declared,
          extraArgs: forms.later,
        }),
      );
      await advance(daemon, SEAT_RUNS_MS);

      const earlierWhileShared = await replyOf(daemon, SEAT);
      const laterWhileShared = await replyOf(daemon, LATER_SEAT);
      unwrap(await drive(daemon.root, daemon.host.stop(LATER_SEAT)));
      await awaitSeatExited(daemon, LATER_SEAT);
      const earlierAlone = await replyOf(daemon, SEAT);

      // Neither seat has a transcript, and neither spawned process was woken, so neither screen holds a reply.
      expect(earlierWhileShared.source).toBe("none");
      expect(laterWhileShared.source).toBe("none");
      expect(earlierAlone).toEqual({ text: replyIn(OLDER_SESSION), source: "transcript" });
    });
  }
});
