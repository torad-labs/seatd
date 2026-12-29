import { expect, test } from "@seatd/host/_linux-tests";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { codexRoot, holdRollouts, writeRollout } from "#adapters/transcripts/_transcript-rollouts.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import { seatNamed } from "#kernel/_seat-names.ts";

test("live binding cannot choose a writable alias another seat shares or trust an unknown competing scan", async () => {
  await withAsyncHome(async (home) => {
    const owned = writeRollout({
      root: codexRoot(home),
      sessionId: "owned",
      cwd: home,
      startedAtMs: Date.now(),
    });
    const shared = writeRollout({
      root: codexRoot(home),
      sessionId: "shared",
      cwd: home,
      startedAtMs: Date.now(),
    });
    const alias = `${home}/outside-profile-alias`;
    await Bun.spawn(["ln", shared, alias]).exited;
    await using writer = await holdRollouts([owned, shared]);
    await using rival = await holdRollouts([alias]);
    const seat = seatNamed("writer");
    let rivalProcess = rival.process;
    const adapter = createTranscriptAdapter({
      processObserver: hostObserver(),
      homeDir: home,
      sessionBindings: createSessionBindingRepositoryMemory(),
      getDeclaration: () => ({ provider: "configured", workDir: home }),
      layoutOf: () => ({ format: "dayFolders", roots: [codexRoot(home)] }),
      getProcess: () => writer.process,
      listSeatProcesses: () => [
        { seat: seatNamed("rival"), process: rivalProcess, isRunning: true, place: undefined },
      ],
    });
    const inspected = adapter.inspectSession(seat);
    expect(inspected.state).toBe("ambiguous");
    expect(adapter.bindSession(seat, { selection: inspected.selection ?? "", sessionId: "shared" }).ok).toBe(
      false,
    );
    rivalProcess = { pid: 99_999_999, startedAtMs: Date.now() };
    const incomplete = adapter.inspectSession(seat);
    expect(adapter.bindSession(seat, { selection: incomplete.selection ?? "", sessionId: "owned" }).ok).toBe(
      false,
    );
    expect(adapter.locate(seat)).toBeUndefined();
  });
});
