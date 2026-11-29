import { expect, test } from "bun:test";
import { processWithEnvironment } from "./_message-channel-files.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { claudeTranscriptPath, withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { holdRollouts } from "./_transcript-rollouts.ts";
import type { createProcessObserver, ProcessOwner } from "./process-observation.adapter.ts";
import { resolveOwnedTranscriptLayout } from "./transcript-layout.adapter.ts";

const ROOT_KEY = "SEATD_TEST_ROOT";
const OVER_DESCRIPTOR_BUDGET = 4097;

function recordChild(
  observer: ReturnType<typeof createProcessObserver>,
  owner: ProcessOwner,
  root: string,
): { readonly pid: number; readonly identity: string } {
  const observed = observer.observe(owner, { isFresh: true });
  if (observed.kind !== "known") {
    throw new Error(observed.reason);
  }
  const found = processWithEnvironment(observed.processes, ROOT_KEY, root);
  if (found === undefined) {
    throw new Error("the record child was not observable");
  }
  return found;
}

function assertWriterOpened(
  owner: ProcessOwner,
  options: {
    readonly observer: ReturnType<typeof createProcessObserver>;
    readonly path: string;
    readonly extraDescriptors: number;
  },
): void {
  if (options.extraDescriptors > 0) {
    return;
  }
  const scan = options.observer.writers(owner, { isFresh: true });
  if (scan.kind !== "complete" || !scan.files.some((file) => file.path === options.path)) {
    throw new Error("the competing writer's open transcript was not observable");
  }
}

test.each([0, OVER_DESCRIPTOR_BUDGET])(
  "record and descriptor children remain ambiguous with %d extra descriptors",
  async (extraDescriptors) => {
    await withAsyncHome(async (home) => {
      const launchRoot = `${home}/launch-root`;
      const recordRoot = `${home}/record-root`;
      const writerRoot = `${home}/writer-root`;
      const recordPath = claudeTranscriptPath(recordRoot, home, "record-session");
      const writerPath = claudeTranscriptPath(writerRoot, home, "writer-session");
      writeFile(recordPath, "");
      writeFile(writerPath, "");
      await using wrapper = await holdRollouts([], [], {
        extraDescriptors,
        environment: { [ROOT_KEY]: launchRoot },
        evidenceChildren: [
          { paths: [], environment: { [ROOT_KEY]: recordRoot } },
          { paths: [writerPath], environment: { [ROOT_KEY]: writerRoot } },
        ],
      });
      const observer = hostObserver();
      const child = recordChild(observer, wrapper.process, recordRoot);
      assertWriterOpened(wrapper.process, { observer, path: writerPath, extraDescriptors });
      writeFile(
        `${recordRoot}/.claude/sessions/${child.pid}.json`,
        JSON.stringify({ runnerPid: child.pid, runnerStart: child.identity }),
      );
      const resolved = resolveOwnedTranscriptLayout(
        {
          format: "processRecords",
          recordsDir: `\${${ROOT_KEY}}/.claude/sessions`,
          projectsDir: `\${${ROOT_KEY}}/.claude/projects`,
          pidField: "runnerPid",
          procStartField: "runnerStart",
        },
        { homeDir: home, env: { [ROOT_KEY]: launchRoot }, observer, owner: wrapper.process },
      );
      expect(resolved).toBeUndefined();
    });
  },
);
