import { expect, test } from "bun:test";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { claudeRecordedStartOf, processScopeFixture } from "./_process-scope-fixtures.ts";
import { claudeTurns, seatNamed, withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

/*
 * A seat's transcript folders are read from its process's environment in one look (process-environment.adapter.ts), so
 * the process may have become another program, with other folders, by the time a session is found in them. Such a
 * session is not the seat's: it is neither answered nor recorded, however the profile's harness keeps its transcripts.
 */

const ROOT_KEY = "SEATD_TEST_ROOT";
const SESSION = "01a13432-bddb-7501-9a6b-1221e5206dcf";
const SEAT = seatNamed("builder-a");

interface Kept {
  readonly layout: TranscriptLayout;
  /** Writes the session's transcript under `root`, and answers its path. */
  transcript(root: string, workDir: string): string;
  /** Whether the harness holds its transcript open, as one that keeps no record of its session under its pid does. */
  readonly isHeldOpen: boolean;
}

const FORMATS: Readonly<Record<TranscriptLayout["format"], Kept>> = {
  dayFolders: {
    layout: { format: "dayFolders", roots: [`\${${ROOT_KEY}}`] },
    transcript: (root: string, workDir: string): string =>
      writeRollout({ root, sessionId: SESSION, cwd: workDir, startedAtMs: Date.now() }),
    isHeldOpen: true,
  },
  sessionFiles: {
    layout: { format: "sessionFiles", path: `\${${ROOT_KEY}}/{session}.jsonl` },
    transcript: (root: string): string => {
      const path = `${root}/${SESSION}.jsonl`;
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
    transcript: (root: string, workDir: string): string => {
      const path = `${root}/projects/${slugifyWorkDir(workDir)}/${SESSION}.jsonl`;
      writeFile(path, claudeTurns("host: ship the fix", "shipped"));
      return path;
    },
    isHeldOpen: false,
  },
};

for (const [format, kept] of Object.entries(FORMATS)) {
  test(`a ${format} session found in folders the process has since left is neither answered nor recorded`, async () => {
    await withAsyncHome(async (home) => {
      const root = `${home}/harness-root`;
      const path = kept.transcript(root, home);
      const open: string[] = [];
      if (kept.isHeldOpen) {
        open.push(path);
      }
      await using harness = await holdRollouts(open, [], { environment: { [ROOT_KEY]: root } });
      const { pid } = harness.process;
      writeFile(
        `${root}/sessions/${pid}.json`,
        JSON.stringify({ pid, procStart: claudeRecordedStartOf(pid), sessionId: SESSION, cwd: home }),
      );
      /** What a daemon finds and records at its first look at the seat, whose process then uses `laterRoot`. */
      const found = (
        laterRoot: string,
      ): { readonly path: string | undefined; readonly recorded: readonly string[] } => {
        const scope = processScopeFixture([harness.process]);
        scope.facts.becomeAfterRead(pid, { [ROOT_KEY]: laterRoot });
        const recorded: string[] = [];
        const adapter = createTranscriptAdapter({
          homeDir: home,
          processObserver: scope.observer,
          getDeclaration: () => ({ provider: "configured", workDir: home }),
          layoutOf: () => kept.layout,
          getProcess: () => ({ ...harness.process, scope: scope.scope }),
          recordRunningSession: (_seat: SeatName, sessionId: string): void => {
            recorded.push(sessionId);
          },
        });
        return { path: adapter.locate(SEAT)?.path, recorded };
      };
      expect(found(root)).toEqual({ path, recorded: [SESSION] });
      expect(found(`${home}/another-root`)).toEqual({ path: undefined, recorded: [] });
    });
  });
}
