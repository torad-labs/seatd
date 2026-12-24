import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { inFolder, TEXT } from "../adapters/host-files/_journal-scene.ts";
import { openPipeJournalFiles } from "../adapters/host-files/pipe-journal-store.adapter.ts";
import { pipeHost } from "../composition/platform.ts";
import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { openPipeStreamV2 } from "./pipe-stream-v2.service.ts";

const JOURNALS = 300;
const EXIT = 3;
const TIMEOUT_MS = 60_000;
const PROGRAM = `echo ready; read x; echo relayed; exit ${EXIT}`;

/** Ended journals of other sources, oldest first. */
function endedJournals(root: string): string[] {
  return Array.from({ length: JOURNALS }, () => {
    const source = crypto.randomUUID();
    const directory = `${root}/${source}`;
    const opened = openPipeJournalFiles({ directory, source });
    opened.journal.append({ kind: "output", descriptor: "stdout", text: TEXT }, { child: 1 });
    opened.journal.seal(0);
    opened.close();
    return directory;
  });
}

test(
  "a program's output and exit are relayed while old journals are being removed",
  async () => {
    await inFolder(async (root) => {
      const old = endedJournals(root);
      const newest = old.at(-1) ?? "";
      const sweeps: (() => void)[] = [];
      const timer: PipeTimer = {
        ...SYSTEM_TIMER,
        // The sweep is the first timer a session sets. It runs here when the test says so.
        after: (milliseconds: number, fire: () => void): (() => void) => {
          if (sweeps.length === 0) {
            sweeps.push(fire);
            return (): void => undefined;
          }
          return SYSTEM_TIMER.after(milliseconds, fire);
        },
      };
      const source = crypto.randomUUID();
      const session = openPipeStreamV2({
        directory: `${root}/${source}`,
        folder: "sources",
        source,
        cwd: root,
        argv: ["/bin/sh"],
        pathLease: pipeHost().pathLease,
        signals: new Map(),
        timer,
        journalBytes: "1",
        err: (line: string): void => {
          throw new Error(line);
        },
      });
      const child = session.start(["/bin/sh", "-c", PROGRAM], {
        cwd: root,
        env: {},
        isStdoutRelayed: true,
      });
      const output = child.output?.[Symbol.asyncIterator]();
      const said = async (): Promise<string> => new TextDecoder().decode((await output?.next())?.value);
      expect(await said()).toBe("ready\n");

      for (const sweep of sweeps) {
        sweep();
      }
      await child.input?.write(new TextEncoder().encode("go\n"));
      expect(await said()).toBe("relayed\n");
      expect((await child.exited).code).toBe(EXIT);
      // Still to go when both arrived: the sweep was under way.
      expect(existsSync(newest)).toBe(true);

      await output?.next();
      await session.close(EXIT);
      expect(old.filter((directory) => existsSync(directory))).toEqual([]);
    });
  },
  TIMEOUT_MS,
);
