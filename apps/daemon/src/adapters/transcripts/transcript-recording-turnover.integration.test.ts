import { expect, test } from "bun:test";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { claudeRecordedStartOf, processScopeFixture } from "./_process-scope-fixtures.ts";
import { claudeTurns, withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

/*
 * A seat's transcript folders are read from its process's environment in one look (process-environment.adapter.ts), so
 * the process may have become another program, with other folders, by the time a session is found in them. Such a
 * session is not the seat's: it is neither answered nor recorded, however the profile's harness keeps its transcripts.
 * One look that differs, and agrees again before the answer is used, only puts the recording off to the next look: the
 * session the seat stored before is never answered in its place.
 */

const ROOT_KEY = "SEATD_TEST_ROOT";
const SESSION = "01a13432-bddb-7501-9a6b-1221e5206dcf";
/** The session the seat stored before its process moved on to `SESSION`; its transcript is still on disk. */
const EARLIER = "01a13432-bddb-7501-9a6b-1221e5206dc0";
const SEAT = seatNamed("builder-a");

interface Session {
  readonly sessionId: string;
  readonly workDir: string;
}

interface Kept {
  readonly layout: TranscriptLayout;
  /** Writes a session's transcript under `root`, and answers its path. */
  transcript(root: string, session: Session): string;
  /** Whether the harness holds its transcript open, as one that keeps no record of its session under its pid does. */
  readonly isHeldOpen: boolean;
}

const FORMATS: Readonly<Record<TranscriptLayout["format"], Kept>> = {
  dayFolders: {
    layout: { format: "dayFolders", roots: [`\${${ROOT_KEY}}`] },
    transcript: (root: string, { workDir, sessionId }: Session): string =>
      writeRollout({ root, sessionId, cwd: workDir, startedAtMs: Date.now() }),
    isHeldOpen: true,
  },
  sessionFiles: {
    layout: { format: "sessionFiles", path: `\${${ROOT_KEY}}/{session}.jsonl` },
    transcript: (root: string, { sessionId }: Session): string => {
      const path = `${root}/${sessionId}.jsonl`;
      writeFile(path, claudeTurns("host: ship the fix", "shipped"));
      return path;
    },
    isHeldOpen: true,
  },
  processRecords: {
    layout: {
      format: "processRecords",
      recordsDir: `\${${ROOT_KEY}}/sessions`,
      projectsDir: `\${${ROOT_KEY}}/projects`,
      pidField: "pid",
      procStartField: "procStart",
      procStartForms: ["start", "utc-ctime-seconds"],
    },
    transcript: (root: string, { workDir, sessionId }: Session): string => {
      const path = `${root}/projects/${slugifyWorkDir(workDir)}/${sessionId}.jsonl`;
      writeFile(path, claudeTurns("host: ship the fix", "shipped"));
      return path;
    },
    isHeldOpen: false,
  },
};

interface Scene {
  readonly root: string;
  /** Where the transcript of the session the process runs is. */
  readonly path: string;
  /** The file a `processRecords` harness names its session in. */
  readonly record: string;
  readonly facts: ReturnType<typeof processScopeFixture>["facts"];
  readonly pid: number;
  /** The sessions handed on to be recorded, each stored on the seat's declaration as the daemon would store it. */
  readonly recorded: readonly string[];
  /** The transcript the seat is found to write now. */
  locate(): string | undefined;
}

/** A seat that stored an earlier session, whose process now runs `SESSION`, and a daemon that has not looked at it. */
async function withMovedOnSeat(kept: Kept, run: (scene: Scene) => void): Promise<void> {
  await withAsyncHome(async (home) => {
    const root = `${home}/harness-root`;
    kept.transcript(root, { workDir: home, sessionId: EARLIER });
    const path = kept.transcript(root, { workDir: home, sessionId: SESSION });
    const open: string[] = [];
    if (kept.isHeldOpen) {
      open.push(path);
    }
    await using harness = await holdRollouts(open, [], { environment: { [ROOT_KEY]: root } });
    const { pid } = harness.process;
    const record = `${root}/sessions/${pid}.json`;
    writeFile(
      record,
      JSON.stringify({ pid, procStart: claudeRecordedStartOf(pid), sessionId: SESSION, cwd: home }),
    );
    const scope = processScopeFixture([harness.process]);
    const recorded: string[] = [];
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: scope.observer,
      getDeclaration: () => ({
        provider: "configured",
        workDir: home,
        harnessSessionId: recorded.at(-1) ?? EARLIER,
      }),
      layoutOf: () => kept.layout,
      getProcess: () => ({ ...harness.process, scope: scope.scope }),
      recordRunningSession: (_seat: SeatName, sessionId: string): void => {
        recorded.push(sessionId);
      },
    });
    run({ root, path, record, facts: scope.facts, pid, recorded, locate: () => adapter.locate(SEAT)?.path });
  });
}

for (const [format, kept] of Object.entries(FORMATS)) {
  test(`a ${format} session found in the process's own folders is answered and recorded`, async () => {
    await withMovedOnSeat(kept, ({ path, recorded, locate }) => {
      expect(locate()).toBe(path);
      expect(recorded).toEqual([SESSION]);
    });
  });

  test(`a ${format} session found in folders the process has since left is neither answered nor recorded`, async () => {
    await withMovedOnSeat(kept, ({ root, facts, pid, recorded, locate }) => {
      facts.becomeAfterRead(pid, { [ROOT_KEY]: `${root}-of-another` });
      expect(locate()).toBeUndefined();
      expect(recorded).toEqual([]);
    });
  });

  test(`a ${format} session one look could not confirm is answered, never the stored one, and recorded at the next`, async () => {
    await withMovedOnSeat(kept, ({ root, path, facts, pid, recorded, locate }) => {
      facts.becomeAfterRead(pid, { [ROOT_KEY]: `${root}-of-another` }, { forReads: 1 });
      expect(locate()).toBe(path);
      expect(recorded).toEqual([]);
      expect(locate()).toBe(path);
      expect(recorded).toEqual([SESSION]);
    });
  });
}

test("a session the process's record named is kept though no look confirmed it, while the record is half written", async () => {
  await withMovedOnSeat(FORMATS.processRecords, ({ root, path, record, facts, pid, locate }) => {
    facts.becomeAfterRead(pid, { [ROOT_KEY]: `${root}-of-another` }, { forReads: 1 });
    expect(locate()).toBe(path);
    writeFile(record, "{");
    expect(locate()).toBe(path);
  });
});
